import {
  type ActiveAuthLease,
  createWorkflowEngine,
  type IntegrationConnectionRecord,
  type IntegrationConnections,
  type JsonValue as WorkflowJsonValue,
  type NormalizedIntegrationEvent,
  resolveWorkflowStart,
  type StepAttemptRecord,
  type StepRetryWaitReason,
  type StepWaitSpec,
  type SuspendedWaitRecord,
  type WorkflowEngine,
  type WorkflowIR,
  type WorkflowRunSnapshot,
  WorkflowStartError,
  type WorkflowStore,
  WorkflowValidationError,
} from "@getpaseo/workflows";
import {
  evaluateExpression,
  validateWorkflowIR,
  type ExpressionContext,
  type TriggerIR,
} from "@getpaseo/workflows/ir";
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
import type { EntitlementsService } from "../entitlements/service.js";
import type { ExecutionAuthority } from "../execution-authority/index.js";
import { reportFailure } from "../failures/index.js";
import { GITHUB_WORKFLOW_INTEGRATION_ID } from "../integrations/github/index.js";
import type { HubIntegrationStepSpec, HubWorkflowIntegration } from "./integration-contract.js";
import { logger as defaultLogger } from "../logger.js";
import type { ProviderEventDropReasonCode } from "../triggers/drop-reason.js";
import {
  parseInvocation,
  type InvocationInputDefinitions,
  type InvocationInputs,
  type InvocationParseResult,
  type InvocationRejection,
} from "../triggers/invocation.js";
import { classifyGitHubEvent } from "../triggers/github/classification.js";
import { matchTriggers } from "../triggers/github/match.js";
import { buildGitHubTriggerContext } from "../triggers/github/provider.js";
import type { TriggerDispatchOutcome } from "../triggers/index.js";
import { HubAgentRunner, type HubAgentRunnerScope } from "./hub-agent-runner.js";
import { HubGateSink } from "./hub-gate-sink.js";
import type {
  HubWorkflowStoreContract,
  HubWorkflowStoreScope,
  PinnedWorkflowTarget,
} from "./hub-store.js";
import { isStepLimitWait } from "./step-limits.js";
import { toHubJsonRecord, toWorkflowJsonObject } from "./json-bridge.js";
import { isRecord, isRecoverablePreHandoffExecution, readFailureReason } from "./step-context.js";
import { reportedOutcome, stepFailure } from "./step-outcome.js";
import { recordRuntime } from "./run-deadline.js";
import { attemptVisit } from "./step-visits.js";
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
      const manualTrigger = workflowIr.enabled
        ? workflowIr.on.find((trigger) => trigger.event === "manual.run")
        : undefined;
      return this.acceptManualTriggerEvent(database, event, normalized, workflowIr, manualTrigger);
    }

    const candidates = workflowIr.enabled
      ? workflowIr.on.filter(
          (trigger) => trigger.event === event.source || trigger.event === ghSemanticEvent,
        )
      : [];
    if (candidates.length === 0) {
      await database.markProviderEventDropped(
        event.providerEventReceiptId,
        "no_trigger_for_source",
      );
      return { providerEventReceiptId: event.providerEventReceiptId };
    }

    const matchedTrigger = candidates.find(
      (trigger) =>
        matchTriggerOrDropReason({
          workflowId: workflowIr.id,
          trigger,
          event: normalized,
          ghEvent,
          connectionId: event.connectionId,
          integrations: this.integrations,
        }) === undefined,
    );
    if (matchedTrigger === undefined) {
      await database.markProviderEventDropped(
        event.providerEventReceiptId,
        "trigger_filters_rejected",
      );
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
      matchedTrigger,
      normalized,
      {},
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
    // Only `target_unavailable` waits are unblocked by a daemon reconnect.
    // Never wake step_retry_backoff, step_concurrency_limit, step_pace_limit, or lease_revocation_failed early.
    const onDaemon = parked.filter(
      (entry) => entry.wait.kind === "pending" && entry.wait.reason === "target_unavailable",
    );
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
    trigger: TriggerIR | undefined,
  ): Promise<TriggerDispatchOutcome> {
    const payload = isRecord(event.payload) ? event.payload : {};
    const requestedTrigger =
      typeof payload["trigger"] === "string" ? payload["trigger"] : undefined;
    if (
      trigger === undefined ||
      (requestedTrigger !== undefined && requestedTrigger !== workflowIr.id)
    ) {
      await database.markProviderEventDropped(
        event.providerEventReceiptId,
        "no_trigger_for_source",
      );
      return { providerEventReceiptId: event.providerEventReceiptId };
    }

    const invocation = resolveManualInvocation(workflowIr, trigger, normalized, payload["input"]);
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
    const accepted = await this.acceptAndEnqueueRun(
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
      trigger,
      invocation.prompt === undefined ? normalized : { ...normalized, prompt: invocation.prompt },
      invocation.inputs,
      event.providerEventReceiptId,
    );
    return {
      providerEventReceiptId: event.providerEventReceiptId,
      ...(accepted.ignored ? { ignored: true as const } : {}),
    };
  }

  /** Accepts a run of `workflowIr` under `scope`, bounded by the workflow's `max_runtime`. */
  private async acceptAndEnqueueRun(
    database: Database,
    scope: HubWorkflowStoreScope,
    workflowIr: WorkflowIR,
    trigger: TriggerIR,
    event: NormalizedIntegrationEvent,
    inputs: Readonly<Record<string, WorkflowJsonValue>>,
    providerEventReceiptId: string,
  ): Promise<{ readonly ignored: boolean }> {
    let start: ReturnType<typeof resolveWorkflowStart>;
    try {
      start = resolveWorkflowStart(workflowIr, { trigger, event, inputs });
    } catch (error) {
      if (!(error instanceof WorkflowStartError)) throw error;
      this.logger.warn(
        {
          component: "workflows",
          workflowId: workflowIr.id,
          providerEventReceiptId,
          reason: error.message,
        },
        "workflow_v2 start refused",
      );
      await database.markProviderEventDropped(providerEventReceiptId, "trigger_filters_rejected");
      return { ignored: false };
    }

    const scopedStore = database.workflowStore({
      ...scope,
      runtime: recordRuntime(workflowIr.maxRuntimeMs),
    });
    const now = this.now();
    const accepted = await scopedStore.acceptRun({
      ...start,
      event,
      now,
    });

    if (accepted.action === "kept") {
      return { ignored: true };
    }
    if (accepted.action === "queued") {
      return { ignored: false };
    }
    if (accepted.action === "replaced") {
      await this.releaseSupersededRun(database, scopedStore, accepted.cancelledRun);
    }
    await database.wakeWorkflowRun(accepted.run.id, now);
    return { ignored: false };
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

    const dispatchErrors: DispatchErrors = new Map();
    const runner = this.createAgentRunner(database, dispatchErrors, run);
    const org = await this.loadOrgWorkflows(database, run.organizationId, [
      {
        workflow: workflowIr,
        projectId: run.projectId,
        configurationRevisionId: run.configurationRevisionId,
      },
    ]);
    const scopedStore = database.workflowStore({
      organizationId: run.organizationId,
      projectId: run.projectId,
      configurationRevisionId: run.configurationRevisionId,
      targetWorkflows: org.targets,
    });
    const scopedEngine = this.createScopedEngine(
      database,
      scopedStore,
      org.workflows,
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

  /** Fails a run atomically without the engine when its stored workflow can no longer be loaded. */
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
    const now = this.now();
    const moved = await store.transitionState({
      runId: run.id,
      expectedStatus: ["running", "waiting", "paused"],
      next: { kind: "end", end: { status: "failed", terminalReason: reason } },
      now,
    });
    if (moved === undefined) return;
    const runner = this.createAgentRunner(database, new Map(), run);
    for (const executionId of moved.cancelledExecutions) {
      await runner.cancel(executionId, reason);
    }
    for (const attempt of moved.run.attempts) {
      await this.revokeAuthLeases(run, attempt.activeLeases);
    }
    if (moved.ended !== undefined) {
      for (const caller of moved.ended.waitingCallers) {
        await database.nudgeWorkflowRun(caller.runId, now);
      }
      if (moved.ended.promotedRun !== undefined) {
        await database.nudgeWorkflowRun(moved.ended.promotedRun.id, now);
      }
    }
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

    const dispatchErrors: DispatchErrors = new Map();
    const runner = this.createAgentRunner(database, dispatchErrors, run);
    const org = await this.loadOrgWorkflows(database, run.organizationId, [
      {
        workflow: workflowIr,
        projectId: run.projectId,
        configurationRevisionId: run.configurationRevisionId,
      },
    ]);
    const orgWorkflows = org.workflows;
    const scopedStore = database.workflowStore({
      organizationId: run.organizationId,
      projectId: run.projectId,
      configurationRevisionId: run.configurationRevisionId,
      targetWorkflows: org.targets,
    });

    if (run.deadlineAt.getTime() <= this.now().getTime()) {
      const scopedEngine = this.createScopedEngine(
        database,
        scopedStore,
        orgWorkflows,
        runner,
        run.organizationId,
      );
      await scopedEngine.cancel(run.id, "whole_run_timeout");
      await this.settleDispatchErrors(database, dispatchErrors);
      await database.deleteWorkflowWakeup(run.id);
      return;
    }

    if (run.status === "waiting" && (await isAdvanceableWaitingRun(scopedStore, run.id))) {
      const scopedEngine = this.createScopedEngine(
        database,
        scopedStore,
        orgWorkflows,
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
        orgWorkflows,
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
      orgWorkflows,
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
    const scopedEngine = this.createScopedEngine(
      database,
      scopedStore,
      orgWorkflows,
      runner,
      run.organizationId,
    );
    await scopedEngine.advance(run.id);
    if (await this.settleDispatchErrors(database, dispatchErrors, run.id)) {
      return;
    }
    await database.deleteWorkflowWakeup(run.id);
  }

  private async processPendingSignalsForRun(
    database: Database,
    run: AcceptedTriggerRunRecord,
    orgWorkflows: readonly WorkflowIR[],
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
    // `deliverEvent` only resumes suspended waits (never starts triggers), so all enabled org
    // workflows stay registered for `kind: workflow` calls made after the wait settles.
    const scopedEngine = this.createScopedEngine(
      database,
      runOnlyStore,
      orgWorkflows,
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

      await scopedEngine.deliverEvent(batch.representative);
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
    orgWorkflows: readonly WorkflowIR[],
    scopedStore: HubWorkflowStoreContract,
    runner: HubAgentRunner,
    dispatchErrors: DispatchErrors,
    leasedBeforeClaim: boolean,
  ): Promise<boolean> {
    for (const step of steps) {
      if (step.status !== "running") continue;
      if (step.agentExecutionId === null) {
        const stepDef = workflowIr.states[step.stepId];
        // Atomic local steps (`workflow`, `gate`, `sleep`, `branch`) recover natively on `advance()`.
        if (
          stepDef?.kind === "workflow" ||
          stepDef?.kind === "gate" ||
          stepDef?.kind === "sleep" ||
          stepDef?.kind === "branch"
        ) {
          return false;
        }
        // Recover an unstarted step attempt left behind by a worker crash before execution creation.
        if (stepDef?.kind === "agent") {
          // Retrying it parked, the engine revokes the leases it still holds before minting again.
          await scopedStore.suspendStepAttempt(
            step.id,
            { kind: "pending", reason: "worker_restart_before_launch" },
            this.now(),
          );
          const engine = this.createScopedEngine(
            database,
            scopedStore,
            orgWorkflows,
            runner,
            run.organizationId,
          );
          await engine.advance(run.id);
          return true;
        }
        const incrementLoop = stepDef !== undefined;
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
        orgWorkflows,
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
    orgWorkflows: readonly WorkflowIR[],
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
        orgWorkflows,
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
        orgWorkflows,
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
    orgWorkflows: readonly WorkflowIR[],
    scopedStore: HubWorkflowStoreContract,
    runner: HubAgentRunner,
    dispatchErrors: DispatchErrors,
  ): Promise<void> {
    const res = await runner.start({
      runId: run.id,
      workflowId: workflowIr.id,
      stepId: step.stepId,
      attempt: attemptVisit(run.stateData, step.id, step.attempt),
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
      orgWorkflows,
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
    orgWorkflows: readonly WorkflowIR[],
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
      orgWorkflows,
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
      ...stepFailure(error),
    });
  }

  /** Returns how many runs it queued instead of advancing them here. */
  private async tickExpiredWaits(database: Database): Promise<number> {
    const now = this.now();
    const due = await database.workflows.findExpiredWaits(now);
    // A run held by a step limit, retry backoff, or workflow-call wait is driven from the wakeup
    // queue where one worker holds it exclusively.
    const queued = due.filter((entry) => isWakeupDrivenWait(entry.wait));
    for (const { runId } of queued) await database.nudgeWorkflowRun(runId, now);

    const grouped = await this.groupRunsByScope(
      database,
      due.filter((entry) => !isWakeupDrivenWait(entry.wait)).map((entry) => entry.runId),
    );
    for (const group of grouped.values()) {
      const dispatchErrors: DispatchErrors = new Map();
      const runner = this.createAgentRunner(database, dispatchErrors, group.scope);
      const org = await this.loadOrgWorkflows(
        database,
        group.scope.organizationId,
        Array.from(group.workflows.values()).map((workflow) => ({
          workflow,
          projectId: group.scope.projectId,
          configurationRevisionId: group.scope.configurationRevisionId,
        })),
      );
      const scopedStore = createTimedWaitStore(
        database.workflowStore({ ...group.scope, targetWorkflows: org.targets }),
      );
      const scopedEngine = this.createScopedEngine(
        database,
        scopedStore,
        org.workflows,
        runner,
        group.scope.organizationId,
      );
      await scopedEngine.tick();
      await this.settleDispatchErrors(database, dispatchErrors);
    }
    return queued.length;
  }

  /**
   * Loads all `workflow_v2` workflows in `organizationId` together with their exact runtime
   * project and immutable configuration revision IDs so `callWorkflow` always binds new runs to
   * the same revision that supplied their inputs, key, and entry state. Overlays `pinnedWorkflows`
   * so the active run always keeps its own pinned revision.
   */
  private async loadOrgWorkflows(
    database: Database,
    organizationId: string,
    pinnedWorkflows: readonly {
      readonly workflow: WorkflowIR;
      readonly projectId: string;
      readonly configurationRevisionId: string;
    }[],
  ): Promise<{
    readonly workflows: readonly WorkflowIR[];
    readonly targets: ReadonlyMap<string, PinnedWorkflowTarget>;
  }> {
    const byId = new Map<string, WorkflowIR>();
    const targets = new Map<string, PinnedWorkflowTarget>();
    const triggers = await database.listOrganizationTriggers(organizationId);
    for (const trigger of triggers) {
      if (trigger.format !== "workflow_v2") continue;
      const project = await database.findProjectForOrganization(
        organizationId,
        trigger.runtimeProjectId,
      );
      const runtimeRevisionId = project?.activeConfigurationRevisionId ?? null;
      if (runtimeRevisionId === null) continue;
      const revision = await database.findProjectConfigurationRevision(
        trigger.runtimeProjectId,
        runtimeRevisionId,
      );
      const ir = revision?.workflowIr;
      if (revision === undefined || ir === undefined || ir === null) continue;
      const synced: WorkflowIR = { ...ir, enabled: trigger.enabled };
      try {
        validateWorkflowIR(synced, { integrations: this.integrations });
        byId.set(synced.id, synced);
        targets.set(synced.id, {
          projectId: trigger.runtimeProjectId,
          configurationRevisionId: revision.id,
          ...(synced.maxRuntimeMs === undefined ? {} : { maxRuntimeMs: synced.maxRuntimeMs }),
        });
      } catch {
        // Ignore unrelated stale workflows in the org so they never break another run.
      }
    }
    for (const pinned of pinnedWorkflows) {
      byId.set(pinned.workflow.id, pinned.workflow);
      targets.set(pinned.workflow.id, {
        projectId: pinned.projectId,
        configurationRevisionId: pinned.configurationRevisionId,
        ...(pinned.workflow.maxRuntimeMs === undefined
          ? {}
          : { maxRuntimeMs: pinned.workflow.maxRuntimeMs }),
      });
    }
    return { workflows: Array.from(byId.values()), targets };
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
    // Only a running attempt executes; a parked or refused one leaves no number behind.
    const trackAttempt = <T extends StepAttemptRecord | undefined>(attempt: T): T => {
      currentStepAttempt = attempt?.status === "running" ? attempt.attempt : undefined;
      return attempt;
    };
    const attemptAwareStore = delegateWorkflowStore(store, {
      beginStepAttempt: async (input) => trackAttempt(await store.beginStepAttempt(input)),
      resumeStepAttempt: async (attemptId, options) =>
        trackAttempt(await store.resumeStepAttempt(attemptId, options)),
      suspendStepAttempt: async (attemptId, wait, now) => {
        currentStepAttempt = undefined;
        return store.suspendStepAttempt(attemptId, wait, now);
      },
      callWorkflow: async (input) => {
        currentStepAttempt = undefined;
        return store.callWorkflow(input);
      },
      settleStepAttempt: async (input) => {
        currentStepAttempt = undefined;
        return store.settleStepAttempt(input);
      },
      transitionState: async (input) => {
        currentStepAttempt = undefined;
        return store.transitionState(input);
      },
      openGate: async (input) => {
        currentStepAttempt = undefined;
        return store.openGate(input);
      },
      pauseRun: async (runId, now) => {
        currentStepAttempt = undefined;
        return store.pauseRun(runId, now);
      },
      cancelRun: async (input) => {
        currentStepAttempt = undefined;
        return store.cancelRun(input);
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
      scheduleRunWakeup: (runId, at) => {
        const now = this.now();
        return at.getTime() > now.getTime()
          ? database.rescheduleWorkflowRun(runId, at)
          : database.nudgeWorkflowRun(runId, at);
      },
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
 * Reads and validates a manual run's `input`: an object from a direct API caller, or the
 * invocation string `paseo hub run` sends (`name=value` flags followed by free text), then
 * merges any `trigger.inputs` mappings and validates declared inputs directly into structured
 * `InvocationRejection` records without parsing `WorkflowStartError` wording.
 */
function resolveManualInvocation(
  workflow: WorkflowIR,
  trigger: TriggerIR,
  event: NormalizedIntegrationEvent,
  input: unknown,
): ManualInvocation {
  const triggerInputs = trigger.inputs;
  let provided: Record<string, WorkflowJsonValue>;
  let prompt: string | undefined;

  if (isRecord(input)) {
    provided = toWorkflowJsonObject(input);
  } else {
    const rawPrompt = typeof input === "string" ? input : "";
    const parseDefs: Record<string, InvocationInputDefinitions[string]> = {};
    for (const [name, spec] of Object.entries(workflow.inputs ?? {})) {
      const mappedByTrigger = triggerInputs !== undefined && Object.hasOwn(triggerInputs, name);
      parseDefs[name] = mappedByTrigger ? { ...spec, required: false } : spec;
    }
    const parsed = parseInvocation(rawPrompt, parseDefs);
    if (parsed.status === "rejected") return parsed;
    provided = { ...parsed.inputs };
    prompt = parsed.prompt;
  }

  const effectiveEvent = prompt === undefined ? event : { ...event, prompt };
  const merged = mergeManualTriggerInputs(workflow, triggerInputs, effectiveEvent, provided);
  const rejection = validateDeclaredManualInputs(workflow, merged);
  if (rejection !== undefined) {
    return {
      status: "rejected",
      prompt: prompt ?? "",
      inputs: toPrimitiveInputs(merged),
      reason: rejection.code,
      rejection,
    };
  }

  return prompt === undefined
    ? { status: "accepted", inputs: merged }
    : { status: "accepted", inputs: merged, prompt };
}

function mergeManualTriggerInputs(
  workflow: WorkflowIR,
  triggerInputs: TriggerIR["inputs"],
  event: NormalizedIntegrationEvent,
  provided: Record<string, WorkflowJsonValue>,
): Record<string, WorkflowJsonValue> {
  if (triggerInputs === undefined) return { ...provided };
  const mapped: Record<string, WorkflowJsonValue> = {};
  const ctx: ExpressionContext = {
    event: event.payload,
    prompt: event.prompt ?? "",
    inputs: provided,
    run: { key: null },
    steps: {},
    gate: { choice: null, note: null, actor: null },
    values: workflow.values ?? {},
    executionId: null,
  };
  for (const [name, expr] of Object.entries(triggerInputs)) {
    if (Object.hasOwn(provided, name)) continue;
    try {
      const value = evaluateExpression(expr, ctx);
      if (value !== null) mapped[name] = value;
    } catch {
      // Leave expression evaluation failures for resolveWorkflowStart to surface cleanly.
    }
  }
  return { ...mapped, ...provided };
}

function validateDeclaredManualInputs(
  workflow: WorkflowIR,
  inputs: Record<string, WorkflowJsonValue>,
): InvocationRejection | undefined {
  for (const [name, spec] of Object.entries(workflow.inputs ?? {})) {
    const hasValue =
      Object.hasOwn(inputs, name) && inputs[name] !== null && inputs[name] !== undefined;
    const value = hasValue ? inputs[name] : spec.default;
    if (spec.required === true && (value === undefined || value === null)) {
      return { code: "missing_required", inputName: name };
    }
    if (value === undefined || value === null) continue;
    if (typeof value !== spec.type) {
      return { code: "invalid_type", inputName: name, expectedType: spec.type };
    }
    if (
      (typeof value === "string" || typeof value === "number" || typeof value === "boolean") &&
      spec.choices !== undefined &&
      !spec.choices.some((choice) => choice === value)
    ) {
      return {
        code: "invalid_choice",
        inputName: name,
        value,
        choices: spec.choices,
      };
    }
  }
  return undefined;
}

function toPrimitiveInputs(inputs: Readonly<Record<string, WorkflowJsonValue>>): InvocationInputs {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [name, value] of Object.entries(inputs)) {
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean" ||
      value === null
    ) {
      out[name] = value;
    }
  }
  return out;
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

function parseNormalizedGitHubEvent(
  event: DurableProviderEvent,
): NormalizedGitHubEvent | undefined {
  const parsed = NormalizedGitHubEventSchema.safeParse(event.payload);
  return parsed.success ? parsed.data : undefined;
}

function matchTriggerOrDropReason(input: {
  readonly workflowId: string;
  readonly trigger: TriggerIR;
  readonly event: NormalizedIntegrationEvent;
  readonly ghEvent: NormalizedGitHubEvent | undefined;
  readonly connectionId: string | null;
  readonly integrations: readonly HubWorkflowIntegration[];
}): ProviderEventDropReasonCode | undefined {
  const { workflowId, trigger, event, ghEvent, connectionId, integrations } = input;
  if (trigger.connection !== undefined && trigger.connection !== event.connection) {
    return "trigger_filters_rejected";
  }
  const filters = trigger.filters;
  const dotIdx = trigger.event.indexOf(".");
  if (dotIdx > 0) {
    const integrationId = trigger.event.slice(0, dotIdx);
    const integration = integrations.find((item) => item.id === integrationId);
    const triggerSpec = integration?.triggers?.[trigger.event];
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
          on: trigger.event,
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
    pauseRun: (id, now) => store.pauseRun(id, now),
    resumeRun: (id, now) => store.resumeRun(id, now),
    cancelRun: (input) => store.cancelRun(input),
    transitionState: (input) => store.transitionState(input),
    beginStepAttempt: (input) => store.beginStepAttempt(input),
    setAttemptLeases: (id, leases) => store.setAttemptLeases(id, leases),
    setAttemptExecutionId: (id, execId) => store.setAttemptExecutionId(id, execId),
    suspendStepAttempt: (id, wait, now) => store.suspendStepAttempt(id, wait, now),
    resumeStepAttempt: (id, options) => store.resumeStepAttempt(id, options),
    callWorkflow: (input) => store.callWorkflow(input),
    settleStepAttempt: (input) => store.settleStepAttempt(input),
    listSuspendedWaits: (kind, opts) => store.listSuspendedWaits(kind, opts),
    findExpiredWaits: (at) => store.findExpiredWaits(at),
    openGate: (input) => store.openGate(input),
    getGate: (gateId) => store.getGate(gateId),
    listOpenGates: (filter) => store.listOpenGates(filter),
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

/** Whether a `waiting` run advances via `engine.advance()` rather than waiting on a push signal. */
async function isAdvanceableWaitingRun(store: WorkflowStore, runId: string): Promise<boolean> {
  const run = await store.loadRun(runId);
  return (
    run?.attempts.some(
      (attempt) =>
        attempt.status === "waiting" &&
        (attempt.wait?.kind === "pending" || attempt.wait?.kind === "workflow"),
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

function isWakeupDrivenWait(wait: StepWaitSpec): boolean {
  return (
    wait.kind === "workflow" ||
    isStepLimitWait(wait) ||
    (wait.kind === "pending" && wait.reason === STEP_RETRY_BACKOFF_REASON)
  );
}

/** `scopedStore` for `tick()`, which leaves step-limit, retry-backoff, and workflow-call waits to the wakeup queue. */
function createTimedWaitStore(scopedStore: HubWorkflowStoreContract): WorkflowStore {
  return delegateWorkflowStore(scopedStore, {
    findExpiredWaits: async (at) => {
      const waits = await scopedStore.findExpiredWaits(at);
      return waits.filter((entry) => !isWakeupDrivenWait(entry.wait));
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
