import {
  createWorkflowEngine,
  type AgentStepRequest,
  type IntegrationConnectionRecord,
  type IntegrationConnections,
  type JsonValue as WorkflowJsonValue,
  type NormalizedIntegrationEvent,
  type WorkflowEngine,
  type WorkflowIR,
  type WorkflowIntegration,
  type WorkflowRunSnapshot,
  type WorkflowStore,
} from "@getpaseo/workflows";
import type { AuthGrantIR, IntegrationStepIR, StepIR } from "@getpaseo/workflows/ir";
import type { Logger } from "pino";
import { NormalizedGitHubEventSchema, type NormalizedGitHubEvent } from "../auth/github-events.js";
import type { JsonValue } from "../config/compiler.js";
import { DatabaseUnavailableError } from "../db/errors.js";
import type {
  AcceptedTriggerRunRecord,
  AgentExecutionRecord,
  Database,
  DurableProviderEvent,
  OverdueV2WorkflowRun,
  WorkflowStepRunRecord,
  WorkflowWakeupRecord,
} from "../db/types.js";
import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";
import type { EntitlementsService } from "../entitlements/service.js";
import type { ExecutionAuthority } from "../execution-authority/index.js";
import { reportFailure } from "../failures/index.js";
import {
  DEFAULT_GITHUB_WAIT_CI_POLL_INTERVAL_MS,
  GITHUB_WAIT_CI_POLL_EVENT,
  GITHUB_WORKFLOW_INTEGRATION_ID,
  isGitHubWaitSignalSource,
  matchesGitHubWaitEvent,
} from "../integrations/github/index.js";
import { logger as defaultLogger } from "../logger.js";
import type { ProviderEventDropReasonCode } from "../triggers/drop-reason.js";
import { classifyGitHubEvent } from "../triggers/github/classification.js";
import { matchTriggers } from "../triggers/github/match.js";
import type { TriggerDispatchOutcome } from "../triggers/index.js";
import { evaluateWorkflowIRString, HubAgentRunner } from "./hub-agent-runner.js";
import { HubGateSink } from "./hub-gate-sink.js";
import type { HubWorkflowStoreContract, HubWorkflowStoreScope } from "./hub-store.js";
import { toHubJsonRecord, toWorkflowJsonObject } from "./json-bridge.js";
import { isRecord, isRecoverablePreHandoffExecution, readFailureReason } from "./step-context.js";
import { V2GitHubTriggerFilterSchema } from "./v2-compile.js";

const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_WORKER_INTERVAL_MS = 250;
const OFFLINE_DAEMON_RETRY_MS = 30_000;

interface LocalDispatchOutcomes {
  readonly deferred: Map<string, { request: AgentStepRequest; daemonId: string }>;
  readonly errors: Map<string, unknown>;
}

function createLocalDispatchOutcomes(): LocalDispatchOutcomes {
  return { deferred: new Map(), errors: new Map() };
}

export interface WorkflowV2EngineOptions {
  readonly database: Database | null;
  readonly entitlements: EntitlementsService | null;
  readonly executionAuthority?: ExecutionAuthority;
  readonly integrations?: readonly WorkflowIntegration[];
  readonly dispatchLaunchMachineIntent?: (intent: LaunchMachineIntent) => Promise<unknown>;
  readonly dispatchableDaemonIds?: () => readonly string[];
  readonly validateLaunchMachineIntent?: (intent: LaunchMachineIntent) => void;
  readonly onCancelExecution?: (execution: AgentExecutionRecord, reason: string) => Promise<void>;
  readonly onReleaseAuthority?: (executionId: string) => Promise<void>;
  readonly onWorkflowRunStarted?: (
    run: AcceptedTriggerRunRecord,
  ) => Promise<JsonValue | null | void>;
  readonly leaseMs?: number;
  readonly workerIntervalMs?: number;
  readonly integrationPollIntervalMs?: number;
  readonly now?: () => Date;
  readonly logger?: Pick<Logger, "info" | "warn" | "error">;
}

export interface WorkflowV2TriggerEventHooks {
  readonly enqueueSignal?: () => Promise<boolean>;
  readonly onReceiptHandled?: (providerEventReceiptId: string) => Promise<void> | void;
  readonly onReceiptDropped?: (
    providerEventReceiptId: string,
    reason: ProviderEventDropReasonCode,
  ) => Promise<void>;
}

/**
 * Isolated durable coordinator for `version: 2` workflows (`workflow_version = 2`).
 * Ingress only accepts runs and enqueues wakeups/signals; the single worker loop owns all
 * step execution, signal delivery, completions, wait expirations, and deadline cancellations.
 */
export class WorkflowV2Engine {
  private readonly leaseMs: number;
  private readonly workerIntervalMs: number;
  private readonly integrationPollIntervalMs: number;
  private readonly now: () => Date;
  private readonly logger: Pick<Logger, "info" | "warn" | "error">;
  private readonly integrations: readonly WorkflowIntegration[];
  private readonly gateSink: HubGateSink;
  private worker: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<void> | undefined;
  private stopped = false;

  constructor(private readonly options: WorkflowV2EngineOptions) {
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    this.workerIntervalMs = options.workerIntervalMs ?? DEFAULT_WORKER_INTERVAL_MS;
    this.integrationPollIntervalMs =
      options.integrationPollIntervalMs ?? DEFAULT_GITHUB_WAIT_CI_POLL_INTERVAL_MS;
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger ?? defaultLogger;
    this.integrations = options.integrations ?? [];
    this.gateSink = new HubGateSink({ logger: this.logger });
  }

  start(): void {
    this.stopped = false;
    if (this.worker !== undefined || this.options.database === null) return;
    this.worker = setInterval(() => {
      void this.processAvailable().catch((error: unknown) => {
        this.report(error, "workflow_v2.worker.tick");
      });
    }, this.workerIntervalMs);
    this.worker.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.worker !== undefined) {
      clearInterval(this.worker);
      this.worker = undefined;
    }
    await this.inFlight;
  }

  /**
   * Routes a `DurableProviderEvent` targeting a `workflow_v2` revision exclusively through
   * the v2 intake boundary. Ingress only accepts runs and enqueues wakeups/signals; step
   * execution and signal delivery are serialized exclusively through the background worker loop.
   */
  async handleTriggerEvent(
    event: DurableProviderEvent,
    workflowIr: WorkflowIR,
    hooks?: WorkflowV2TriggerEventHooks,
  ): Promise<TriggerDispatchOutcome> {
    const database = this.options.database;
    if (database === null) {
      throw new DatabaseUnavailableError();
    }
    const markDropped = (reason: ProviderEventDropReasonCode) =>
      hooks?.onReceiptDropped !== undefined
        ? hooks.onReceiptDropped(event.providerEventReceiptId, reason)
        : database.markProviderEventDropped(event.providerEventReceiptId, reason);
    const markHandled = async () => {
      await hooks?.onReceiptHandled?.(event.providerEventReceiptId);
    };

    const ghEvent = event.source.startsWith("github.")
      ? parseNormalizedGitHubEvent(event)
      : undefined;
    const ghSemanticEvent =
      ghEvent === undefined ? undefined : classifyGitHubEvent(ghEvent).semanticEvent;
    const normalized = await this.normalizeProviderEvent(database, event, ghEvent, ghSemanticEvent);

    if (event.source === "manual.run") {
      const manualBinding = workflowIr.enabled ? workflowIr.on["manual.run"] : undefined;
      return this.acceptManualTriggerEvent(
        database,
        event,
        normalized,
        workflowIr,
        manualBinding,
        markHandled,
        markDropped,
      );
    }

    const enqueueSignal = async (): Promise<boolean> => {
      if (hooks?.enqueueSignal !== undefined) {
        return hooks.enqueueSignal();
      }
      const queued = await this.ingestSignal(normalized, {
        organizationId: event.organizationId,
      });
      return queued.enqueuedRunIds.length > 0;
    };

    const matchedBinding = resolveMatchingBinding(workflowIr, event.source, ghSemanticEvent);
    if (matchedBinding === undefined) {
      const enqueued = await enqueueSignal();
      if (enqueued) {
        await markHandled();
      } else {
        await markDropped("no_trigger_for_source");
      }
      return { providerEventReceiptId: event.providerEventReceiptId };
    }

    const dropReason = matchBindingOrDropReason({
      workflowId: workflowIr.id,
      matchedEventName: matchedBinding.eventName,
      binding: matchedBinding.binding,
      event: normalized,
      ghEvent,
      connectionId: event.connectionId,
      integrations: this.integrations,
    });
    if (dropReason !== undefined) {
      const enqueued = isGitHubWaitSignalSource(event.source) ? await enqueueSignal() : false;
      if (enqueued) {
        await markHandled();
      } else {
        await markDropped(dropReason);
      }
      return { providerEventReceiptId: event.providerEventReceiptId };
    }

    if (isGitHubWaitSignalSource(event.source)) {
      await enqueueSignal();
    }

    const provider = event.source.split(".", 1)[0] ?? "manual";
    const scopedStore = database.workflowStore({
      organizationId: event.organizationId,
      projectId: event.projectId,
      configurationRevisionId: event.configurationRevisionId,
      defaultReceiptId: event.providerEventReceiptId,
      triggerContext: {
        provider,
        deliveryId: event.deliveryId,
        connectionId: event.connectionId,
        resourceId: event.resourceId,
        event: event.payload,
      },
      outputContext: {
        provider,
        connectionId: event.connectionId,
        resourceId: event.resourceId,
      },
    });
    await this.acceptAndEnqueueRun(database, scopedStore, workflowIr, normalized, {});
    await markHandled();
    return { providerEventReceiptId: event.providerEventReceiptId };
  }

  /**
   * Enqueues an inbound provider event as a pending signal for matching suspended v2 runs
   * in the event's organization without running any engine transitions inline.
   */
  async enqueueSignalFromProviderEvent(event: DurableProviderEvent): Promise<boolean> {
    const database = this.options.database;
    if (database === null || this.integrations.length === 0) {
      return false;
    }
    const ghEvent = event.source.startsWith("github.")
      ? parseNormalizedGitHubEvent(event)
      : undefined;
    const ghSemanticEvent =
      ghEvent === undefined ? undefined : classifyGitHubEvent(ghEvent).semanticEvent;
    const normalized = await this.normalizeProviderEvent(database, event, ghEvent, ghSemanticEvent);
    const result = await this.ingestSignal(normalized, {
      organizationId: event.organizationId,
    });
    return result.enqueuedRunIds.length > 0;
  }

  /**
   * Records an inbound integration signal on matching suspended `workflow_v2` runs and
   * wakes them so the single background worker owns all `onEvent` / step transitions
   * serialized per run (zero inline ingress execution).
   */
  async ingestSignal(
    event: NormalizedIntegrationEvent,
    scope: HubWorkflowStoreScope = {},
  ): Promise<{ readonly enqueuedRunIds: readonly string[] }> {
    const database = this.options.database;
    if (database === null || this.integrations.length === 0) {
      return { enqueuedRunIds: [] };
    }

    const store = database.workflowStore(scope);
    const waits = await store.listSuspendedWaits("integration", { includePaused: true });
    if (waits.length === 0) {
      return { enqueuedRunIds: [] };
    }

    const candidateRunIds = new Set<string>();
    for (const entry of waits) {
      const wait = entry.wait;
      if (wait.kind !== "integration") continue;
      const integration = this.integrations.find((item) => item.id === wait.integrationId);
      const stepSpec = integration?.steps?.[wait.stepName];
      if (stepSpec?.onEvent === undefined) continue;
      if (
        wait.integrationId === GITHUB_WORKFLOW_INTEGRATION_ID &&
        !matchesGitHubWaitEvent(wait.stepName, wait.input, event)
      ) {
        continue;
      }
      candidateRunIds.add(entry.runId);
    }

    const enqueuedRunIds: string[] = [];
    const now = this.now();
    for (const runId of candidateRunIds) {
      const enqueued = await database.enqueueV2WorkflowSignal(runId, event, now);
      if (enqueued) {
        enqueuedRunIds.push(runId);
      }
    }
    return { enqueuedRunIds };
  }

  async processAvailable(): Promise<void> {
    const database = this.options.database;
    if (database === null || this.stopped) return;
    if (this.inFlight !== undefined) {
      await this.inFlight;
      return;
    }
    const work = this.runCycle(database).finally(() => {
      this.inFlight = undefined;
    });
    this.inFlight = work;
    await work;
  }

  private async acceptManualTriggerEvent(
    database: Database,
    event: DurableProviderEvent,
    normalized: NormalizedIntegrationEvent,
    workflowIr: WorkflowIR,
    binding: WorkflowIR["on"][string] | undefined,
    markHandled: () => Promise<void>,
    markDropped: (reason: ProviderEventDropReasonCode) => Promise<void>,
  ): Promise<TriggerDispatchOutcome> {
    const payload = isRecord(event.payload) ? event.payload : {};
    const requestedTrigger =
      typeof payload["trigger"] === "string" ? payload["trigger"] : undefined;
    if (
      binding === undefined ||
      (requestedTrigger !== undefined && requestedTrigger !== workflowIr.id)
    ) {
      await markDropped("no_trigger_for_source");
      return { providerEventReceiptId: event.providerEventReceiptId };
    }

    const rawInputs = isRecord(payload["input"]) ? toWorkflowJsonObject(payload["input"]) : {};
    const scopedStore = database.workflowStore({
      organizationId: event.organizationId,
      projectId: event.projectId,
      configurationRevisionId: event.configurationRevisionId,
      defaultReceiptId: event.providerEventReceiptId,
      triggerContext: {
        provider: "manual",
        deliveryId: event.deliveryId,
        event: payload,
      },
      outputContext: { provider: "manual" },
    });
    await this.acceptAndEnqueueRun(database, scopedStore, workflowIr, normalized, rawInputs);
    await markHandled();
    return { providerEventReceiptId: event.providerEventReceiptId };
  }

  private async acceptAndEnqueueRun(
    database: Database,
    scopedStore: HubWorkflowStoreContract,
    workflowIr: WorkflowIR,
    event: NormalizedIntegrationEvent,
    providedInputs: Readonly<Record<string, WorkflowJsonValue>>,
  ): Promise<void> {
    const inputs = resolveInputsWithDefaults(workflowIr, providedInputs);
    const subjectData = event.subject?.data ?? {};
    const subjectKey = resolveSubjectKey(workflowIr, event, inputs, subjectData);
    const now = this.now();
    const accepted = await scopedStore.acceptRun({
      workflowId: workflowIr.id,
      initialState: workflowIr.initial,
      ...(subjectKey === undefined ? {} : { subjectKey }),
      subjectData,
      ...(workflowIr.subject?.onConflict === undefined
        ? {}
        : { onConflict: workflowIr.subject.onConflict }),
      inputs,
      event,
      now,
    });

    if (accepted.action === "ignored" || accepted.action === "queued") {
      return;
    }
    if (accepted.action === "signal") {
      await database.enqueueV2WorkflowSignal(accepted.existingRun.id, event, now);
      return;
    }
    if (accepted.action === "replaced") {
      await this.cleanupSupersededRun(database, accepted.cancelledRun, scopedStore);
    }
    await database.wakeWorkflowRun(accepted.run.id, now);
  }

  private async cleanupSupersededRun(
    database: Database,
    cancelledRun: WorkflowRunSnapshot,
    scopedStore: HubWorkflowStoreContract,
  ): Promise<void> {
    const runner = this.createAgentRunner(database, createLocalDispatchOutcomes());
    for (const attempt of cancelledRun.attempts) {
      if (attempt.status === "running") {
        await runner.cancel(attempt.executionId, "superseded_by_new_run");
      }
      if (attempt.activeLeases.length > 0) {
        await scopedStore.setAttemptLeases(attempt.id, []);
      }
    }
    await scopedStore.cancelRunGates(cancelledRun.id);
  }

  private async runCycle(database: Database): Promise<void> {
    await this.recoverExpiredDeadlines(database);
    await database.recoverV2WorkflowWakeups(this.now());
    await this.drainWakeups(database);
    await this.tickExpiredWaits(database);

    const enqueuedPolls = await this.enqueueDueIntegrationPolls(database);
    if (enqueuedPolls > 0) {
      await this.drainWakeups(database);
    }
  }

  private async drainWakeups(database: Database): Promise<void> {
    while (!this.stopped) {
      const wakeup = await database.claimV2WorkflowWakeup(
        this.now(),
        this.leaseMs,
        this.options.dispatchableDaemonIds?.() ?? [],
      );
      if (wakeup === undefined) break;
      try {
        await this.processWakeup(database, wakeup);
      } catch (error) {
        this.report(error, "workflow_v2.wakeup.process", { triggerRunId: wakeup.triggerRunId });
      }
    }
  }

  private async enqueueDueIntegrationPolls(database: Database): Promise<number> {
    if (this.integrations.length === 0) return 0;
    const waits = await database.workflows.listSuspendedWaits("integration");
    if (waits.length === 0) return 0;
    const now = this.now();
    let enqueued = 0;

    for (const entry of waits) {
      if (
        entry.wait.kind !== "integration" ||
        entry.wait.integrationId !== GITHUB_WORKFLOW_INTEGRATION_ID ||
        entry.wait.stepName !== "wait_ci"
      ) {
        continue;
      }
      if (entry.wait.wakeAt !== undefined && entry.wait.wakeAt.getTime() <= now.getTime()) {
        continue;
      }
      const pollEvent: NormalizedIntegrationEvent = {
        id: `poll:${entry.attemptId}:${String(now.getTime())}`,
        type: GITHUB_WAIT_CI_POLL_EVENT,
        payload: {
          waitKey: entry.wait.waitKey,
          ...(typeof entry.wait.input["repo"] === "string"
            ? { repo: entry.wait.input["repo"] }
            : {}),
          ...(entry.wait.input["pr_number"] !== undefined
            ? { pr_number: entry.wait.input["pr_number"] }
            : {}),
        },
        occurredAt: now,
      };
      const added = await database.enqueueV2WorkflowPollSignal(
        entry.runId,
        entry.attemptId,
        pollEvent,
        now,
        this.integrationPollIntervalMs,
      );
      if (added) {
        enqueued += 1;
      }
    }
    return enqueued;
  }

  private async recoverExpiredDeadlines(database: Database): Promise<void> {
    const overdue = await database.findOverdueV2WorkflowRuns(this.now());
    for (const entry of overdue) {
      try {
        await this.handleOverdueV2Run(database, entry);
      } catch (error) {
        this.report(error, "workflow_v2.deadline.recover", {
          triggerRunId: entry.triggerRunId,
          kind: entry.kind,
        });
      }
    }
  }

  private async handleOverdueV2Run(database: Database, entry: OverdueV2WorkflowRun): Promise<void> {
    const run = await database.findTriggerRunById(entry.triggerRunId);
    if (run === undefined || run.outcome !== "accepted" || run.workflowVersion !== 2) {
      return;
    }
    const revision = await database.findProjectConfigurationRevision(
      run.projectId,
      run.configurationRevisionId,
    );
    const workflowIr = revision?.workflowIr ?? null;
    if (workflowIr === null) return;

    const scopedStore = database.workflowStore({
      organizationId: run.organizationId,
      projectId: run.projectId,
      configurationRevisionId: run.configurationRevisionId,
    });
    const outcomes = createLocalDispatchOutcomes();
    const runner = this.createAgentRunner(database, outcomes);
    const scopedEngine = this.createScopedEngine(
      database,
      scopedStore,
      [workflowIr],
      runner,
      run.organizationId,
    );

    if (entry.kind === "whole_run") {
      await scopedEngine.cancel(run.id, "whole_run_timeout");
      await this.settleLocalOutcomes(database, outcomes);
      return;
    }

    if (entry.stepExecutionId !== undefined && entry.stepDeadlineKind !== undefined) {
      const reason =
        entry.stepDeadlineKind === "step_idle" ? "step_idle_timeout" : "step_hard_timeout";
      await runner.cancel(entry.stepExecutionId, reason);
      const steps = await database.listWorkflowStepRunsForTriggerRun(run.id);
      const step = steps.find(
        (candidate) =>
          candidate.status === "running" &&
          (candidate.agentExecutionId === entry.stepExecutionId ||
            candidate.executionId === entry.stepExecutionId),
      );
      if (step !== undefined) {
        const executionIdForEngine = step.executionId ?? entry.stepExecutionId;
        await scopedEngine.completeAgentStep({
          runId: run.id,
          executionId: executionIdForEngine,
          error: reason,
        });
      }
      await this.settleLocalOutcomes(database, outcomes);
    }
  }

  private async processWakeup(database: Database, wakeup: WorkflowWakeupRecord): Promise<void> {
    const run = await database.findTriggerRunById(wakeup.triggerRunId);
    if (
      run === undefined ||
      run.outcome !== "accepted" ||
      run.workflowVersion !== 2 ||
      (run.status !== "running" && run.status !== "waiting" && run.status !== "paused")
    ) {
      await database.deleteWorkflowWakeup(wakeup.triggerRunId);
      return;
    }

    const revision = await database.findProjectConfigurationRevision(
      run.projectId,
      run.configurationRevisionId,
    );
    const workflowIr = revision?.workflowIr ?? null;
    if (workflowIr === null) {
      this.logger.error(
        { component: "workflows", triggerRunId: run.id, revisionId: run.configurationRevisionId },
        "workflow_v2 run is missing workflow_ir on revision",
      );
      await database.deleteWorkflowWakeup(run.id);
      return;
    }

    const scopedStore = database.workflowStore({
      organizationId: run.organizationId,
      projectId: run.projectId,
      configurationRevisionId: run.configurationRevisionId,
    });
    const outcomes = createLocalDispatchOutcomes();
    const runner = this.createAgentRunner(database, outcomes);

    if (run.deadlineAt.getTime() <= this.now().getTime()) {
      const scopedEngine = this.createScopedEngine(
        database,
        scopedStore,
        [workflowIr],
        runner,
        run.organizationId,
      );
      await scopedEngine.cancel(run.id, "whole_run_timeout");
      await this.settleLocalOutcomes(database, outcomes);
      await database.deleteWorkflowWakeup(run.id);
      return;
    }

    if (run.status === "waiting" || run.status === "paused") {
      await this.processPendingSignalsForRun(
        database,
        run,
        workflowIr,
        wakeup,
        scopedStore,
        runner,
        outcomes,
      );
      return;
    }

    const steps = await database.listWorkflowStepRunsForTriggerRun(run.id);
    const reconciled = await this.reconcileRunningSteps(
      database,
      run,
      steps,
      workflowIr,
      scopedStore,
      runner,
      outcomes,
      wakeup.leasedBeforeClaim,
    );
    const hookState = await this.settleWakeupOutcomes(database, run.id, wakeup, outcomes);
    if (hookState !== "ok") {
      return;
    }
    if (reconciled) {
      await database.deleteWorkflowWakeup(run.id);
      return;
    }

    // No active running attempt: advance the accepted running run natively via @getpaseo/workflows.
    await this.advanceAcceptedRun(database, run, workflowIr, scopedStore, runner);
    const advanceState = await this.settleWakeupOutcomes(database, run.id, wakeup, outcomes);
    if (advanceState !== "ok") {
      return;
    }
    await database.deleteWorkflowWakeup(run.id);
  }

  private async processPendingSignalsForRun(
    database: Database,
    run: AcceptedTriggerRunRecord,
    workflowIr: WorkflowIR,
    wakeup: WorkflowWakeupRecord,
    scopedStore: HubWorkflowStoreContract,
    runner: HubAgentRunner,
    outcomes: LocalDispatchOutcomes,
  ): Promise<void> {
    const pendingSignals = await database.peekV2WorkflowSignals(run.id);
    if (pendingSignals.length === 0) {
      await database.deleteWorkflowWakeup(run.id);
      return;
    }

    const runOnlyStore = createSingleRunWaitStore(scopedStore, run.id);
    // Disable trigger-start matching on signal delivery so `ingest` only delivers to waiting runs.
    const scopedEngine = this.createScopedEngine(
      database,
      runOnlyStore,
      [{ ...workflowIr, enabled: false }],
      runner,
      run.organizationId,
    );

    const processedIds: string[] = [];
    for (const signal of pendingSignals) {
      const current = await database.findTriggerRunById(run.id);
      if (
        current === undefined ||
        current.outcome !== "accepted" ||
        (current.status !== "waiting" && current.status !== "paused")
      ) {
        processedIds.push(signal.id);
        continue;
      }

      await scopedEngine.ingest(signal);
      processedIds.push(signal.id);

      const hookState = await this.settleWakeupOutcomes(database, run.id, wakeup, outcomes);
      if (hookState !== "ok") {
        await database.acknowledgeV2WorkflowSignals(run.id, processedIds, this.now(), {
          preserveWakeup: true,
        });
        return;
      }
    }

    await database.acknowledgeV2WorkflowSignals(run.id, processedIds, this.now());
  }

  private async reconcileRunningSteps(
    database: Database,
    run: AcceptedTriggerRunRecord,
    steps: readonly WorkflowStepRunRecord[],
    workflowIr: WorkflowIR,
    scopedStore: HubWorkflowStoreContract,
    runner: HubAgentRunner,
    outcomes: LocalDispatchOutcomes,
    leasedBeforeClaim: boolean,
  ): Promise<boolean> {
    for (const step of steps) {
      if (step.status !== "running") continue;
      if (step.agentExecutionId === null) {
        // Recover an unstarted step attempt left behind by a worker crash before execution creation.
        const incrementLoop = workflowIr.states[step.stepId] !== undefined;
        await scopedStore.revertUnstartedAttempt(
          run.id,
          step.id,
          incrementLoop ? step.stepId : undefined,
        );
        return false;
      }
      const handled = await this.reconcileRunningStep(
        database,
        run,
        step,
        step.agentExecutionId,
        workflowIr,
        scopedStore,
        runner,
        outcomes,
        leasedBeforeClaim,
      );
      if (handled) return true;
    }
    return false;
  }

  private async reconcileRunningStep(
    database: Database,
    run: AcceptedTriggerRunRecord,
    step: WorkflowStepRunRecord,
    agentExecutionId: string,
    workflowIr: WorkflowIR,
    scopedStore: HubWorkflowStoreContract,
    runner: HubAgentRunner,
    outcomes: LocalDispatchOutcomes,
    leasedBeforeClaim: boolean,
  ): Promise<boolean> {
    const execution = await database.findAgentExecutionById(agentExecutionId);
    if (execution === undefined) return false;
    const executionIdForEngine = step.executionId ?? execution.id;

    if (execution.status === "succeeded" || execution.status === "failed") {
      await this.completeStepThroughEngine(
        database,
        run,
        step,
        execution,
        executionIdForEngine,
        workflowIr,
        scopedStore,
        runner,
      );
      return true;
    }
    if (leasedBeforeClaim && isRecoverablePreHandoffExecution(execution)) {
      await this.replayPreHandoffStep(
        database,
        run,
        step,
        executionIdForEngine,
        workflowIr,
        scopedStore,
        runner,
        outcomes,
      );
      return true;
    }
    // Execution is actively spawning or running on a daemon — nothing to advance yet.
    return true;
  }

  private async replayPreHandoffStep(
    database: Database,
    run: AcceptedTriggerRunRecord,
    step: WorkflowStepRunRecord,
    executionIdForEngine: string,
    workflowIr: WorkflowIR,
    scopedStore: HubWorkflowStoreContract,
    runner: HubAgentRunner,
    outcomes: LocalDispatchOutcomes,
  ): Promise<void> {
    const res = await runner.start({
      runId: run.id,
      workflowId: workflowIr.id,
      stepId: step.stepId,
      attempt: step.attempt,
      executionId: executionIdForEngine,
      prompt: "",
      env: {},
    });
    if (outcomes.errors.has(run.id) || outcomes.deferred.has(run.id)) {
      return;
    }
    const scopedEngine = this.createScopedEngine(
      database,
      scopedStore,
      [workflowIr],
      runner,
      run.organizationId,
    );
    if (res.status === "completed") {
      await scopedEngine.completeAgentStep({
        runId: run.id,
        executionId: executionIdForEngine,
        ...(res.outcome === undefined ? {} : { outcome: res.outcome }),
        ...(res.output === undefined ? {} : { output: res.output }),
      });
    } else if (res.status === "failed") {
      await scopedEngine.completeAgentStep({
        runId: run.id,
        executionId: executionIdForEngine,
        error: res.error,
      });
    }
  }

  private async completeStepThroughEngine(
    database: Database,
    run: AcceptedTriggerRunRecord,
    step: WorkflowStepRunRecord,
    execution: AgentExecutionRecord,
    executionIdForEngine: string,
    workflowIr: WorkflowIR,
    scopedStore: HubWorkflowStoreContract,
    runner: HubAgentRunner,
  ): Promise<void> {
    if (step.executionId !== executionIdForEngine) {
      await scopedStore.setAttemptExecutionId(step.id, executionIdForEngine);
    }

    await runner.releaseAuthorityIfOwned(execution.id);

    const scopedEngine = this.createScopedEngine(
      database,
      scopedStore,
      [workflowIr],
      runner,
      run.organizationId,
    );
    if (execution.status === "succeeded") {
      const outcome =
        step.outcome ??
        readExecutionOutcome(execution.result) ??
        readExecutionOutcome({ output: step.output });
      const output = isRecord(step.output)
        ? toHubJsonRecord(step.output)
        : readExecutionOutput(execution.result);
      await scopedEngine.completeAgentStep({
        runId: run.id,
        executionId: executionIdForEngine,
        outcome,
        ...(output === undefined ? {} : { output: toWorkflowJsonObject(output) }),
      });
      return;
    }

    const error =
      step.failureReason ?? readFailureReason(execution.result) ?? "agent_execution_failed";
    await scopedEngine.completeAgentStep({
      runId: run.id,
      executionId: executionIdForEngine,
      error,
    });
  }

  /**
   * Advances an already-accepted `"running"` run through `@getpaseo/workflows` without faking
   * `loadRun` state: `start()` calls `acceptRun` once to obtain the existing snapshot and then
   * drives `advanceRun(runId)` natively against real DB state.
   */
  private async advanceAcceptedRun(
    database: Database,
    run: AcceptedTriggerRunRecord,
    workflowIr: WorkflowIR,
    scopedStore: HubWorkflowStoreContract,
    runner: HubAgentRunner,
  ): Promise<void> {
    const existing = await scopedStore.loadRun(run.id);
    if (existing === undefined || existing.status !== "running") return;
    let handedOff = false;
    const startStore: WorkflowStore = {
      acceptRun: async (input) => {
        if (!handedOff && input.workflowId === existing.workflowId) {
          handedOff = true;
          return { action: "started", run: existing };
        }
        return scopedStore.acceptRun(input);
      },
      loadRun: (id) => scopedStore.loadRun(id),
      listRuns: (filter) => scopedStore.listRuns(filter),
      dequeueNextRun: (wfId, subj, at) => scopedStore.dequeueNextRun(wfId, subj, at),
      beginStepAttempt: (input) => scopedStore.beginStepAttempt(input),
      setAttemptLeases: (id, leases) => scopedStore.setAttemptLeases(id, leases),
      setAttemptExecutionId: (id, execId) => scopedStore.setAttemptExecutionId(id, execId),
      suspendStepAttempt: (id, wait) => scopedStore.suspendStepAttempt(id, wait),
      completeStepAttempt: (input) => scopedStore.completeStepAttempt(input),
      transitionRun: (input) => scopedStore.transitionRun(input),
      listSuspendedWaits: (kind, opts) => scopedStore.listSuspendedWaits(kind, opts),
      findExpiredWaits: (at) => scopedStore.findExpiredWaits(at),
      publishWorkflowOutput: (input) => scopedStore.publishWorkflowOutput(input),
      findWorkflowOutput: (wfId, key) => scopedStore.findWorkflowOutput(wfId, key),
      openGate: (input) => scopedStore.openGate(input),
      getGate: (gateId) => scopedStore.getGate(gateId),
      listOpenGates: (filter) => scopedStore.listOpenGates(filter),
      resolveGate: (gateId, resolution) => scopedStore.resolveGate(gateId, resolution),
      expireGate: (gateId) => scopedStore.expireGate(gateId),
      cancelRunGates: (id) => scopedStore.cancelRunGates(id),
    };
    const scopedEngine = this.createScopedEngine(
      database,
      startStore,
      [workflowIr],
      runner,
      run.organizationId,
    );
    await scopedEngine.start({
      workflowId: workflowIr.id,
      inputs: existing.inputs,
      ...(existing.event === undefined ? {} : { event: existing.event }),
      ...(existing.subjectKey === undefined ? {} : { subjectKey: existing.subjectKey }),
      subjectData: existing.subjectData,
    });
  }

  private async tickExpiredWaits(database: Database): Promise<void> {
    const due = await database.workflows.findExpiredWaits(this.now());
    if (due.length === 0) return;

    const grouped = await this.groupRunsByScope(
      database,
      due.map((entry) => entry.runId),
    );
    for (const group of grouped.values()) {
      const outcomes = createLocalDispatchOutcomes();
      const runner = this.createAgentRunner(database, outcomes);
      const scopedStore = database.workflowStore(group.scope);
      const scopedEngine = this.createScopedEngine(
        database,
        scopedStore,
        Array.from(group.workflows.values()),
        runner,
        group.scope.organizationId,
      );
      await scopedEngine.tick();
      await this.settleLocalOutcomes(database, outcomes);
    }
  }

  private async settleWakeupOutcomes(
    database: Database,
    primaryRunId: string,
    wakeup: WorkflowWakeupRecord,
    outcomes: LocalDispatchOutcomes,
  ): Promise<"ok" | "deferred" | "errored"> {
    const primaryError = outcomes.errors.get(primaryRunId);
    outcomes.errors.delete(primaryRunId);
    const primaryDeferred = outcomes.deferred.get(primaryRunId);
    outcomes.deferred.delete(primaryRunId);

    // Settle any secondary run (e.g. a queued successor dequeued during finalizeRunTerminal)
    // using that run's own persisted scope and workflow IR.
    await this.settleLocalOutcomes(database, outcomes);

    if (primaryError !== undefined) {
      this.report(primaryError, "workflow_v2.wakeup.dispatch", { triggerRunId: primaryRunId });
      await database.wakeWorkflowRun(primaryRunId, this.now());
      return "errored";
    }
    if (primaryDeferred !== undefined) {
      await this.revertUnstartedStepForDeferral(
        database,
        primaryRunId,
        primaryDeferred.request.stepId,
      );
      const now = this.now();
      if (wakeup.leaseExpiresAt !== null) {
        await database.deferWorkflowWakeupForDaemon(primaryRunId, wakeup.leaseExpiresAt, {
          daemonId: primaryDeferred.daemonId,
          releasedAt: now,
          retryAt: new Date(now.getTime() + OFFLINE_DAEMON_RETRY_MS),
        });
      } else {
        await database.wakeWorkflowRun(
          primaryRunId,
          new Date(now.getTime() + OFFLINE_DAEMON_RETRY_MS),
        );
      }
      return "deferred";
    }
    return "ok";
  }

  private async settleLocalOutcomes(
    database: Database,
    outcomes: LocalDispatchOutcomes,
  ): Promise<void> {
    for (const [runId, error] of Array.from(outcomes.errors.entries())) {
      outcomes.errors.delete(runId);
      this.report(error, "workflow_v2.advance.dispatch", { triggerRunId: runId });
      await database.wakeWorkflowRun(runId, this.now());
    }
    for (const [runId, deferred] of Array.from(outcomes.deferred.entries())) {
      outcomes.deferred.delete(runId);
      await this.revertUnstartedStepForDeferral(database, runId, deferred.request.stepId);
      const now = this.now();
      await database.wakeWorkflowRun(runId, new Date(now.getTime() + OFFLINE_DAEMON_RETRY_MS));
    }
  }

  private async revertUnstartedStepForDeferral(
    database: Database,
    runId: string,
    stepId: string,
  ): Promise<void> {
    const run = await database.findTriggerRunById(runId);
    if (run === undefined || run.outcome !== "accepted" || run.workflowVersion !== 2) return;
    const revision = await database.findProjectConfigurationRevision(
      run.projectId,
      run.configurationRevisionId,
    );
    const workflowIr = revision?.workflowIr ?? null;
    const scopedStore = database.workflowStore({
      organizationId: run.organizationId,
      projectId: run.projectId,
      configurationRevisionId: run.configurationRevisionId,
    });
    const currentSteps = await database.listWorkflowStepRunsForTriggerRun(runId);
    const unstarted = currentSteps.find(
      (candidate) =>
        candidate.stepId === stepId &&
        candidate.status === "running" &&
        candidate.agentExecutionId === null,
    );
    if (unstarted !== undefined) {
      const incrementLoop = workflowIr?.states[stepId] !== undefined;
      await scopedStore.revertUnstartedAttempt(
        runId,
        unstarted.id,
        incrementLoop ? stepId : undefined,
      );
    }
  }

  private async groupRunsByScope(
    database: Database,
    runIds: readonly string[],
  ): Promise<
    Map<
      string,
      {
        scope: { organizationId: string; projectId: string; configurationRevisionId: string };
        workflows: Map<string, WorkflowIR>;
      }
    >
  > {
    const groups = new Map<
      string,
      {
        scope: { organizationId: string; projectId: string; configurationRevisionId: string };
        workflows: Map<string, WorkflowIR>;
      }
    >();
    for (const runId of runIds) {
      const run = await database.findTriggerRunById(runId);
      if (run?.outcome !== "accepted" || run.workflowVersion !== 2) continue;
      const revision = await database.findProjectConfigurationRevision(
        run.projectId,
        run.configurationRevisionId,
      );
      if (revision?.workflowIr === null || revision?.workflowIr === undefined) continue;
      const scopeKey = `${run.organizationId}:${run.projectId}:${run.configurationRevisionId}`;
      let group = groups.get(scopeKey);
      if (group === undefined) {
        group = {
          scope: {
            organizationId: run.organizationId,
            projectId: run.projectId,
            configurationRevisionId: run.configurationRevisionId,
          },
          workflows: new Map(),
        };
        groups.set(scopeKey, group);
      }
      group.workflows.set(revision.workflowIr.id, revision.workflowIr);
    }
    return groups;
  }

  private createAgentRunner(database: Database, outcomes: LocalDispatchOutcomes): HubAgentRunner {
    return new HubAgentRunner({
      database,
      entitlements: this.options.entitlements,
      ...(this.options.executionAuthority === undefined
        ? {}
        : { executionAuthority: this.options.executionAuthority }),
      ...(this.options.dispatchLaunchMachineIntent === undefined
        ? {}
        : { dispatchLaunchMachineIntent: this.options.dispatchLaunchMachineIntent }),
      ...(this.options.dispatchableDaemonIds === undefined
        ? {}
        : { dispatchableDaemonIds: this.options.dispatchableDaemonIds }),
      ...(this.options.validateLaunchMachineIntent === undefined
        ? {}
        : { validateLaunchMachineIntent: this.options.validateLaunchMachineIntent }),
      ...(this.options.onCancelExecution === undefined
        ? {}
        : { onCancelExecution: this.options.onCancelExecution }),
      ...(this.options.onReleaseAuthority === undefined
        ? {}
        : { onReleaseAuthority: this.options.onReleaseAuthority }),
      onDispatchDeferred: (request, daemonId) => {
        outcomes.deferred.set(request.runId, { request, daemonId });
      },
      onDispatchError: (request, error) => {
        outcomes.errors.set(request.runId, error);
      },
      ...(this.options.onWorkflowRunStarted === undefined
        ? {}
        : {
            onRunStarted: async (run) => {
              await this.options.onWorkflowRunStarted?.(run);
            },
          }),
      now: this.now,
      logger: this.logger,
    });
  }

  private createScopedEngine(
    database: Database,
    store: WorkflowStore,
    workflows: readonly WorkflowIR[],
    runner: HubAgentRunner,
    organizationId: string,
  ): WorkflowEngine {
    return createWorkflowEngine({
      store,
      runner,
      gates: this.gateSink,
      integrations: this.integrations,
      clock: { now: () => this.now() },
      scopeId: organizationId,
      connections: createOrgIntegrationConnections(database, organizationId),
      workflows: workflows.map(prepareWorkflowIrForExecution),
      log: {
        debug: () => {},
        info: (message, meta) => this.logger.info({ component: "workflows", ...meta }, message),
        warn: (message, meta) => this.logger.warn({ component: "workflows", ...meta }, message),
        error: (message, meta) => this.logger.error({ component: "workflows", ...meta }, message),
      },
    });
  }

  private async normalizeProviderEvent(
    database: Database,
    event: DurableProviderEvent,
    ghEvent?: NormalizedGitHubEvent,
    ghSemanticEvent?: string,
  ): Promise<NormalizedIntegrationEvent> {
    const rawPayload = toWorkflowJsonObject(
      ghEvent !== undefined ? ghEvent.payload : event.payload,
    );
    let connectionSlug: string | undefined;
    if (event.connectionId !== null) {
      const usage = await database.organizationConnectionUsage(event.organizationId);
      const all = [...usage.github, ...usage.slack, ...usage.discord, ...usage.linear];
      connectionSlug = all.find((item) => item.id === event.connectionId)?.slug;
    }

    const actor = extractActor(rawPayload);
    const prompt = typeof rawPayload["prompt"] === "string" ? rawPayload["prompt"] : undefined;

    return {
      id: event.deliveryId,
      type: ghSemanticEvent ?? event.source,
      ...(connectionSlug === undefined ? {} : { connection: connectionSlug }),
      ...(actor === undefined ? {} : { actor }),
      payload: rawPayload,
      ...(prompt === undefined ? {} : { prompt }),
      occurredAt: event.receivedAt,
    };
  }

  private report(error: unknown, operation: string, context?: Record<string, unknown>): void {
    reportFailure(error, { component: "workflows", operation, ...context });
  }
}

function resolveInputsWithDefaults(
  workflow: WorkflowIR,
  provided: Readonly<Record<string, WorkflowJsonValue>>,
): Record<string, WorkflowJsonValue> {
  const resolved: Record<string, WorkflowJsonValue> = { ...provided };
  if (workflow.inputs !== undefined) {
    for (const [name, spec] of Object.entries(workflow.inputs)) {
      if (resolved[name] === undefined && spec.default !== undefined) {
        resolved[name] = spec.default;
      }
    }
  }
  return resolved;
}

function resolveSubjectKey(
  workflow: WorkflowIR,
  event: NormalizedIntegrationEvent,
  inputs: Readonly<Record<string, WorkflowJsonValue>>,
  subjectData: Readonly<Record<string, WorkflowJsonValue>>,
): string | undefined {
  if (event.subject?.key !== undefined) return event.subject.key;
  if (workflow.subject === undefined) return undefined;
  return evaluateWorkflowIRString(workflow.subject.key, {
    event: event.payload,
    prompt: event.prompt ?? "",
    inputs,
    subjectKey: null,
    subjectData,
    workflowValues: workflow.values,
  });
}

function readExecutionOutcome(result: unknown): string {
  if (isRecord(result)) {
    const output = isRecord(result["output"]) ? result["output"] : result;
    if (typeof output["outcome"] === "string" && output["outcome"].length > 0) {
      return output["outcome"];
    }
  }
  return "ok";
}

function readExecutionOutput(result: unknown): Record<string, JsonValue> | undefined {
  if (!isRecord(result)) return undefined;
  const output = result["output"];
  return isRecord(output) ? toHubJsonRecord(output) : undefined;
}

function readSenderId(sender: Record<string, unknown>): string | undefined {
  if (typeof sender["id"] === "number" || typeof sender["id"] === "string") {
    return String(sender["id"]);
  }
  if (typeof sender["login"] === "string") {
    return sender["login"];
  }
  return undefined;
}

function extractActor(
  payload: Readonly<Record<string, unknown>>,
): NormalizedIntegrationEvent["actor"] | undefined {
  const sender = payload["sender"];
  if (isRecord(sender)) {
    const id = readSenderId(sender);
    if (id !== undefined) {
      const login = typeof sender["login"] === "string" ? sender["login"] : undefined;
      const isBot = sender["type"] === "Bot";
      return { id, ...(login === undefined ? {} : { login }), isBot, isSelfApp: false };
    }
  }
  if (typeof payload["actor"] === "string" && payload["actor"].length > 0) {
    return {
      id: payload["actor"],
      login: payload["actor"],
      isBot: false,
      isSelfApp: false,
    };
  }
  return undefined;
}

function resolveMatchingBinding(
  workflowIr: WorkflowIR,
  source: string,
  semanticEvent: string | undefined,
): { eventName: string; binding: WorkflowIR["on"][string] } | undefined {
  if (!workflowIr.enabled) return undefined;
  if (workflowIr.on[source] !== undefined) {
    return { eventName: source, binding: workflowIr.on[source] };
  }
  if (semanticEvent !== undefined && workflowIr.on[semanticEvent] !== undefined) {
    return { eventName: semanticEvent, binding: workflowIr.on[semanticEvent] };
  }
  return undefined;
}

function parseNormalizedGitHubEvent(
  event: DurableProviderEvent,
): NormalizedGitHubEvent | undefined {
  const parsed = NormalizedGitHubEventSchema.safeParse(event.payload);
  return parsed.success ? parsed.data : undefined;
}

function matchBindingOrDropReason(input: {
  readonly workflowId: string;
  readonly matchedEventName: string;
  readonly binding: WorkflowIR["on"][string];
  readonly event: NormalizedIntegrationEvent;
  readonly ghEvent: NormalizedGitHubEvent | undefined;
  readonly connectionId: string | null;
  readonly integrations: readonly WorkflowIntegration[];
}): ProviderEventDropReasonCode | undefined {
  const { workflowId, matchedEventName, binding, event, ghEvent, connectionId, integrations } =
    input;
  if (binding.connection !== undefined && binding.connection !== event.connection) {
    return "trigger_filters_rejected";
  }
  const filters = binding.filters;
  const dotIdx = matchedEventName.indexOf(".");
  if (dotIdx > 0) {
    const integrationId = matchedEventName.slice(0, dotIdx);
    const integration = integrations.find((item) => item.id === integrationId);
    const triggerSpec = integration?.triggers?.[matchedEventName];
    if (triggerSpec?.matchFilters !== undefined) {
      return triggerSpec.matchFilters(event, filters ?? {})
        ? undefined
        : "trigger_filters_rejected";
    }
  }

  if (ghEvent === undefined || filters === undefined) {
    return "trigger_filters_rejected";
  }

  const parsedFilter = V2GitHubTriggerFilterSchema.safeParse(filters);
  if (!parsedFilter.success) {
    return "trigger_filters_rejected";
  }

  // Reuse v1's canonical GitHub event classifier and trigger matcher (actor ownership on
  // author_associations, closed-by-default actor gate, title+body text matching, labels.every).
  const matches = matchTriggers(
    {
      triggers: [
        {
          name: workflowId,
          on: matchedEventName,
          filters: parsedFilter.data,
        },
      ],
    },
    ghEvent,
    connectionId,
  );
  return matches.length === 0 ? "trigger_filters_rejected" : undefined;
}

function createOrgIntegrationConnections(
  database: Database,
  organizationId: string,
): IntegrationConnections {
  const load = async (): Promise<readonly IntegrationConnectionRecord[]> => {
    const usage = await database.organizationConnectionUsage(organizationId);
    return usage.github.map((connection) => ({
      id: connection.id,
      name: connection.slug,
      integration: GITHUB_WORKFLOW_INTEGRATION_ID,
      config: {
        installationId: connection.installationId,
        accountLogin: connection.accountLogin,
        status: connection.status,
      },
    }));
  };
  return {
    async get(connectionNameOrId: string) {
      const all = await load();
      return all.find((item) => item.name === connectionNameOrId || item.id === connectionNameOrId);
    },
    list: load,
  };
}

/**
 * Promotes `auth.github.connection` into `input.connection` on GitHub integration steps when
 * `input.connection` is omitted and strips the step-level `auth.github` block so `@getpaseo/workflows`
 * executes the step via its short-lived installation client while holding zero leases across waits.
 */
function prepareWorkflowIrForExecution(workflowIr: WorkflowIR): WorkflowIR {
  let changed = false;
  const nextStates: Record<string, StepIR> = {};
  for (const [stateId, step] of Object.entries(workflowIr.states)) {
    if (step.kind === "integration" && step.integration === GITHUB_WORKFLOW_INTEGRATION_ID) {
      const normalized = normalizeGitHubIntegrationStep(step);
      if (normalized !== step) changed = true;
      nextStates[stateId] = normalized;
    } else {
      nextStates[stateId] = step;
    }
  }
  return changed ? { ...workflowIr, states: nextStates } : workflowIr;
}

function normalizeGitHubIntegrationStep(step: IntegrationStepIR): IntegrationStepIR {
  const authGitHub = step.auth?.["github"];
  if (authGitHub === undefined) return step;

  const authConnection = authGitHub["connection"];
  const nextInput =
    step.input["connection"] === undefined &&
    typeof authConnection === "string" &&
    authConnection.trim().length > 0
      ? {
          ...step.input,
          connection: { kind: "literal" as const, value: authConnection.trim() },
        }
      : step.input;

  const remainingAuth: Record<string, AuthGrantIR> = {};
  for (const [key, grant] of Object.entries(step.auth ?? {})) {
    if (key !== "github") {
      remainingAuth[key] = grant;
    }
  }

  const { auth: _omittedAuth, ...rest } = step;
  return {
    ...rest,
    input: nextInput,
    ...(Object.keys(remainingAuth).length === 0 ? {} : { auth: remainingAuth }),
  };
}

function createSingleRunWaitStore(
  scopedStore: HubWorkflowStoreContract,
  runId: string,
): WorkflowStore {
  return {
    acceptRun: (input) => scopedStore.acceptRun(input),
    loadRun: (id) => scopedStore.loadRun(id),
    listRuns: (filter) => scopedStore.listRuns(filter),
    dequeueNextRun: (wfId, subj, at) => scopedStore.dequeueNextRun(wfId, subj, at),
    beginStepAttempt: (input) => scopedStore.beginStepAttempt(input),
    setAttemptLeases: (id, leases) => scopedStore.setAttemptLeases(id, leases),
    setAttemptExecutionId: (id, execId) => scopedStore.setAttemptExecutionId(id, execId),
    suspendStepAttempt: (id, wait) => scopedStore.suspendStepAttempt(id, wait),
    completeStepAttempt: (input) => scopedStore.completeStepAttempt(input),
    transitionRun: (input) => scopedStore.transitionRun(input),
    listSuspendedWaits: async (kind, opts) => {
      const waits = await scopedStore.listSuspendedWaits(kind, opts);
      return waits.filter((entry) => entry.runId === runId);
    },
    findExpiredWaits: (at) => scopedStore.findExpiredWaits(at),
    publishWorkflowOutput: (input) => scopedStore.publishWorkflowOutput(input),
    findWorkflowOutput: (wfId, key) => scopedStore.findWorkflowOutput(wfId, key),
    openGate: (input) => scopedStore.openGate(input),
    getGate: (gateId) => scopedStore.getGate(gateId),
    listOpenGates: (filter) => scopedStore.listOpenGates(filter),
    resolveGate: (gateId, resolution) => scopedStore.resolveGate(gateId, resolution),
    expireGate: (gateId) => scopedStore.expireGate(gateId),
    cancelRunGates: (id) => scopedStore.cancelRunGates(id),
  };
}
