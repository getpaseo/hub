import {
  type ActiveAuthLease,
  createWorkflowEngine,
  type IntegrationConnectionRecord,
  type IntegrationConnections,
  type JsonValue as WorkflowJsonValue,
  type NormalizedIntegrationEvent,
  type StepRetryWaitReason,
  type StepWaitSpec,
  type SuspendedWaitRecord,
  type WorkflowEngine,
  type WorkflowIR,
  type WorkflowRunSnapshot,
  type WorkflowStore,
  WorkflowValidationError,
} from "@getpaseo/workflows";
import { validateWorkflowIR } from "@getpaseo/workflows/ir";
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
import type {
  DispatchLaunchMachineIntent,
  LaunchMachineIntent,
} from "../dispatcher/launch-machine-intent.js";
import { decodeEntitlementDenialFailureReason } from "../entitlements/denial.js";
import type { EntitlementsService } from "../entitlements/service.js";
import type { ExecutionAuthority } from "../execution-authority/index.js";
import { reportFailure } from "../failures/index.js";
import { GITHUB_WORKFLOW_INTEGRATION_ID } from "../integrations/github/index.js";
import type { HubIntegrationStepSpec, HubWorkflowIntegration } from "./integration-contract.js";
import { logger as defaultLogger } from "../logger.js";
import type { ProviderEventDropReasonCode } from "../triggers/drop-reason.js";
import { parseInvocation, type InvocationParseResult } from "../triggers/invocation.js";
import { classifyGitHubEvent } from "../triggers/github/classification.js";
import { matchTriggers } from "../triggers/github/match.js";
import { buildGitHubTriggerContext } from "../triggers/github/provider.js";
import type { TriggerDispatchOutcome } from "../triggers/index.js";
import {
  evaluateWorkflowIRString,
  HubAgentRunner,
  isDaemonUnavailableWait,
  type HubAgentRunnerScope,
} from "./hub-agent-runner.js";
import { HubGateSink } from "./hub-gate-sink.js";
import type { HubWorkflowStoreContract, HubWorkflowStoreScope } from "./hub-store.js";
import { isStepLimitWait } from "./step-limits.js";
import { toHubJsonRecord, toWorkflowJsonObject } from "./json-bridge.js";
import { isRecord, isRecoverablePreHandoffExecution, readFailureReason } from "./step-context.js";
import { reportedOutcome } from "./step-outcome.js";
import { recordRuntime } from "./run-deadline.js";
import { V2GitHubTriggerFilterSchema } from "./v2-compile.js";

const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_WORKER_INTERVAL_MS = 250;

/** Dispatch errors collected while the engine runs, by run id. */
type DispatchErrors = Map<string, unknown>;

export interface WorkflowV2EngineOptions {
  readonly database: Database | null;
  readonly entitlements: EntitlementsService | null;
  readonly executionAuthority?: ExecutionAuthority;
  readonly integrations?: readonly HubWorkflowIntegration[];
  readonly dispatchLaunchMachineIntent?: DispatchLaunchMachineIntent;
  readonly dispatchableDaemonIds?: () => readonly string[];
  readonly validateLaunchMachineIntent?: (intent: LaunchMachineIntent) => void;
  readonly onCancelExecution?: (execution: AgentExecutionRecord, reason: string) => Promise<void>;
  readonly onReleaseAuthority?: (executionId: string) => Promise<void>;
  readonly onWorkflowRunStarted?: (
    run: AcceptedTriggerRunRecord,
  ) => Promise<JsonValue | null | void>;
  readonly leaseMs?: number;
  readonly workerIntervalMs?: number;
  readonly now?: () => Date;
  readonly logger?: Pick<Logger, "info" | "warn" | "error">;
}

/**
 * Isolated durable coordinator for `version: 2` workflows (`workflow_version = 2`).
 * Ingress only accepts runs and enqueues wakeups/signals; the single worker loop owns all
 * step execution, signal delivery, completions, wait expirations, and deadline cancellations.
 */
export class WorkflowV2Engine {
  private readonly leaseMs: number;
  private readonly workerIntervalMs: number;
  private readonly now: () => Date;
  private readonly logger: Pick<Logger, "info" | "warn" | "error">;
  private readonly integrations: readonly HubWorkflowIntegration[];
  private readonly gateSink: HubGateSink;
  private worker: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<void> | undefined;
  private stopped = false;

  constructor(private readonly options: WorkflowV2EngineOptions) {
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    this.workerIntervalMs = options.workerIntervalMs ?? DEFAULT_WORKER_INTERVAL_MS;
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
  ): Promise<TriggerDispatchOutcome> {
    const database = this.options.database;
    if (database === null) {
      throw new DatabaseUnavailableError();
    }

    const ghEvent = event.source.startsWith("github.")
      ? parseNormalizedGitHubEvent(event)
      : undefined;
    const ghSemanticEvent =
      ghEvent === undefined ? undefined : classifyGitHubEvent(ghEvent).semanticEvent;
    const normalized = await this.normalizeProviderEvent(database, event, ghEvent, ghSemanticEvent);

    if (event.source === "manual.run") {
      const manualBinding = workflowIr.enabled ? workflowIr.on["manual.run"] : undefined;
      return this.acceptManualTriggerEvent(database, event, normalized, workflowIr, manualBinding);
    }

    const matchedBinding = resolveMatchingBinding(workflowIr, event.source, ghSemanticEvent);
    if (matchedBinding === undefined) {
      await database.markProviderEventDropped(
        event.providerEventReceiptId,
        "no_trigger_for_source",
      );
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
      await database.markProviderEventDropped(event.providerEventReceiptId, dropReason);
      return { providerEventReceiptId: event.providerEventReceiptId };
    }

    const provider = event.source.split(".", 1)[0] ?? "manual";
    const githubTriggerContext =
      ghEvent === undefined ? undefined : buildGitHubTriggerContext(event.organizationId, ghEvent);
    await this.acceptAndEnqueueRun(
      database,
      {
        organizationId: event.organizationId,
        projectId: event.projectId,
        configurationRevisionId: event.configurationRevisionId,
        defaultReceiptId: event.providerEventReceiptId,
        triggerContext: githubTriggerContext ?? {
          provider,
          deliveryId: event.deliveryId,
          connectionId: event.connectionId,
          resourceId: event.resourceId,
          event: event.payload,
        },
        outputContext: githubTriggerContext ?? {
          provider,
          connectionId: event.connectionId,
          resourceId: event.resourceId,
        },
      },
      workflowIr,
      normalized,
      resolveInputsWithDefaults(workflowIr, {}),
      event.providerEventReceiptId,
    );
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
        stepSpec.matchesWaitEvent !== undefined &&
        !stepSpec.matchesWaitEvent(event, wait.input)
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

  /**
   * Wakes runs parked on an unavailable daemon. A run whose own daemon is still away parks again
   * without any credential being issued.
   */
  async daemonConnected(): Promise<void> {
    const database = this.options.database;
    if (database === null) return;
    const parked = await database.workflows.listSuspendedWaits("pending");
    // Only daemon-unavailability waits (`target_unavailable`, `daemon_unavailable`) are unblocked by a daemon reconnect.
    // Never wake step_retry_backoff, step_concurrency_limit, step_pace_limit, or lease_revocation_failed early.
    const onDaemon = parked.filter((entry) => isDaemonUnavailableWait(entry.wait));
    for (const runId of new Set(onDaemon.map((entry) => entry.runId))) {
      await database.wakeWorkflowRun(runId, this.now());
    }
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
  ): Promise<TriggerDispatchOutcome> {
    const payload = isRecord(event.payload) ? event.payload : {};
    const requestedTrigger =
      typeof payload["trigger"] === "string" ? payload["trigger"] : undefined;
    if (
      binding === undefined ||
      (requestedTrigger !== undefined && requestedTrigger !== workflowIr.id)
    ) {
      await database.markProviderEventDropped(
        event.providerEventReceiptId,
        "no_trigger_for_source",
      );
      return { providerEventReceiptId: event.providerEventReceiptId };
    }

    const invocation = resolveManualInvocation(workflowIr, payload["input"]);
    const triggerContext = {
      provider: "manual" as const,
      deliveryId: event.deliveryId,
      event: payload,
    };
    if (invocation.status === "rejected") {
      await database.createRejectedTriggerRun({
        organizationId: event.organizationId,
        projectId: event.projectId,
        configurationRevisionId: event.configurationRevisionId,
        providerEventReceiptId: event.providerEventReceiptId,
        configuredTriggerName: workflowIr.id,
        prompt: invocation.prompt,
        inputs: invocation.inputs,
        triggerContext,
        outputContext: { provider: "manual" },
        rejection: invocation.rejection,
        createdAt: this.now(),
      });
      return { providerEventReceiptId: event.providerEventReceiptId };
    }
    const ignored = await this.acceptAndEnqueueRun(
      database,
      {
        organizationId: event.organizationId,
        projectId: event.projectId,
        configurationRevisionId: event.configurationRevisionId,
        defaultReceiptId: event.providerEventReceiptId,
        triggerContext,
        outputContext: { provider: "manual" },
      },
      workflowIr,
      invocation.prompt === undefined ? normalized : { ...normalized, prompt: invocation.prompt },
      invocation.inputs,
      event.providerEventReceiptId,
    );
    return {
      providerEventReceiptId: event.providerEventReceiptId,
      ...(ignored ? { ignored: true as const } : {}),
    };
  }

  /** Accepts a run of `workflowIr` under `scope`, which this method bounds by the workflow's `max_runtime`. */
  private async acceptAndEnqueueRun(
    database: Database,
    scope: HubWorkflowStoreScope,
    workflowIr: WorkflowIR,
    event: NormalizedIntegrationEvent,
    inputs: Readonly<Record<string, WorkflowJsonValue>>,
    providerEventReceiptId: string,
  ): Promise<boolean> {
    const scopedStore = database.workflowStore({
      ...scope,
      runtime: recordRuntime(workflowIr.maxRuntimeMs),
    });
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

    if (accepted.action === "ignored") {
      return true;
    }
    if (accepted.action === "queued") {
      return false;
    }
    if (accepted.action === "signal") {
      const enqueued = await database.enqueueV2WorkflowSignal(accepted.existingRun.id, event, now);
      if (enqueued) {
        await database.markProviderEventWaitSignal(providerEventReceiptId);
      }
      return false;
    }
    if (accepted.action === "replaced") {
      await this.releaseSupersededRun(database, scopedStore, accepted.cancelledRun);
    }
    await database.wakeWorkflowRun(accepted.run.id, now);
    return false;
  }

  /** Hub accepts runs without advancing them, so it releases what a superseded run still holds. */
  private async releaseSupersededRun(
    database: Database,
    scopedStore: HubWorkflowStoreContract,
    cancelledRun: WorkflowRunSnapshot,
  ): Promise<void> {
    const scope = await database.findTriggerRunById(cancelledRun.id);
    if (scope?.outcome !== "accepted") return;
    const runner = this.createAgentRunner(database, new Map(), scope);
    // Acceptance already recorded these attempts as cancelled, so the engine would not stop them.
    for (const attempt of cancelledRun.attempts) {
      if (attempt.status === "running") {
        await runner.cancel(attempt.executionId, "superseded_by_new_run");
      }
    }
    const engine = this.createScopedEngine(database, scopedStore, [], runner, scope.organizationId);
    await engine.cancel(cancelledRun.id, "superseded_by_new_run");
  }

  private async runCycle(database: Database): Promise<void> {
    await this.recoverExpiredDeadlines(database);
    await database.recoverV2WorkflowWakeups(this.now());
    await this.drainWakeups(database);
    const queuedRetries = await this.tickExpiredWaits(database);

    const enqueuedPolls = await this.enqueueDueIntegrationPolls(database);
    if (queuedRetries + enqueuedPolls > 0) {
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
    const minPollIntervalMs = this.resolveMinIntegrationPollIntervalMs();
    if (minPollIntervalMs === undefined) return 0;
    const now = this.now();
    const dueWaits = await database.listDueV2IntegrationWaitsForPoll(now, minPollIntervalMs);
    if (dueWaits.length === 0) return 0;
    let enqueued = 0;

    for (const entry of dueWaits) {
      const integration = this.integrations.find((item) => item.id === entry.integrationId);
      const waitPoll = integration?.steps?.[entry.stepName]?.waitPoll;
      if (waitPoll === undefined) continue;
      const intervalMs = waitPoll.defaultIntervalMs;
      const pollEvent = waitPoll.buildEvent({
        attemptId: entry.attemptId,
        waitKey: entry.waitKey,
        waitInput: entry.input,
        now,
      });
      const added = await database.enqueueV2WorkflowPollSignal(
        entry.runId,
        entry.attemptId,
        pollEvent,
        now,
        intervalMs,
      );
      if (added) {
        enqueued += 1;
      }
    }
    return enqueued;
  }

  private resolveMinIntegrationPollIntervalMs(): number | undefined {
    let minIntervalMs: number | undefined;
    for (const integration of this.integrations) {
      for (const step of Object.values(integration.steps ?? {})) {
        if (step.waitPoll === undefined) continue;
        const intervalMs = step.waitPoll.defaultIntervalMs;
        if (minIntervalMs === undefined || intervalMs < minIntervalMs) {
          minIntervalMs = intervalMs;
        }
      }
    }
    return minIntervalMs;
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
    const workflowIr = await this.loadRunWorkflow(database, run);
    if (workflowIr === undefined) return;

    const scopedStore = database.workflowStore({
      organizationId: run.organizationId,
      projectId: run.projectId,
      configurationRevisionId: run.configurationRevisionId,
    });
    const dispatchErrors: DispatchErrors = new Map();
    const runner = this.createAgentRunner(database, dispatchErrors, run);
    const scopedEngine = this.createScopedEngine(
      database,
      scopedStore,
      [workflowIr],
      runner,
      run.organizationId,
    );

    if (entry.kind === "whole_run") {
      await scopedEngine.cancel(run.id, "whole_run_timeout");
      await this.settleDispatchErrors(database, dispatchErrors);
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
      await this.settleDispatchErrors(database, dispatchErrors);
    }
  }

  /**
   * The workflow an accepted run executes. A run whose stored workflow the engine refuses, such as
   * one compiled by an older Hub, is failed here: left to the engine, it would fail every pass of
   * the worker and take the passes of other runs with it.
   */
  private async loadRunWorkflow(
    database: Database,
    run: AcceptedTriggerRunRecord,
  ): Promise<WorkflowIR | undefined> {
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
      return undefined;
    }
    try {
      validateWorkflowIR(workflowIr, { integrations: this.integrations });
    } catch (error) {
      if (!(error instanceof WorkflowValidationError)) throw error;
      const issues = error.issues.map((issue) => issue.message).join("; ");
      this.report(error, "workflow_v2.stored_workflow.read", { triggerRunId: run.id });
      await this.failRun(
        database,
        run,
        `stored workflow can no longer be read, deploy it again: ${issues}`,
      );
      return undefined;
    }
    return workflowIr;
  }

  /** Fails a run without the engine, which will not load the workflow the run belongs to. */
  private async failRun(
    database: Database,
    run: AcceptedTriggerRunRecord,
    reason: string,
  ): Promise<void> {
    const store = database.workflowStore({
      organizationId: run.organizationId,
      projectId: run.projectId,
      configurationRevisionId: run.configurationRevisionId,
    });
    const snapshot = await store.loadRun(run.id);
    if (snapshot === undefined) return;
    const runner = this.createAgentRunner(database, new Map(), run);
    const now = this.now();
    for (const attempt of snapshot.attempts) {
      if (attempt.status !== "running" && attempt.status !== "waiting") continue;
      if (attempt.status === "running") await runner.cancel(attempt.executionId, reason);
      await this.revokeAuthLeases(run, attempt.activeLeases);
      await store.completeStepAttempt({
        runId: run.id,
        attemptId: attempt.id,
        status: "failed",
        error: reason,
        now,
      });
    }
    await store.cancelRunGates(run.id);
    await store.transitionRun({ runId: run.id, status: "failed", terminalReason: reason, now });
    if (snapshot.subjectKey === undefined) return;
    const next = await store.dequeueNextRun(snapshot.workflowId, snapshot.subjectKey, now);
    if (next !== undefined) await database.wakeWorkflowRun(next.id, now);
  }

  /**
   * The engine does this when it cancels a run. Every workflow auth lease comes from the execution
   * authority, which keeps retrying a revocation that fails here.
   */
  private async revokeAuthLeases(
    run: AcceptedTriggerRunRecord,
    leases: readonly ActiveAuthLease[],
  ): Promise<void> {
    for (const { leaseId } of leases) {
      try {
        await this.options.executionAuthority?.revokeLease(leaseId);
      } catch (error) {
        this.report(error, "workflow_v2.stored_workflow.revoke_auth", { triggerRunId: run.id });
      }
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

    const workflowIr = await this.loadRunWorkflow(database, run);
    if (workflowIr === undefined) {
      await database.deleteWorkflowWakeup(run.id);
      return;
    }

    const scopedStore = database.workflowStore({
      organizationId: run.organizationId,
      projectId: run.projectId,
      configurationRevisionId: run.configurationRevisionId,
    });
    const dispatchErrors: DispatchErrors = new Map();
    const runner = this.createAgentRunner(database, dispatchErrors, run);

    if (run.deadlineAt.getTime() <= this.now().getTime()) {
      const scopedEngine = this.createScopedEngine(
        database,
        scopedStore,
        [workflowIr],
        runner,
        run.organizationId,
      );
      await scopedEngine.cancel(run.id, "whole_run_timeout");
      await this.settleDispatchErrors(database, dispatchErrors);
      await database.deleteWorkflowWakeup(run.id);
      return;
    }

    if (run.status === "waiting" && (await isParkedOnRunner(scopedStore, run.id))) {
      const scopedEngine = this.createScopedEngine(
        database,
        scopedStore,
        [workflowIr],
        runner,
        run.organizationId,
      );
      await scopedEngine.advance(run.id);
      if (await this.settleDispatchErrors(database, dispatchErrors, run.id)) return;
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
        dispatchErrors,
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
      dispatchErrors,
      wakeup.leasedBeforeClaim,
    );
    if (await this.settleDispatchErrors(database, dispatchErrors, run.id)) {
      return;
    }
    if (reconciled) {
      await database.deleteWorkflowWakeup(run.id);
      return;
    }

    // No active running attempt: advance the accepted running run natively via @getpaseo/workflows.
    await this.advanceAcceptedRun(database, run, workflowIr, scopedStore, runner);
    if (await this.settleDispatchErrors(database, dispatchErrors, run.id)) {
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
    dispatchErrors: DispatchErrors,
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
    let remainingSignals = [...pendingSignals];

    while (remainingSignals.length > 0) {
      const current = await database.findTriggerRunById(run.id);
      if (
        current === undefined ||
        current.outcome !== "accepted" ||
        (current.status !== "waiting" && current.status !== "paused")
      ) {
        for (const leftover of remainingSignals) {
          processedIds.push(leftover.id);
        }
        break;
      }

      const activeWaits = await runOnlyStore.listSuspendedWaits("integration", {
        includePaused: true,
      });
      const batch = coalesceSignalBatchForWaits(remainingSignals, activeWaits, this.integrations);
      remainingSignals = batch.remaining;

      await scopedEngine.ingest(batch.representative);
      for (const id of batch.consumedIds) {
        processedIds.push(id);
      }

      if (await this.settleDispatchErrors(database, dispatchErrors, run.id)) {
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
    dispatchErrors: DispatchErrors,
    leasedBeforeClaim: boolean,
  ): Promise<boolean> {
    for (const step of steps) {
      if (step.status !== "running") continue;
      if (step.agentExecutionId === null) {
        // Recover an unstarted step attempt left behind by a worker crash before execution creation.
        if (workflowIr.states[step.stepId]?.kind === "agent") {
          // Retrying it parked, the engine revokes the leases it still holds before minting again.
          await scopedStore.suspendStepAttempt(
            step.id,
            { kind: "pending", reason: "worker_restart_before_launch" },
            this.now(),
          );
          const engine = this.createScopedEngine(
            database,
            scopedStore,
            [workflowIr],
            runner,
            run.organizationId,
          );
          await engine.advance(run.id);
          return true;
        }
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
        dispatchErrors,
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
    dispatchErrors: DispatchErrors,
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
        dispatchErrors,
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
    dispatchErrors: DispatchErrors,
  ): Promise<void> {
    const res = await runner.start({
      runId: run.id,
      workflowId: workflowIr.id,
      stepId: step.stepId,
      attempt: step.attempt,
      executionId: executionIdForEngine,
      prompt: "",
      env: {},
      // Secrets live only in memory. A persisted intent that needs them fails at launch.
      secrets: {},
    });
    if (dispatchErrors.has(run.id)) {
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
        ...(res.retryable === undefined ? {} : { retryable: res.retryable }),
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
      // Neither has one for a step that declares no outcomes; the engine then reports `ok`.
      const outcome = step.outcome ?? reportedOutcome(execution.result);
      const output = isRecord(step.output)
        ? toHubJsonRecord(step.output)
        : readExecutionOutput(execution.result);
      await scopedEngine.completeAgentStep({
        runId: run.id,
        executionId: executionIdForEngine,
        ...(outcome === undefined ? {} : { outcome }),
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
      ...(decodeEntitlementDenialFailureReason(error) === undefined ? {} : { retryable: false }),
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
    const startStore = delegateWorkflowStore(scopedStore, {
      acceptRun: async (input) => {
        if (!handedOff && input.workflowId === existing.workflowId) {
          handedOff = true;
          return { action: "started", run: existing };
        }
        return scopedStore.acceptRun(input);
      },
    });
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

  /** Returns how many runs it queued instead of advancing them here. */
  private async tickExpiredWaits(database: Database): Promise<number> {
    const now = this.now();
    const due = await database.workflows.findExpiredWaits(now);
    // A run held by a step limit or retry backoff is retried from the wakeup queue, where one worker holds it.
    const retries = due.filter((entry) => isQueuedPendingWait(entry.wait));
    for (const { runId } of retries) await database.nudgeWorkflowRun(runId, now);

    const grouped = await this.groupRunsByScope(
      database,
      due.filter((entry) => !isQueuedPendingWait(entry.wait)).map((entry) => entry.runId),
    );
    for (const group of grouped.values()) {
      const dispatchErrors: DispatchErrors = new Map();
      const runner = this.createAgentRunner(database, dispatchErrors, group.scope);
      const scopedStore = createTimedWaitStore(database.workflowStore(group.scope));
      const scopedEngine = this.createScopedEngine(
        database,
        scopedStore,
        Array.from(group.workflows.values()),
        runner,
        group.scope.organizationId,
      );
      await scopedEngine.tick();
      await this.settleDispatchErrors(database, dispatchErrors);
    }
    return retries.length;
  }

  /** Re-wakes every run whose dispatch failed. Returns whether `primaryRunId` was one of them. */
  private async settleDispatchErrors(
    database: Database,
    dispatchErrors: DispatchErrors,
    primaryRunId?: string,
  ): Promise<boolean> {
    let primaryFailed = false;
    for (const [runId, error] of Array.from(dispatchErrors.entries())) {
      dispatchErrors.delete(runId);
      primaryFailed ||= runId === primaryRunId;
      this.report(error, "workflow_v2.advance.dispatch", { triggerRunId: runId });
      await database.wakeWorkflowRun(runId, this.now());
    }
    return primaryFailed;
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
      const workflowIr = await this.loadRunWorkflow(database, run);
      if (workflowIr === undefined) continue;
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
      group.workflows.set(workflowIr.id, workflowIr);
    }
    return groups;
  }

  private createAgentRunner(
    database: Database,
    dispatchErrors: DispatchErrors,
    scope: HubAgentRunnerScope,
  ): HubAgentRunner {
    return new HubAgentRunner({
      database,
      scope,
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
      onDispatchError: (request, error) => {
        dispatchErrors.set(request.runId, error);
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
    let currentStepAttempt: number | undefined;
    const attemptAwareStore = delegateWorkflowStore(store, {
      beginStepAttempt: async (input) => {
        const attempt = await store.beginStepAttempt(input);
        currentStepAttempt = attempt.attempt;
        return attempt;
      },
      suspendStepAttempt: async (attemptId, wait, now) => {
        currentStepAttempt = undefined;
        return store.suspendStepAttempt(attemptId, wait, now);
      },
      completeStepAttempt: async (input) => {
        currentStepAttempt = undefined;
        return store.completeStepAttempt(input);
      },
      transitionRun: async (input) => {
        currentStepAttempt = undefined;
        return store.transitionRun(input);
      },
    });
    const integrations = this.integrations.map((integration) =>
      wrapIntegrationWithAttempt(integration, () => {
        const attempt = currentStepAttempt;
        currentStepAttempt = undefined;
        return attempt;
      }),
    );

    return createWorkflowEngine({
      store: attemptAwareStore,
      runner,
      gates: this.gateSink,
      integrations,
      clock: { now: () => this.now() },
      // A queued wakeup runs the next in line on its own revision, not this engine's.
      scheduleRunWakeup: (runId, at) => database.nudgeWorkflowRun(runId, at),
      scopeId: organizationId,
      connections: createOrgIntegrationConnections(database, organizationId),
      workflows,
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

type ManualInvocation =
  | { status: "accepted"; inputs: Readonly<Record<string, WorkflowJsonValue>>; prompt?: string }
  | Extract<InvocationParseResult, { status: "rejected" }>;

/**
 * Reads a manual run's `input`: an object from a direct API caller, or the invocation string
 * `paseo hub run` sends (`name=value` flags followed by free text), parsed against the workflow's
 * declared inputs the way Hub parses a chat invocation.
 */
function resolveManualInvocation(workflow: WorkflowIR, input: unknown): ManualInvocation {
  if (isRecord(input)) {
    return {
      status: "accepted",
      inputs: resolveInputsWithDefaults(workflow, toWorkflowJsonObject(input)),
    };
  }
  const parsed = parseInvocation(typeof input === "string" ? input : "", workflow.inputs ?? {});
  if (parsed.status === "rejected") return parsed;
  return { status: "accepted", inputs: parsed.inputs, prompt: parsed.prompt };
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
  readonly integrations: readonly HubWorkflowIntegration[];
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

function coalesceSignalBatchForWaits(
  signals: readonly NormalizedIntegrationEvent[],
  activeWaits: readonly SuspendedWaitRecord[],
  integrations: readonly HubWorkflowIntegration[],
): {
  readonly representative: NormalizedIntegrationEvent;
  readonly consumedIds: readonly string[];
  readonly remaining: NormalizedIntegrationEvent[];
} {
  const first = signals[0]!;
  const firstKey = matchingWaitSignature(first, activeWaits, integrations);
  if (firstKey === undefined) {
    return {
      representative: first,
      consumedIds: [first.id],
      remaining: signals.slice(1),
    };
  }

  let representative = first;
  const consumedIds: string[] = [first.id];
  const remaining: NormalizedIntegrationEvent[] = [];
  for (let i = 1; i < signals.length; i += 1) {
    const candidate = signals[i]!;
    if (matchingWaitSignature(candidate, activeWaits, integrations) === firstKey) {
      representative = candidate;
      consumedIds.push(candidate.id);
    } else {
      remaining.push(candidate);
    }
  }
  return { representative, consumedIds, remaining };
}

function matchingWaitSignature(
  event: NormalizedIntegrationEvent,
  activeWaits: readonly SuspendedWaitRecord[],
  integrations: readonly HubWorkflowIntegration[],
): string | undefined {
  const matchedAttempts: string[] = [];
  for (const entry of activeWaits) {
    const wait = entry.wait;
    if (wait.kind !== "integration") continue;
    const integration = integrations.find((item) => item.id === wait.integrationId);
    const stepSpec = integration?.steps?.[wait.stepName];
    if (stepSpec?.onEvent === undefined) continue;
    if (stepSpec.matchesWaitEvent === undefined || stepSpec.matchesWaitEvent(event, wait.input)) {
      // Only coalesce when every matched wait step explicitly opts in (re-reads external state).
      if (stepSpec.coalesceSignals !== true) {
        return undefined;
      }
      matchedAttempts.push(entry.attemptId);
    }
  }
  return matchedAttempts.length === 0 ? undefined : matchedAttempts.join(",");
}

function delegateWorkflowStore(
  store: WorkflowStore,
  overrides: Partial<WorkflowStore>,
): WorkflowStore {
  return {
    acceptRun: (input) => store.acceptRun(input),
    loadRun: (id) => store.loadRun(id),
    listRuns: (filter) => store.listRuns(filter),
    dequeueNextRun: (wfId, subj, at) => store.dequeueNextRun(wfId, subj, at),
    beginStepAttempt: (input) => store.beginStepAttempt(input),
    setAttemptLeases: (id, leases) => store.setAttemptLeases(id, leases),
    setAttemptExecutionId: (id, execId) => store.setAttemptExecutionId(id, execId),
    suspendStepAttempt: (id, wait, now) => store.suspendStepAttempt(id, wait, now),
    resumeStepAttempt: (id, options) => store.resumeStepAttempt(id, options),
    completeStepAttempt: (input) => store.completeStepAttempt(input),
    transitionRun: (input) => store.transitionRun(input),
    listSuspendedWaits: (kind, opts) => store.listSuspendedWaits(kind, opts),
    findExpiredWaits: (at) => store.findExpiredWaits(at),
    publishWorkflowOutput: (input) => store.publishWorkflowOutput(input),
    findWorkflowOutput: (wfId, key) => store.findWorkflowOutput(wfId, key),
    openGate: (input) => store.openGate(input),
    getGate: (gateId) => store.getGate(gateId),
    listOpenGates: (filter) => store.listOpenGates(filter),
    resolveGate: (gateId, resolution) => store.resolveGate(gateId, resolution),
    expireGate: (gateId) => store.expireGate(gateId),
    cancelRunGates: (id) => store.cancelRunGates(id),
    cancelGate: (gateId) => store.cancelGate(gateId),
    // The engine refuses a limited workflow unless its store says it enforces the limits.
    ...(store.enforcesStepLimits === true ? { enforcesStepLimits: true as const } : {}),
    ...(store.findNextStepLimitWait === undefined
      ? {}
      : {
          findNextStepLimitWait: (wfId, stepId, reasons) =>
            store.findNextStepLimitWait!(wfId, stepId, reasons),
        }),
    // The engine refuses a workflow with step retry unless its store supports atomic parking.
    ...(store.supportsStepRetry === true ? { supportsStepRetry: true as const } : {}),
    ...overrides,
  };
}

/** Whether the run is waiting for its agent runner to accept a step, not for an outside signal. */
async function isParkedOnRunner(store: WorkflowStore, runId: string): Promise<boolean> {
  const run = await store.loadRun(runId);
  return (
    run?.attempts.some(
      (attempt) => attempt.status === "waiting" && attempt.wait?.kind === "pending",
    ) ?? false
  );
}

function createSingleRunWaitStore(
  scopedStore: HubWorkflowStoreContract,
  runId: string,
): WorkflowStore {
  return delegateWorkflowStore(scopedStore, {
    listSuspendedWaits: async (kind, opts) => {
      const waits = await scopedStore.listSuspendedWaits(kind, opts);
      return waits.filter((entry) => entry.runId === runId);
    },
  });
}

const STEP_RETRY_BACKOFF_REASON: StepRetryWaitReason = "step_retry_backoff";

function isQueuedPendingWait(wait: StepWaitSpec): boolean {
  return (
    isStepLimitWait(wait) || (wait.kind === "pending" && wait.reason === STEP_RETRY_BACKOFF_REASON)
  );
}

/** `scopedStore` for `tick()`, which leaves runs held by a step limit or retry backoff to the wakeup queue. */
function createTimedWaitStore(scopedStore: HubWorkflowStoreContract): WorkflowStore {
  return delegateWorkflowStore(scopedStore, {
    findExpiredWaits: async (at) => {
      const waits = await scopedStore.findExpiredWaits(at);
      return waits.filter((entry) => !isQueuedPendingWait(entry.wait));
    },
  });
}

function wrapIntegrationWithAttempt(
  integration: HubWorkflowIntegration,
  consumeAttempt: () => number | undefined,
): HubWorkflowIntegration {
  if (integration.steps === undefined) return integration;
  const wrappedSteps: Record<string, HubIntegrationStepSpec> = {};
  for (const [stepName, spec] of Object.entries(integration.steps)) {
    wrappedSteps[stepName] = {
      ...spec,
      execute: (input, ctx) => {
        const attempt = consumeAttempt();
        return spec.execute(input, attempt === undefined ? ctx : { ...ctx, attempt });
      },
    };
  }
  return {
    ...integration,
    steps: wrappedSteps,
  };
}
