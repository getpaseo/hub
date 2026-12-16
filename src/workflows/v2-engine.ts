import {
  createWorkflowEngine,
  type AgentStepRequest,
  type IngestResult,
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
import { HubAgentRunner } from "./hub-agent-runner.js";
import { HubGateSink } from "./hub-gate-sink.js";
import type { HubWorkflowStoreContract, HubWorkflowStoreScope } from "./hub-store.js";
import { toHubJsonRecord, toWorkflowJsonObject } from "./json-bridge.js";
import { isRecord, isRecoverablePreHandoffExecution, readFailureReason } from "./step-context.js";

const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_WORKER_INTERVAL_MS = 250;
const OFFLINE_DAEMON_RETRY_MS = 30_000;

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
 * Drives `@getpaseo/workflows` strictly over `workflow_version = 2` runs, wakeups, and
 * suspended waits while leaving v1 `DurableWorkflowEngine` untouched.
 */
export class WorkflowV2Engine {
  private readonly leaseMs: number;
  private readonly workerIntervalMs: number;
  private readonly now: () => Date;
  private readonly logger: Pick<Logger, "info" | "warn" | "error">;
  private readonly integrations: readonly WorkflowIntegration[];
  private readonly gateSink: HubGateSink;
  private readonly agentRunner: HubAgentRunner | undefined;
  private readonly deferredDispatches = new Map<
    string,
    { request: AgentStepRequest; daemonId: string }
  >();
  private readonly dispatchErrors = new Map<string, unknown>();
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
    this.agentRunner =
      options.database === null
        ? undefined
        : new HubAgentRunner({
            database: options.database,
            entitlements: options.entitlements,
            ...(options.executionAuthority === undefined
              ? {}
              : { executionAuthority: options.executionAuthority }),
            ...(options.dispatchLaunchMachineIntent === undefined
              ? {}
              : { dispatchLaunchMachineIntent: options.dispatchLaunchMachineIntent }),
            ...(options.dispatchableDaemonIds === undefined
              ? {}
              : { dispatchableDaemonIds: options.dispatchableDaemonIds }),
            ...(options.validateLaunchMachineIntent === undefined
              ? {}
              : { validateLaunchMachineIntent: options.validateLaunchMachineIntent }),
            ...(options.onCancelExecution === undefined
              ? {}
              : { onCancelExecution: options.onCancelExecution }),
            ...(options.onReleaseAuthority === undefined
              ? {}
              : { onReleaseAuthority: options.onReleaseAuthority }),
            onDispatchDeferred: (request, daemonId) => {
              this.deferredDispatches.set(request.runId, { request, daemonId });
            },
            onDispatchError: (request, error) => {
              this.dispatchErrors.set(request.runId, error);
            },
            ...(options.onWorkflowRunStarted === undefined
              ? {}
              : {
                  onRunStarted: async (run) => {
                    await options.onWorkflowRunStarted?.(run);
                  },
                }),
            now: this.now,
            logger: this.logger,
          });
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
   * `@getpaseo/workflows`. Never delegates to v1 and never drops receipts handled by v2.
   */
  async handleTriggerEvent(
    event: DurableProviderEvent,
    workflowIr: WorkflowIR,
  ): Promise<TriggerDispatchOutcome> {
    const database = this.options.database;
    if (database === null || this.agentRunner === undefined) {
      throw new DatabaseUnavailableError();
    }

    const normalized = await this.normalizeProviderEvent(event);
    const binding = workflowIr.enabled ? workflowIr.on[event.source] : undefined;

    if (event.source === "manual.run") {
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
      const scopedEngine = this.createScopedEngine(scopedStore, [workflowIr]);
      const run = await scopedEngine.start({
        workflowId: workflowIr.id,
        inputs: rawInputs,
        event: normalized,
      });
      await this.settleAfterEngineAdvance(run.id, scopedStore, workflowIr);
      return { providerEventReceiptId: event.providerEventReceiptId };
    }

    if (binding === undefined) {
      // Allow waiting v2 integration steps (e.g. PR 2 webhook signals) to consume the event.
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

    const scopedStore = database.workflowStore({
      organizationId: event.organizationId,
      projectId: event.projectId,
      configurationRevisionId: event.configurationRevisionId,
      defaultReceiptId: event.providerEventReceiptId,
      triggerContext: {
        provider: event.source.split(".", 1)[0] ?? "manual",
        deliveryId: event.deliveryId,
        connectionId: event.connectionId,
        resourceId: event.resourceId,
        event: event.payload,
      },
      outputContext: {
        provider: event.source.split(".", 1)[0] ?? "manual",
        connectionId: event.connectionId,
        resourceId: event.resourceId,
      },
    });
    const scopedEngine = this.createScopedEngine(scopedStore, [workflowIr]);
    const run = await scopedEngine.start({
      workflowId: workflowIr.id,
      event: normalized,
    });
    await this.settleAfterEngineAdvance(run.id, scopedStore, workflowIr);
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
    if (database === null || this.agentRunner === undefined || this.integrations.length === 0) {
      return { matchedRuns: [], resumedRuns: [] };
    }

    const store = database.workflowStore(scope);
    const waits = await store.listSuspendedWaits("integration", { includePaused: true });
    if (waits.length === 0) {
      return { matchedRuns: [], resumedRuns: [] };
    }

    const grouped = await this.groupRunsByScope(waits.map((wait) => wait.runId));
    const resumedRuns: WorkflowRunSnapshot[] = [];
    for (const group of grouped.values()) {
      const scopedStore = database.workflowStore(group.scope);
      // Disable trigger-start matching on signal delivery so `ingest` only resumes waiting runs.
      const signalWorkflows: WorkflowIR[] = [];
      for (const wf of group.workflows.values()) {
        signalWorkflows.push({ ...wf, enabled: false });
      }
      const scopedEngine = this.createScopedEngine(scopedStore, signalWorkflows);
      const result = await scopedEngine.ingest(event);
      for (const resumed of result.resumedRuns) {
        const wf = group.workflows.get(resumed.workflowId);
        if (wf !== undefined) {
          await this.settleAfterEngineAdvance(resumed.id, scopedStore, wf);
        }
        resumedRuns.push(resumed);
      }
    }
    return { matchedRuns: [], resumedRuns };
  }

  async processAvailable(): Promise<void> {
    if (this.options.database === null || this.agentRunner === undefined || this.stopped) return;
    if (this.inFlight !== undefined) {
      await this.inFlight;
      return;
    }
    const work = this.runCycle().finally(() => {
      this.inFlight = undefined;
    });
    this.inFlight = work;
    await work;
  }

  private async runCycle(): Promise<void> {
    const database = this.options.database;
    if (database === null || this.agentRunner === undefined) return;

    await database.recoverV2WorkflowWakeups(this.now());

    while (!this.stopped) {
      const wakeup = await database.claimV2WorkflowWakeup(
        this.now(),
        this.leaseMs,
        this.options.dispatchableDaemonIds?.() ?? [],
      );
      if (wakeup === undefined) break;
      try {
        await this.processWakeup(wakeup);
      } catch (error) {
        this.report(error, "workflow_v2.wakeup.process", { triggerRunId: wakeup.triggerRunId });
      }
    }

    await this.tickExpiredWaits();
  }

  private async processWakeup(wakeup: WorkflowWakeupRecord): Promise<void> {
    const database = this.options.database;
    if (database === null || this.agentRunner === undefined) return;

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

    const steps = await database.listWorkflowStepRunsForTriggerRun(run.id);
    this.deferredDispatches.delete(run.id);
    this.dispatchErrors.delete(run.id);

    const reconciled = await this.reconcileSteps(
      run,
      steps,
      workflowIr,
      scopedStore,
      wakeup.leasedBeforeClaim,
    );
    const hookState = await this.settleWakeupHooks(run.id, wakeup, workflowIr, scopedStore);
    if (hookState !== "ok") {
      return;
    }

    if (reconciled) {
      await database.deleteWorkflowWakeup(run.id);
      return;
    }

    // No active or newly-finished step to reconcile: advance the running state directly.
    const advanceStore = wrapRunAsPausedForAdvance(scopedStore, run.id);
    const advanceEngine = this.createScopedEngine(advanceStore, [workflowIr]);
    await advanceEngine.resume(run.id);

    const advanceHookState = await this.settleWakeupHooks(run.id, wakeup, workflowIr, scopedStore);
    if (advanceHookState !== "ok") {
      return;
    }
    await database.deleteWorkflowWakeup(run.id);
  }

  private async reconcileSteps(
    run: AcceptedTriggerRunRecord,
    steps: readonly WorkflowStepRunRecord[],
    workflowIr: WorkflowIR,
    scopedStore: HubWorkflowStoreContract,
    leasedBeforeClaim: boolean,
  ): Promise<boolean> {
    for (const step of steps) {
      if (step.status !== "running" || step.agentExecutionId === null) continue;
      const handled = await this.reconcileRunningStep(
        run,
        step,
        step.agentExecutionId,
        workflowIr,
        scopedStore,
        leasedBeforeClaim,
      );
      if (handled) return true;
    }
    return this.reconcileFinishedLatestStep(run, steps, workflowIr, scopedStore);
  }

  private async reconcileRunningStep(
    run: AcceptedTriggerRunRecord,
    step: WorkflowStepRunRecord,
    agentExecutionId: string,
    workflowIr: WorkflowIR,
    scopedStore: HubWorkflowStoreContract,
    leasedBeforeClaim: boolean,
  ): Promise<boolean> {
    const execution = await this.options.database!.findAgentExecutionById(agentExecutionId);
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
        false,
      );
      return true;
    }
    if (leasedBeforeClaim && isRecoverablePreHandoffExecution(execution)) {
      await this.replayPreHandoffStep(run, step, executionIdForEngine, workflowIr, scopedStore);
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
  ): Promise<void> {
    const res = await this.agentRunner!.start({
      runId: run.id,
      workflowId: workflowIr.id,
      stepId: step.stepId,
      attempt: step.attempt,
      executionId: executionIdForEngine,
      prompt: "",
      env: {},
    });
    if (this.dispatchErrors.has(run.id) || this.deferredDispatches.has(run.id)) {
      return;
    }
    const scopedEngine = this.createScopedEngine(scopedStore, [workflowIr]);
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

  private async reconcileFinishedLatestStep(
    run: AcceptedTriggerRunRecord,
    steps: readonly WorkflowStepRunRecord[],
    workflowIr: WorkflowIR,
    scopedStore: HubWorkflowStoreContract,
  ): Promise<boolean> {
    const latestAttempt = steps[steps.length - 1];
    if (
      latestAttempt === undefined ||
      (latestAttempt.status !== "succeeded" &&
        latestAttempt.status !== "failed" &&
        latestAttempt.status !== "timed_out")
    ) {
      return false;
    }
    if (readLastCompletedAttemptId(run.stateData) === latestAttempt.id) {
      return false;
    }

    const execution =
      latestAttempt.agentExecutionId === null
        ? undefined
        : await this.options.database!.findAgentExecutionById(latestAttempt.agentExecutionId);
    const executionIdForEngine = latestAttempt.executionId ?? execution?.id ?? latestAttempt.id;
    await this.completeStepThroughEngine(
      run,
      latestAttempt,
      execution,
      executionIdForEngine,
      workflowIr,
      scopedStore,
      true,
    );
    return true;
  }

  private async completeStepThroughEngine(
    run: AcceptedTriggerRunRecord,
    step: WorkflowStepRunRecord,
    execution: AgentExecutionRecord | undefined,
    executionIdForEngine: string,
    workflowIr: WorkflowIR,
    scopedStore: HubWorkflowStoreContract,
    alreadyFinishedInDb: boolean,
  ): Promise<void> {
    if (step.executionId !== executionIdForEngine) {
      await scopedStore.setAttemptExecutionId(step.id, executionIdForEngine);
    }

    // Always release ExecutionAuthority leases on step completion or failure.
    const authorityExecutionId = execution?.id ?? step.agentExecutionId ?? executionIdForEngine;
    await this.agentRunner!.releaseExecutionAuthority(authorityExecutionId);

    const storeForEngine = alreadyFinishedInDb
      ? wrapAttemptAsRunningForComplete(scopedStore, step.id)
      : scopedStore;
    const scopedEngine = this.createScopedEngine(storeForEngine, [workflowIr]);

    const succeeded = alreadyFinishedInDb
      ? step.status === "succeeded"
      : execution?.status === "succeeded";

    if (succeeded) {
      const outcome =
        step.outcome ??
        (execution !== undefined
          ? readExecutionOutcome(execution.result)
          : readExecutionOutcome({ output: step.output }));
      let output: Record<string, JsonValue> | undefined;
      if (isRecord(step.output)) {
        output = toHubJsonRecord(step.output);
      } else if (execution !== undefined) {
        output = readExecutionOutput(execution.result);
      }
      await scopedEngine.completeAgentStep({
        runId: run.id,
        executionId: executionIdForEngine,
        outcome,
        ...(output === undefined ? {} : { output: toWorkflowJsonObject(output) }),
      });
      return;
    }

    const error =
      step.failureReason ??
      (execution !== undefined ? readFailureReason(execution.result) : undefined) ??
      (step.status === "timed_out" ? "step_timed_out" : "agent_execution_failed");
    await scopedEngine.completeAgentStep({
      runId: run.id,
      executionId: executionIdForEngine,
      error,
    });
  }

  private async tickExpiredWaits(): Promise<void> {
    const database = this.options.database;
    if (database === null || this.agentRunner === undefined) return;
    const due = await database.workflows.findExpiredWaits(this.now());
    if (due.length === 0) return;

    const grouped = await this.groupRunsByScope(due.map((entry) => entry.runId));
    for (const group of grouped.values()) {
      const scopedStore = database.workflowStore(group.scope);
      const scopedEngine = this.createScopedEngine(
        scopedStore,
        Array.from(group.workflows.values()),
      );
      const result = await scopedEngine.tick();
      for (const woken of result.wokenRuns) {
        const workflowIr = group.workflows.get(woken.workflowId);
        if (workflowIr !== undefined) {
          await this.settleAfterEngineAdvance(woken.id, scopedStore, workflowIr);
        }
      }
    }
  }

  private async settleWakeupHooks(
    runId: string,
    wakeup: WorkflowWakeupRecord,
    workflowIr: WorkflowIR,
    scopedStore: HubWorkflowStoreContract,
  ): Promise<"ok" | "deferred" | "errored"> {
    const database = this.options.database!;
    // Also settle any secondary run (e.g. a queued run dequeued by `finalizeRunTerminal`).
    await this.settleSecondaryRunHooks(runId, scopedStore, workflowIr);

    const dispatchError = this.dispatchErrors.get(runId);
    if (dispatchError !== undefined) {
      this.dispatchErrors.delete(runId);
      this.report(dispatchError, "workflow_v2.wakeup.dispatch", { triggerRunId: runId });
      await database.wakeWorkflowRun(runId, this.now());
      return "errored";
    }
    const deferred = this.deferredDispatches.get(runId);
    if (deferred !== undefined) {
      this.deferredDispatches.delete(runId);
      await this.revertUnstartedStepForDeferral(
        runId,
        deferred.request.stepId,
        scopedStore,
        workflowIr,
      );
      const now = this.now();
      await database.deferWorkflowWakeupForDaemon(runId, wakeup.leaseExpiresAt!, {
        daemonId: deferred.daemonId,
        releasedAt: now,
        retryAt: new Date(now.getTime() + OFFLINE_DAEMON_RETRY_MS),
      });
      return "deferred";
    }
    return "ok";
  }

  private async settleAfterEngineAdvance(
    runId: string,
    scopedStore: HubWorkflowStoreContract,
    workflowIr: WorkflowIR,
  ): Promise<void> {
    const database = this.options.database!;
    await this.settleSecondaryRunHooks(runId, scopedStore, workflowIr);

    const dispatchError = this.dispatchErrors.get(runId);
    if (dispatchError !== undefined) {
      this.dispatchErrors.delete(runId);
      this.report(dispatchError, "workflow_v2.advance.dispatch", { triggerRunId: runId });
      await database.wakeWorkflowRun(runId, this.now());
      return;
    }
    const deferred = this.deferredDispatches.get(runId);
    if (deferred !== undefined) {
      this.deferredDispatches.delete(runId);
      await this.revertUnstartedStepForDeferral(
        runId,
        deferred.request.stepId,
        scopedStore,
        workflowIr,
      );
      const now = this.now();
      await database.wakeWorkflowRun(runId, new Date(now.getTime() + OFFLINE_DAEMON_RETRY_MS));
    }
  }

  private async settleSecondaryRunHooks(
    primaryRunId: string,
    scopedStore: HubWorkflowStoreContract,
    workflowIr: WorkflowIR,
  ): Promise<void> {
    const database = this.options.database!;
    for (const [otherRunId, error] of Array.from(this.dispatchErrors.entries())) {
      if (otherRunId === primaryRunId) continue;
      this.dispatchErrors.delete(otherRunId);
      this.report(error, "workflow_v2.dequeued.dispatch", { triggerRunId: otherRunId });
      await database.wakeWorkflowRun(otherRunId, this.now());
    }
    for (const [otherRunId, deferred] of Array.from(this.deferredDispatches.entries())) {
      if (otherRunId === primaryRunId) continue;
      this.deferredDispatches.delete(otherRunId);
      await this.revertUnstartedStepForDeferral(
        otherRunId,
        deferred.request.stepId,
        scopedStore,
        workflowIr,
      );
      const now = this.now();
      await database.wakeWorkflowRun(otherRunId, new Date(now.getTime() + OFFLINE_DAEMON_RETRY_MS));
    }
  }

  private async revertUnstartedStepForDeferral(
    runId: string,
    stepId: string,
    scopedStore: HubWorkflowStoreContract,
    workflowIr: WorkflowIR,
  ): Promise<void> {
    const database = this.options.database!;
    const currentSteps = await database.listWorkflowStepRunsForTriggerRun(runId);
    const unstarted = currentSteps.find(
      (candidate) =>
        candidate.stepId === stepId &&
        candidate.status === "running" &&
        candidate.agentExecutionId === null,
    );
    if (unstarted !== undefined) {
      const incrementLoop = workflowIr.states[stepId] !== undefined;
      await scopedStore.revertUnstartedAttempt(
        runId,
        unstarted.id,
        incrementLoop ? stepId : undefined,
      );
    }
  }

  private async groupRunsByScope(runIds: readonly string[]): Promise<
    Map<
      string,
      {
        scope: { organizationId: string; projectId: string; configurationRevisionId: string };
        workflows: Map<string, WorkflowIR>;
      }
    >
  > {
    const database = this.options.database!;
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

  private createScopedEngine(
    store: WorkflowStore,
    workflows: readonly WorkflowIR[],
  ): WorkflowEngine {
    return createWorkflowEngine({
      store,
      runner: this.agentRunner!,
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
    event: DurableProviderEvent,
  ): Promise<NormalizedIntegrationEvent> {
    const rawPayload = toWorkflowJsonObject(event.payload);
    let connectionSlug: string | undefined;
    if (event.connectionId !== null && this.options.database !== null) {
      const usage = await this.options.database.organizationConnectionUsage(event.organizationId);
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

function readLastCompletedAttemptId(
  stateData: Readonly<Record<string, unknown>>,
): string | undefined {
  return typeof stateData["lastCompletedAttemptId"] === "string"
    ? stateData["lastCompletedAttemptId"]
    : undefined;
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
  if (
    binding.connection !== undefined &&
    event.connection !== undefined &&
    binding.connection !== event.connection
  ) {
    return "trigger_filters_rejected";
  }
  const filters = binding.filters;
  if (filters === undefined || Object.keys(filters).length === 0) {
    return undefined;
  }

  const dotIdx = event.type.indexOf(".");
  if (dotIdx > 0) {
    const integrationId = event.type.slice(0, dotIdx);
    const integration = integrations.find((item) => item.id === integrationId);
    const triggerSpec = integration?.triggers?.[event.type];
    if (triggerSpec?.matchFilters !== undefined) {
      return triggerSpec.matchFilters(event, filters) ? undefined : "trigger_filters_rejected";
    }
  }

  for (const [key, expected] of Object.entries(filters)) {
    if (!matchFilterEntry(event, key, expected)) {
      return "trigger_filters_rejected";
    }
  }
  return undefined;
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
    return readPayloadLabelName(payload) === expected;
  }
  if (key === "labels" && Array.isArray(expected)) {
    const actualLabels = extractIssueOrPrLabels(payload);
    return expected.some((item) => typeof item === "string" && actualLabels.includes(item));
  }
  if (key === "exclude_labels" && Array.isArray(expected)) {
    const actualLabels = extractIssueOrPrLabels(payload);
    return !expected.some((item) => typeof item === "string" && actualLabels.includes(item));
  }
  if (key === "from_users" && Array.isArray(expected)) {
    if (expected.includes("*")) return true;
    const login = event.actor?.login;
    const id = event.actor?.id;
    return expected.some((item) => item === login || item === id);
  }
  if (key === "contains" && typeof expected === "string") {
    return extractEventText(event).includes(expected);
  }
  if (key === "exclude_contains" && typeof expected === "string") {
    return !extractEventText(event).includes(expected);
  }
  if (key === "pattern" && typeof expected === "string") {
    return new RegExp(expected, "u").test(extractEventText(event));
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

/**
 * Presents a single step attempt as `"running"` on the first `loadRun` call so
 * `@getpaseo/workflows`'s `completeAgentStep` can reconcile an execution whose DB step row
 * was already marked terminal by `finishWorkflowStepAndRun`.
 */
function wrapAttemptAsRunningForComplete(
  base: HubWorkflowStoreContract,
  attemptId: string,
): WorkflowStore {
  let presented = false;
  return {
    acceptRun: (input) => base.acceptRun(input),
    async loadRun(runId) {
      const snap = await base.loadRun(runId);
      if (snap === undefined || presented) return snap;
      presented = true;
      const attempts = [];
      for (const attempt of snap.attempts) {
        attempts.push(
          attempt.id === attemptId ? { ...attempt, status: "running" as const } : attempt,
        );
      }
      return {
        ...snap,
        attempts,
      };
    },
    listRuns: (filter) => base.listRuns(filter),
    dequeueNextRun: (workflowId, subjectKey, now) =>
      base.dequeueNextRun(workflowId, subjectKey, now),
    beginStepAttempt: (input) => base.beginStepAttempt(input),
    setAttemptLeases: (id, leases) => base.setAttemptLeases(id, leases),
    setAttemptExecutionId: (id, executionId) => base.setAttemptExecutionId(id, executionId),
    suspendStepAttempt: (id, wait) => base.suspendStepAttempt(id, wait),
    completeStepAttempt: (input) => base.completeStepAttempt(input),
    transitionRun: (input) => base.transitionRun(input),
    listSuspendedWaits: (kind, opts) => base.listSuspendedWaits(kind, opts),
    findExpiredWaits: (now) => base.findExpiredWaits(now),
    publishWorkflowOutput: (input) => base.publishWorkflowOutput(input),
    findWorkflowOutput: (workflowId, outputKey) => base.findWorkflowOutput(workflowId, outputKey),
    openGate: (input) => base.openGate(input),
    getGate: (gateId) => base.getGate(gateId),
    listOpenGates: (filter) => base.listOpenGates(filter),
    resolveGate: (gateId, resolution) => base.resolveGate(gateId, resolution),
    expireGate: (gateId) => base.expireGate(gateId),
    cancelRunGates: (runId) => base.cancelRunGates(runId),
  };
}

/**
 * Presents a `"running"` run as `"paused"` (with `pausedFromStatus: "running"`) on the first
 * `loadRun` call so `WorkflowEngine.resume(runId)` drives `advanceRun(runId)` cleanly.
 */
function wrapRunAsPausedForAdvance(
  base: HubWorkflowStoreContract,
  targetRunId: string,
): WorkflowStore {
  let presented = false;
  return {
    acceptRun: (input) => base.acceptRun(input),
    async loadRun(runId) {
      const snap = await base.loadRun(runId);
      if (snap === undefined || presented || runId !== targetRunId || snap.status !== "running") {
        return snap;
      }
      presented = true;
      return {
        ...snap,
        status: "paused",
        pausedFromStatus: "running",
      };
    },
    listRuns: (filter) => base.listRuns(filter),
    dequeueNextRun: (workflowId, subjectKey, now) =>
      base.dequeueNextRun(workflowId, subjectKey, now),
    beginStepAttempt: (input) => base.beginStepAttempt(input),
    setAttemptLeases: (id, leases) => base.setAttemptLeases(id, leases),
    setAttemptExecutionId: (id, executionId) => base.setAttemptExecutionId(id, executionId),
    suspendStepAttempt: (id, wait) => base.suspendStepAttempt(id, wait),
    completeStepAttempt: (input) => base.completeStepAttempt(input),
    transitionRun: (input) => base.transitionRun(input),
    listSuspendedWaits: (kind, opts) => base.listSuspendedWaits(kind, opts),
    findExpiredWaits: (now) => base.findExpiredWaits(now),
    publishWorkflowOutput: (input) => base.publishWorkflowOutput(input),
    findWorkflowOutput: (workflowId, outputKey) => base.findWorkflowOutput(workflowId, outputKey),
    openGate: (input) => base.openGate(input),
    getGate: (gateId) => base.getGate(gateId),
    listOpenGates: (filter) => base.listOpenGates(filter),
    resolveGate: (gateId, resolution) => base.resolveGate(gateId, resolution),
    expireGate: (gateId) => base.expireGate(gateId),
    cancelRunGates: (runId) => base.cancelRunGates(runId),
  };
}
