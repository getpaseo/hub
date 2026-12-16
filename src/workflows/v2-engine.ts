import {
  createWorkflowEngine,
  type AgentStepRequest,
  type IngestResult,
  type JsonValue as WorkflowJsonValue,
  type NormalizedIntegrationEvent,
  type WorkflowEngine,
  type WorkflowIR,
  type WorkflowIntegration,
  type WorkflowRunSnapshot,
  type WorkflowStore,
} from "@getpaseo/workflows";
import type { Logger } from "pino";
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
import { logger as defaultLogger } from "../logger.js";
import type { ProviderEventDropReasonCode } from "../triggers/drop-reason.js";
import type { TriggerDispatchOutcome } from "../triggers/index.js";
import { evaluateWorkflowIRString, HubAgentRunner } from "./hub-agent-runner.js";
import { HubGateSink } from "./hub-gate-sink.js";
import type { HubWorkflowStoreContract, HubWorkflowStoreScope } from "./hub-store.js";
import { toHubJsonRecord, toWorkflowJsonObject } from "./json-bridge.js";
import { isRecord, isRecoverablePreHandoffExecution, readFailureReason } from "./step-context.js";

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
  readonly now?: () => Date;
  readonly logger?: Pick<Logger, "info" | "warn" | "error">;
}

/**
 * Isolated durable coordinator for `version: 2` workflows (`workflow_version = 2`).
 * Ingress only accepts runs and enqueues wakeups; the single worker loop owns all
 * step execution, completions, wait expirations, and deadline cancellations.
 */
export class WorkflowV2Engine {
  private readonly leaseMs: number;
  private readonly workerIntervalMs: number;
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
   * the v2 intake boundary. Ingress only accepts the run and inserts a wakeup; step execution
   * is serialized exclusively through the background worker loop.
   */
  async handleTriggerEvent(
    event: DurableProviderEvent,
    workflowIr: WorkflowIR,
  ): Promise<TriggerDispatchOutcome> {
    const database = this.options.database;
    if (database === null) {
      throw new DatabaseUnavailableError();
    }

    const normalized = await this.normalizeProviderEvent(database, event);
    const binding = workflowIr.enabled ? workflowIr.on[event.source] : undefined;

    if (event.source === "manual.run") {
      return this.acceptManualTriggerEvent(database, event, normalized, workflowIr, binding);
    }

    if (binding === undefined) {
      const signalResult = await this.ingestSignal(normalized, {
        organizationId: event.organizationId,
        projectId: event.projectId,
      });
      if (signalResult.resumedRuns.length === 0) {
        await database.markProviderEventDropped(
          event.providerEventReceiptId,
          "no_trigger_for_source",
        );
      }
      return { providerEventReceiptId: event.providerEventReceiptId };
    }

    const dropReason = matchBindingOrDropReason(binding, normalized, this.integrations);
    if (dropReason !== undefined) {
      await database.markProviderEventDropped(event.providerEventReceiptId, dropReason);
      return { providerEventReceiptId: event.providerEventReceiptId };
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
    return { providerEventReceiptId: event.providerEventReceiptId };
  }

  /**
   * Delivers an inbound integration event/signal to suspended `workflow_v2` waits
   * (used by PR 2 for GitHub `check_suite` / `workflow_run` / `pull_request` wakes).
   */
  async ingestSignal(
    event: NormalizedIntegrationEvent,
    scope: HubWorkflowStoreScope = {},
  ): Promise<IngestResult> {
    const database = this.options.database;
    if (database === null || this.integrations.length === 0) {
      return { matchedRuns: [], resumedRuns: [] };
    }

    const store = database.workflowStore(scope);
    const waits = await store.listSuspendedWaits("integration", { includePaused: true });
    if (waits.length === 0) {
      return { matchedRuns: [], resumedRuns: [] };
    }

    const grouped = await this.groupRunsByScope(
      database,
      waits.map((wait) => wait.runId),
    );
    const resumedRuns: WorkflowRunSnapshot[] = [];
    for (const group of grouped.values()) {
      const outcomes = createLocalDispatchOutcomes();
      const runner = this.createAgentRunner(database, outcomes);
      const scopedStore = database.workflowStore(group.scope);
      // Disable trigger-start matching on signal delivery so `ingest` only resumes waiting runs.
      const signalWorkflows: WorkflowIR[] = [];
      for (const wf of group.workflows.values()) {
        signalWorkflows.push({ ...wf, enabled: false });
      }
      const scopedEngine = this.createScopedEngine(scopedStore, signalWorkflows, runner);
      const result = await scopedEngine.ingest(event);
      await this.settleLocalOutcomes(database, outcomes);
      resumedRuns.push(...result.resumedRuns);
    }
    return { matchedRuns: [], resumedRuns };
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
      const existing = await database.findTriggerRunById(accepted.existingRun.id);
      await this.ingestSignal(
        event,
        existing === undefined ? {} : { organizationId: existing.organizationId },
      );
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

    await this.tickExpiredWaits(database);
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
    const scopedEngine = this.createScopedEngine(scopedStore, [workflowIr], runner);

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
      run.status !== "running"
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
      const scopedEngine = this.createScopedEngine(scopedStore, [workflowIr], runner);
      await scopedEngine.cancel(run.id, "whole_run_timeout");
      await this.settleLocalOutcomes(database, outcomes);
      await database.deleteWorkflowWakeup(run.id);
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
    await this.advanceAcceptedRun(run.id, workflowIr, scopedStore, runner);
    const advanceState = await this.settleWakeupOutcomes(database, run.id, wakeup, outcomes);
    if (advanceState !== "ok") {
      return;
    }
    await database.deleteWorkflowWakeup(run.id);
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
    const scopedEngine = this.createScopedEngine(scopedStore, [workflowIr], runner);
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

    // Only release ExecutionAuthority directly when no DaemonDispatchLifecycle owns session-aware release.
    if (this.options.onCancelExecution === undefined) {
      await runner.releaseExecutionAuthority(execution.id);
    }

    const scopedEngine = this.createScopedEngine(scopedStore, [workflowIr], runner);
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
    runId: string,
    workflowIr: WorkflowIR,
    scopedStore: HubWorkflowStoreContract,
    runner: HubAgentRunner,
  ): Promise<void> {
    const existing = await scopedStore.loadRun(runId);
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
    const scopedEngine = this.createScopedEngine(startStore, [workflowIr], runner);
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
        scopedStore,
        Array.from(group.workflows.values()),
        runner,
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
    store: WorkflowStore,
    workflows: readonly WorkflowIR[],
    runner: HubAgentRunner,
  ): WorkflowEngine {
    return createWorkflowEngine({
      store,
      runner,
      gates: this.gateSink,
      integrations: this.integrations,
      clock: { now: () => this.now() },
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
  ): Promise<NormalizedIntegrationEvent> {
    const rawPayload = toWorkflowJsonObject(event.payload);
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
      type: event.source,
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

function matchBindingOrDropReason(
  binding: WorkflowIR["on"][string],
  event: NormalizedIntegrationEvent,
  integrations: readonly WorkflowIntegration[],
): ProviderEventDropReasonCode | undefined {
  if (binding.connection !== undefined && binding.connection !== event.connection) {
    return "trigger_filters_rejected";
  }
  const filters = binding.filters;
  const dotIdx = event.type.indexOf(".");
  if (dotIdx > 0) {
    const integrationId = event.type.slice(0, dotIdx);
    const integration = integrations.find((item) => item.id === integrationId);
    const triggerSpec = integration?.triggers?.[event.type];
    if (triggerSpec?.matchFilters !== undefined) {
      return triggerSpec.matchFilters(event, filters ?? {})
        ? undefined
        : "trigger_filters_rejected";
    }
  }

  // Match v1's closed-by-default actor gate for GitHub triggers: unless `from_users` or
  // `author_associations` is explicitly configured, admit nobody.
  if (event.type.startsWith("github.") && !admitsGitHubActor(event, filters)) {
    return "trigger_filters_rejected";
  }

  if (filters === undefined || Object.keys(filters).length === 0) {
    return undefined;
  }

  for (const [key, expected] of Object.entries(filters)) {
    if (!matchFilterEntry(event, key, expected)) {
      return "trigger_filters_rejected";
    }
  }
  return undefined;
}

function admitsGitHubActor(
  event: NormalizedIntegrationEvent,
  filters: Readonly<Record<string, unknown>> | undefined,
): boolean {
  const fromUsers = filters?.["from_users"];
  const associations = filters?.["author_associations"];
  if (fromUsers === undefined && associations === undefined) {
    return false;
  }
  if (fromUsers !== undefined && !matchFromUsers(event, fromUsers)) {
    return false;
  }
  if (associations !== undefined && !matchAuthorAssociations(event.payload, associations)) {
    return false;
  }
  return true;
}

function matchFromUsers(event: NormalizedIntegrationEvent, expected: unknown): boolean {
  if (!Array.isArray(expected)) return false;
  if (expected.includes("*")) return true;
  const login = event.actor?.login;
  const id = event.actor?.id;
  return expected.some((item) => item === login || item === id);
}

function readActorAssociation(payload: Readonly<Record<string, unknown>>): string | undefined {
  for (const candidate of [
    payload["author_association"],
    isRecord(payload["comment"]) ? payload["comment"]["author_association"] : undefined,
    isRecord(payload["review"]) ? payload["review"]["author_association"] : undefined,
    isRecord(payload["issue"]) ? payload["issue"]["author_association"] : undefined,
    isRecord(payload["pull_request"]) ? payload["pull_request"]["author_association"] : undefined,
  ]) {
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  return undefined;
}

function matchAuthorAssociations(
  payload: Readonly<Record<string, unknown>>,
  expected: unknown,
): boolean {
  if (!Array.isArray(expected)) return false;
  const association = readActorAssociation(payload);
  return association !== undefined && expected.includes(association);
}

function sameLabel(expected: string, actual: string | undefined): boolean {
  return (
    actual !== undefined &&
    expected.localeCompare(actual, undefined, { sensitivity: "accent" }) === 0
  );
}

function readPayloadRepo(payload: Readonly<Record<string, unknown>>): string | undefined {
  if (typeof payload["repo"] === "string") return payload["repo"];
  const repository = payload["repository"];
  if (isRecord(repository) && typeof repository["full_name"] === "string") {
    return repository["full_name"];
  }
  return undefined;
}

function readPayloadLabelName(payload: Readonly<Record<string, unknown>>): string | undefined {
  const rawLabel = payload["label"];
  if (typeof rawLabel === "string") return rawLabel;
  if (isRecord(rawLabel) && typeof rawLabel["name"] === "string") return rawLabel["name"];
  return undefined;
}

function matchGenericPayloadValue(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(expected)) {
    if (Array.isArray(actual)) return expected.some((item) => actual.includes(item));
    return expected.includes(actual);
  }
  if (Array.isArray(actual)) return actual.includes(expected);
  return JSON.stringify(actual) === JSON.stringify(expected);
}

function matchFilterEntry(
  event: NormalizedIntegrationEvent,
  key: string,
  expected: unknown,
): boolean {
  const payload = event.payload;
  if (key === "repo" && typeof expected === "string") {
    return readPayloadRepo(payload) === expected;
  }
  if (key === "label" && typeof expected === "string") {
    return sameLabel(expected, readPayloadLabelName(payload));
  }
  if (key === "labels" && Array.isArray(expected)) {
    const actualLabels = extractIssueOrPrLabels(payload);
    return expected.every(
      (item) => typeof item === "string" && actualLabels.some((actual) => sameLabel(item, actual)),
    );
  }
  if (key === "exclude_labels" && Array.isArray(expected)) {
    const actualLabels = extractIssueOrPrLabels(payload);
    return !expected.some(
      (item) => typeof item === "string" && actualLabels.some((actual) => sameLabel(item, actual)),
    );
  }
  if (key === "from_users") {
    return matchFromUsers(event, expected);
  }
  if (key === "author_associations") {
    return matchAuthorAssociations(payload, expected);
  }
  if (key === "contains" && typeof expected === "string") {
    return extractEventText(event).includes(expected);
  }
  if (key === "exclude_contains" && typeof expected === "string") {
    return !extractEventText(event).includes(expected);
  }
  if (key === "pattern" && typeof expected === "string") {
    return extractEventText(event).startsWith(expected);
  }
  return matchGenericPayloadValue(payload[key], expected);
}

function extractIssueOrPrLabels(payload: Readonly<Record<string, unknown>>): string[] {
  const names: string[] = [];
  const topLabel = payload["label"];
  if (typeof topLabel === "string") names.push(topLabel);
  else if (isRecord(topLabel) && typeof topLabel["name"] === "string") names.push(topLabel["name"]);

  for (const containerKey of ["issue", "pull_request"] as const) {
    const container = payload[containerKey];
    if (!isRecord(container) || !Array.isArray(container["labels"])) continue;
    for (const label of container["labels"]) {
      if (typeof label === "string") names.push(label);
      else if (isRecord(label) && typeof label["name"] === "string") names.push(label["name"]);
    }
  }
  return names;
}

function extractEventText(event: NormalizedIntegrationEvent): string {
  if (typeof event.prompt === "string" && event.prompt.length > 0) return event.prompt;
  const payload = event.payload;
  for (const candidate of [
    payload["body"],
    payload["text"],
    isRecord(payload["comment"]) ? payload["comment"]["body"] : undefined,
    isRecord(payload["issue"]) ? payload["issue"]["body"] : undefined,
    isRecord(payload["pull_request"]) ? payload["pull_request"]["body"] : undefined,
  ]) {
    if (typeof candidate === "string") return candidate;
  }
  return "";
}
