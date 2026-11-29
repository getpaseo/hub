import {
  createWorkflowEngine,
  validateWorkflowIR,
  type AgentStepRequest,
  type GateSink,
  type WorkflowEngine,
  type WorkflowIR,
  type WorkflowRunSnapshot,
  type WorkflowStore,
} from "@getpaseo/workflows";
import type { Logger } from "pino";
import { parseCompiledHubConfig, type JsonValue } from "../config/compiler.js";
import { triggerDocumentName, type CompiledProjectConfiguration } from "../configuration/store.js";
import { DatabaseUnavailableError } from "../db/errors.js";
import type {
  AcceptedTriggerRunRecord,
  AgentExecutionRecord,
  Database,
  DurableProviderEvent,
  TriggerRunRecord,
  WorkflowDeadlineRecovery,
  WorkflowWakeupRecord,
} from "../db/types.js";
import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";
import type { EntitlementsService } from "../entitlements/service.js";
import type { ExecutionAuthority } from "../execution-authority/index.js";
import { reportFailure } from "../failures/index.js";
import { logger as defaultLogger } from "../logger.js";
import { logProviderEventRouting } from "../triggers/audit.js";
import type { ProviderEventDropReasonCode } from "../triggers/drop-reason.js";
import {
  isAcceptedTriggerProviderMatch,
  type AcceptedTriggerProviderMatch,
  type TriggerDispatchOutcome,
  type TriggerEventName,
  type TriggerHandler,
  type TriggerProvider,
  type TriggerProviderMatch,
} from "../triggers/index.js";
import { compileLegacyTriggerToWorkflowIR } from "./compile-legacy.js";
import {
  ExpressionEvaluationError,
  evaluateExpression,
  type Expression,
  type ExpressionContext,
} from "./expression.js";
import { HubAgentRunner } from "./hub-agent-runner.js";
import { HubGateSink } from "./hub-gate-sink.js";
import type { HubWorkflowStoreContract } from "./hub-store.js";
import { toHubJsonRecord, toWorkflowJsonObject } from "./json-bridge.js";
import {
  isRecord,
  isRecoverablePreHandoffExecution,
  legacyExpressionContext,
  readFailureReason,
} from "./step-context.js";
import { nextTerminalNotificationAttempt } from "./terminal-notification-retry.js";

const DEFAULT_WAKEUP_LEASE_MS = 30_000;
const DEFAULT_WORKER_INTERVAL_MS = 250;
/**
 * How long a run waits for an offline daemon before a worker looks at it again. A worker that
 * holds the daemon's connection claims it on its next tick, so this only bounds re-evaluation.
 */
const OFFLINE_DAEMON_RETRY_MS = 30_000;

type AcceptedWorkflowRun = Extract<
  Awaited<ReturnType<Database["findTriggerRunById"]>>,
  { outcome: "accepted" }
>;
type WorkflowStepRun = Awaited<ReturnType<Database["listWorkflowStepRunsForTriggerRun"]>>[number];

interface DeferredDaemonRecord {
  readonly request: AgentStepRequest;
  readonly daemonId: string;
}

export interface DurableWorkflowEngineOptions {
  database: Database | null;
  /** Required end to end so the executions meter can never be silently skipped. */
  entitlements: EntitlementsService | null;
  executionAuthority?: ExecutionAuthority;
  providers?: readonly TriggerProvider[];
  dispatchLaunchMachineIntent?: (intent: LaunchMachineIntent) => Promise<unknown>;
  /** The daemons this process holds a connection to. Omitted, every daemon is dispatchable. */
  dispatchableDaemonIds?: () => readonly string[];
  validateLaunchMachineIntent?: (intent: LaunchMachineIntent) => void;
  gateSink?: GateSink;
  configurationRevisionId?: string;
  leaseMs?: number;
  workerIntervalMs?: number;
  now?: () => Date;
  onWorkflowDeadlineExceeded?: (recovery: WorkflowDeadlineRecovery) => Promise<void>;
  onCancelExecution?: (execution: AgentExecutionRecord, reason: string) => Promise<void>;
  onReleaseAuthority?: (executionId: string) => Promise<void>;
  onWorkflowRunAccepted?: (run: AcceptedTriggerRunRecord) => Promise<JsonValue | null | void>;
  onWorkflowRunStarted?: (run: AcceptedTriggerRunRecord) => Promise<JsonValue | null | void>;
  onWorkflowRunTerminal?: (run: TriggerRunRecord) => Promise<JsonValue | null | void>;
  logger?: Pick<Logger, "warn" | "error"> & Partial<Pick<Logger, "info">>;
}

/**
 * Coordinates durable workflow triggers across Hub workers, delegating state-machine execution
 * and step dispatch to `@getpaseo/workflows`'s `WorkflowEngine`.
 */
export class DurableWorkflowEngine {
  private readonly logger: Pick<Logger, "warn" | "error"> & Partial<Pick<Logger, "info">>;
  private readonly leaseMs: number;
  private readonly workerIntervalMs: number;
  private readonly now: () => Date;
  private readonly gateSink: GateSink;
  private readonly deferredDispatches = new Map<string, DeferredDaemonRecord>();
  private readonly dispatchErrors = new Map<string, unknown>();
  private readonly agentRunner: HubAgentRunner | undefined;
  private workerTimer: NodeJS.Timeout | undefined;
  private processing: Promise<void> | undefined;
  private terminalNotificationProcessing: Promise<void> | undefined;
  private terminalNotificationRecoveryRequested = false;
  private readonly reactionQueues = new Map<string, Promise<void>>();
  private stopped = false;

  constructor(private readonly options: DurableWorkflowEngineOptions) {
    this.logger = options.logger ?? defaultLogger;
    this.leaseMs = options.leaseMs ?? DEFAULT_WAKEUP_LEASE_MS;
    this.workerIntervalMs = options.workerIntervalMs ?? DEFAULT_WORKER_INTERVAL_MS;
    this.now = options.now ?? (() => new Date());
    this.gateSink =
      options.gateSink ?? new HubGateSink({ logger: buildGateSinkLogger(this.logger) });

    if (options.database !== null) {
      const database = options.database;
      this.agentRunner = new HubAgentRunner({
        database,
        entitlements: options.entitlements,
        ...(options.executionAuthority === undefined
          ? {}
          : { executionAuthority: options.executionAuthority }),
        ...(options.providers === undefined ? {} : { providers: options.providers }),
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
        onRunStarted: async (run) => {
          const fresh = await database.findTriggerRunById(run.id);
          if (fresh?.outcome === "accepted") {
            void this.deliverWorkflowRunStarted(fresh);
          }
        },
        now: this.now,
        logger: this.logger,
      });
    }
  }

  start(): void {
    this.stopped = false;
    if (this.workerTimer !== undefined) return;
    this.workerTimer = setInterval(() => this.startProcessing(), this.workerIntervalMs);
    this.workerTimer.unref();
    this.startProcessing();
  }

  private startProcessing(): void {
    void this.processAvailable().catch((error: unknown) => {
      this.report(error, "workflow.worker.recover");
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.workerTimer !== undefined) clearInterval(this.workerTimer);
    this.workerTimer = undefined;
    await this.processing;
    await this.terminalNotificationProcessing;
    await Promise.all(this.reactionQueues.values());
  }

  async enqueue(trigger: DurableProviderEvent): Promise<TriggerDispatchOutcome> {
    if (this.options.database === null) throw new DatabaseUnavailableError();
    const { matches, dropReason } = await collectProviderMatches(
      this.options.providers ?? [],
      trigger,
    );
    if (matches.length === 0) {
      await this.options.database.markProviderEventDropped(
        trigger.providerEventReceiptId,
        dropReason,
      );
      logProviderEventRouting({
        source: trigger.source,
        deliveryId: trigger.deliveryId,
        receiptId: trigger.providerEventReceiptId,
        projectId: trigger.projectId,
        triggerNames: [],
        acceptedCount: 0,
        rejectedCount: 0,
        dropReason,
      });
      return { providerEventReceiptId: trigger.providerEventReceiptId };
    }
    const createdAt = this.now();
    await Promise.all(
      matches.map(async (match) => {
        const configurationRevisionId =
          match.configurationRevisionId ?? this.options.configurationRevisionId;
        if (configurationRevisionId === undefined)
          throw new Error("workflow_configuration_revision_required");
        if (match.invocation.status === "rejected") {
          await this.options.database!.createRejectedTriggerRun({
            organizationId: trigger.organizationId,
            projectId: trigger.projectId,
            configurationRevisionId,
            providerEventReceiptId: trigger.providerEventReceiptId,
            configuredTriggerName: match.triggerName,
            prompt: match.invocation.prompt,
            inputs: match.invocation.inputs,
            triggerContext: match.triggerContext,
            outputContext: match.outputContext,
            rejection: match.invocation.rejection,
            createdAt,
          });
          return;
        }
        if (!isAcceptedTriggerProviderMatch(match))
          throw new Error("accepted workflow match required");
        const acceptedMatch: AcceptedTriggerProviderMatch = match;
        const configuration = asProjectConfiguration(
          parseCompiledHubConfig(acceptedMatch.hubConfig),
        );
        const compiledTrigger = configuration.triggers.find(
          (candidate) => candidate.name === acceptedMatch.triggerName,
        );
        if (compiledTrigger === undefined)
          throw new Error(`compiled trigger not found: ${acceptedMatch.triggerName}`);
        const runDeadline = new Date(createdAt.getTime() + compiledTrigger.maxRuntimeMs);
        // Accepting a trigger reserves nothing: metering happens per agent step attempt inside
        // HubAgentRunner.start() when an execution row is atomically created.
        const created = await this.options.database!.createAcceptedTriggerRun({
          organizationId: trigger.organizationId,
          projectId: trigger.projectId,
          configurationRevisionId,
          providerEventReceiptId: trigger.providerEventReceiptId,
          configuredTriggerName: acceptedMatch.triggerName,
          prompt: acceptedMatch.invocation.prompt,
          inputs: acceptedMatch.invocation.inputs,
          triggerContext: acceptedMatch.triggerContext,
          outputContext: acceptedMatch.outputContext,
          conversation: acceptedMatch.conversation,
          deadlineAt: runDeadline,
          stepIds: compiledTrigger.steps.map((step) => step.id),
          createdAt,
        });
        if (created.created) await this.deliverWorkflowRunAccepted(created.run);
      }),
    );
    logProviderEventRouting({
      source: trigger.source,
      deliveryId: trigger.deliveryId,
      receiptId: trigger.providerEventReceiptId,
      projectId: trigger.projectId,
      triggerNames: matches.map((match) => match.triggerName),
      acceptedCount: matches.filter(isAcceptedTriggerProviderMatch).length,
      rejectedCount: matches.filter((match) => match.invocation.status === "rejected").length,
    });
    return { providerEventReceiptId: trigger.providerEventReceiptId };
  }

  async processAvailable(): Promise<void> {
    if (this.options.database === null || this.stopped) return;
    if (this.processing !== undefined) return this.processing;
    this.processing = this.processAvailableImpl().finally(() => {
      this.processing = undefined;
    });
    return this.processing;
  }

  private async processAvailableImpl(): Promise<void> {
    const database = this.options.database;
    if (database === null) return;
    await this.recoverWorkflowDeadlines(this.now());
    await this.tickWorkflowWaits();
    this.kickTerminalNotificationRecovery();
    await database.recoverWorkflowWakeups(this.now());
    while (!this.stopped) {
      const wakeup = await database.claimWorkflowWakeup(
        this.now(),
        this.leaseMs,
        this.options.dispatchableDaemonIds?.() ?? [],
      );
      if (wakeup === undefined) return;
      try {
        await this.processWakeup(wakeup);
      } catch (error) {
        this.report(error, "workflow.wakeup.process", { triggerRunId: wakeup.triggerRunId });
      }
    }
  }

  private async tickWorkflowWaits(): Promise<void> {
    const database = this.options.database;
    if (database === null || this.agentRunner === undefined) return;
    const due = await database.workflows.findExpiredWaits(this.now());
    if (due.length === 0) return;

    const groups = new Map<
      string,
      {
        scope: {
          organizationId: string;
          projectId: string;
          configurationRevisionId: string;
        };
        workflows: Map<string, WorkflowIR>;
      }
    >();

    for (const entry of due) {
      const run = await database.findTriggerRunById(entry.runId);
      if (run?.outcome !== "accepted") continue;
      const loaded = await this.loadWorkflowForRun(run);
      if (loaded === undefined) continue;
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
      group.workflows.set(loaded.workflowIr.id, loaded.workflowIr);
    }

    for (const group of groups.values()) {
      const scopedStore = database.workflowStore(group.scope);
      const scopedEngine = this.createScopedPackageEngine(
        scopedStore,
        Array.from(group.workflows.values()),
      );
      const result = await scopedEngine.tick();
      for (const woken of result.wokenRuns) {
        const workflowIr = group.workflows.get(woken.workflowId);
        if (workflowIr !== undefined) {
          await this.settleTickDispatchHooks(woken.id, scopedStore, workflowIr);
        }
        const run = await database.findTriggerRunById(woken.id);
        if (run?.outcome === "accepted" && isTerminalWorkflowRunStatus(run.status)) {
          await this.notifyWorkflowRunTerminal(run);
        }
      }
    }
  }

  private async settleTickDispatchHooks(
    runId: string,
    store: HubWorkflowStoreContract,
    workflowIr: WorkflowIR,
  ): Promise<void> {
    const database = this.options.database!;
    const dispatchError = this.dispatchErrors.get(runId);
    if (dispatchError !== undefined) {
      this.dispatchErrors.delete(runId);
      this.report(dispatchError, "workflow.wait.tick", { triggerRunId: runId });
      await database.wakeWorkflowRun(runId, this.now());
      return;
    }
    const deferred = this.deferredDispatches.get(runId);
    if (deferred === undefined) return;
    this.deferredDispatches.delete(runId);
    const currentSteps = await database.listWorkflowStepRunsForTriggerRun(runId);
    const unstarted = currentSteps.find(
      (candidate) =>
        candidate.stepId === deferred.request.stepId &&
        candidate.status === "running" &&
        candidate.agentExecutionId === null,
    );
    if (unstarted !== undefined) {
      const incrementLoop = workflowIr.states[deferred.request.stepId] !== undefined;
      await store.revertUnstartedAttempt(
        runId,
        unstarted.id,
        incrementLoop ? deferred.request.stepId : undefined,
      );
    }
    const now = this.now();
    await database.wakeWorkflowRun(runId, new Date(now.getTime() + OFFLINE_DAEMON_RETRY_MS));
  }

  private async processWakeup(wakeup: WorkflowWakeupRecord): Promise<void> {
    const database = this.options.database;
    if (database === null || this.agentRunner === undefined) {
      return;
    }

    const triggerRunId = wakeup.triggerRunId;
    const run = await database.findTriggerRunById(triggerRunId);
    if (run === undefined || run.outcome !== "accepted" || run.status !== "running") {
      await database.deleteWorkflowWakeup(triggerRunId);
      return;
    }
    if (run.deadlineAt <= this.now()) {
      await this.recoverWorkflowDeadlines(this.now());
      await database.deleteWorkflowWakeup(triggerRunId);
      return;
    }

    const loaded = await this.loadWorkflowForRun(run);
    if (loaded === undefined) {
      throw new Error(`workflow definition not found for run ${run.id}`);
    }
    const { workflowIr, legacyTrigger } = loaded;
    const scopedStore = database.workflowStore({
      organizationId: run.organizationId,
      projectId: run.projectId,
      configurationRevisionId: run.configurationRevisionId,
    });
    const activeStore =
      legacyTrigger === undefined
        ? scopedStore
        : this.wrapLegacyTransitionStore(scopedStore, legacyTrigger);

    const steps: readonly WorkflowStepRun[] = await database.listWorkflowStepRunsForTriggerRun(
      run.id,
    );

    this.deferredDispatches.delete(run.id);
    this.dispatchErrors.delete(run.id);
    const reconciled = await this.reconcileRunningSteps(
      run,
      steps,
      workflowIr,
      activeStore,
      wakeup.leasedBeforeClaim,
    );
    if ((await this.settlePostEngineHooks(run.id, wakeup, workflowIr, scopedStore)) !== "ok") {
      return;
    }

    if (reconciled.handled) {
      await this.finalizeWakeupTerminalRun(run.id, legacyTrigger, scopedStore);
      await database.deleteWorkflowWakeup(run.id);
      return;
    }

    if (await this.failTerminalWorkflowStep(reconciled.run.id, reconciled.steps)) {
      await database.deleteWorkflowWakeup(run.id);
      return;
    }

    if (legacyTrigger !== undefined) {
      const prepared = await this.prepareLegacyAdvance(
        reconciled.run,
        reconciled.steps,
        legacyTrigger,
        scopedStore,
      );
      if (prepared === "done" || prepared === "failed") {
        await database.deleteWorkflowWakeup(run.id);
        return;
      }
    }

    this.deferredDispatches.delete(run.id);
    this.dispatchErrors.delete(run.id);
    await this.advanceExistingRun(activeStore, run.id, workflowIr);

    if ((await this.settlePostEngineHooks(run.id, wakeup, workflowIr, scopedStore)) !== "ok") {
      return;
    }

    await this.finalizeWakeupTerminalRun(run.id, legacyTrigger, scopedStore);
    await database.deleteWorkflowWakeup(run.id);
  }

  private async finalizeWakeupTerminalRun(
    runId: string,
    legacyTrigger: CompiledProjectConfiguration["triggers"][number] | undefined,
    scopedStore: WorkflowStore,
  ): Promise<void> {
    const database = this.options.database!;
    const updatedRun = await database.findTriggerRunById(runId);
    if (updatedRun?.outcome !== "accepted" || !isTerminalWorkflowRunStatus(updatedRun.status)) {
      return;
    }
    if (legacyTrigger !== undefined && updatedRun.status === "succeeded") {
      const updatedSteps = await database.listWorkflowStepRunsForTriggerRun(updatedRun.id);
      await this.finalizeLegacyValuesOrFail(updatedRun, updatedSteps, legacyTrigger, scopedStore);
    }
    const finalRun = await database.findTriggerRunById(runId);
    if (finalRun?.outcome === "accepted" && isTerminalWorkflowRunStatus(finalRun.status)) {
      await this.notifyWorkflowRunTerminal(finalRun);
    }
  }

  private async reconcileRunningSteps(
    run: AcceptedWorkflowRun,
    steps: readonly WorkflowStepRun[],
    workflowIr: WorkflowIR,
    scopedStore: HubWorkflowStoreContract,
    leasedBeforeClaim: boolean,
  ): Promise<{ handled: boolean; run: AcceptedWorkflowRun; steps: readonly WorkflowStepRun[] }> {
    const database = this.options.database!;
    for (const step of steps) {
      if (step.status !== "running") continue;

      if (step.agentExecutionId === null) {
        await scopedStore.revertUnstartedAttempt(run.id, step.id, step.stepId);
        continue;
      }

      const execution = await database.findAgentExecutionById(step.agentExecutionId);
      if (execution === undefined) continue;

      const handled = await this.reconcileSingleRunningStep(
        run,
        steps,
        step,
        execution,
        workflowIr,
        scopedStore,
        leasedBeforeClaim,
      );
      if (handled !== undefined) return handled;
    }

    const latestRun = await database.findTriggerRunById(run.id);
    const latestSteps = await database.listWorkflowStepRunsForTriggerRun(run.id);
    if (latestRun?.outcome === "accepted" && latestRun.status === "running") {
      const completedCurrent = await this.reconcileCompletedCurrentStep(
        latestRun,
        latestSteps,
        workflowIr,
        scopedStore,
      );
      if (completedCurrent !== undefined) return completedCurrent;
    }

    return {
      handled: false,
      run: latestRun?.outcome === "accepted" ? latestRun : run,
      steps: latestSteps,
    };
  }

  private async reconcileCompletedCurrentStep(
    run: AcceptedWorkflowRun,
    steps: readonly WorkflowStepRun[],
    workflowIr: WorkflowIR,
    scopedStore: HubWorkflowStoreContract,
  ): Promise<
    { handled: boolean; run: AcceptedWorkflowRun; steps: readonly WorkflowStepRun[] } | undefined
  > {
    if (run.currentState === null) return undefined;
    const stateDef = workflowIr.states[run.currentState];
    if (stateDef?.kind !== "agent") return undefined;

    const currentSteps = steps.filter((candidate) => candidate.stepId === run.currentState);
    const latestAttempt = currentSteps[currentSteps.length - 1];
    if (latestAttempt === undefined || latestAttempt.status !== "succeeded") {
      return undefined;
    }
    if (readLastCompletedAttemptId(run.stateData) === latestAttempt.id) {
      return undefined;
    }

    const database = this.options.database!;
    const execution =
      latestAttempt.agentExecutionId === null
        ? undefined
        : await database.findAgentExecutionById(latestAttempt.agentExecutionId);
    const executionIdForEngine = latestAttempt.executionId ?? execution?.id ?? latestAttempt.id;
    if (latestAttempt.executionId !== executionIdForEngine) {
      await scopedStore.setAttemptExecutionId(latestAttempt.id, executionIdForEngine);
    }

    const outcome =
      latestAttempt.outcome ??
      (execution !== undefined
        ? readExecutionOutcome(execution.result)
        : readExecutionOutcome({ output: latestAttempt.output }));
    let output: Record<string, JsonValue> | undefined;
    if (isRecord(latestAttempt.output)) {
      output = toHubJsonRecord(latestAttempt.output);
    } else if (execution !== undefined) {
      output = readExecutionOutput(execution.result);
    }

    const reconcileStore = wrapAttemptAsRunningForComplete(scopedStore, latestAttempt.id);
    const scopedEngine = this.createScopedPackageEngine(reconcileStore, [workflowIr]);
    await scopedEngine.completeAgentStep({
      runId: run.id,
      executionId: executionIdForEngine,
      outcome,
      ...(output === undefined ? {} : { output: toWorkflowJsonObject(output) }),
    });

    const refreshedRun = await database.findTriggerRunById(run.id);
    const refreshedSteps = await database.listWorkflowStepRunsForTriggerRun(run.id);
    const stillRunning = refreshedSteps.some((candidate) => candidate.status === "running");
    if (refreshedRun?.outcome === "accepted") {
      return {
        handled: stillRunning || refreshedRun.status !== "running",
        run: refreshedRun,
        steps: refreshedSteps,
      };
    }
    return { handled: true, run, steps: refreshedSteps };
  }

  private async reconcileSingleRunningStep(
    run: AcceptedWorkflowRun,
    steps: readonly WorkflowStepRun[],
    step: WorkflowStepRun,
    execution: AgentExecutionRecord,
    workflowIr: WorkflowIR,
    scopedStore: WorkflowStore,
    leasedBeforeClaim: boolean,
  ): Promise<
    { handled: boolean; run: AcceptedWorkflowRun; steps: readonly WorkflowStepRun[] } | undefined
  > {
    const executionIdForEngine = step.executionId ?? execution.id;

    if (execution.status === "succeeded" || execution.status === "failed") {
      return this.completeTerminalExecutionForStep(
        run,
        steps,
        step,
        execution,
        executionIdForEngine,
        workflowIr,
        scopedStore,
      );
    }

    if (leasedBeforeClaim && isRecoverablePreHandoffExecution(execution)) {
      return this.replayPreHandoffStep(
        run,
        steps,
        step,
        executionIdForEngine,
        workflowIr,
        scopedStore,
      );
    }

    if (execution.status === "spawning" || execution.status === "running") {
      return { handled: true, run, steps };
    }
    return undefined;
  }

  private async completeTerminalExecutionForStep(
    run: AcceptedWorkflowRun,
    steps: readonly WorkflowStepRun[],
    step: WorkflowStepRun,
    execution: AgentExecutionRecord,
    executionIdForEngine: string,
    workflowIr: WorkflowIR,
    scopedStore: WorkflowStore,
  ): Promise<{ handled: boolean; run: AcceptedWorkflowRun; steps: readonly WorkflowStepRun[] }> {
    const database = this.options.database!;
    if (step.executionId !== executionIdForEngine) {
      await scopedStore.setAttemptExecutionId(step.id, executionIdForEngine);
    }
    const scopedEngine = this.createScopedPackageEngine(scopedStore, [workflowIr]);
    if (execution.status === "succeeded") {
      const outcome = readExecutionOutcome(execution.result);
      const output = readExecutionOutput(execution.result);
      await scopedEngine.completeAgentStep({
        runId: run.id,
        executionId: executionIdForEngine,
        outcome,
        ...(output === undefined ? {} : { output }),
      });
    } else {
      await scopedEngine.completeAgentStep({
        runId: run.id,
        executionId: executionIdForEngine,
        error: readFailureReason(execution.result) ?? "agent_execution_failed",
      });
    }
    const refreshedRun = await database.findTriggerRunById(run.id);
    const refreshedSteps = await database.listWorkflowStepRunsForTriggerRun(run.id);
    const stillRunning = refreshedSteps.some((candidate) => candidate.status === "running");
    if (refreshedRun?.outcome === "accepted") {
      return {
        handled: stillRunning || refreshedRun.status !== "running",
        run: refreshedRun,
        steps: refreshedSteps,
      };
    }
    return { handled: true, run, steps: refreshedSteps };
  }

  private async replayPreHandoffStep(
    run: AcceptedWorkflowRun,
    steps: readonly WorkflowStepRun[],
    step: WorkflowStepRun,
    executionIdForEngine: string,
    workflowIr: WorkflowIR,
    scopedStore: WorkflowStore,
  ): Promise<{ handled: boolean; run: AcceptedWorkflowRun; steps: readonly WorkflowStepRun[] }> {
    const database = this.options.database!;
    const res = await this.agentRunner!.start({
      runId: run.id,
      workflowId: workflowIr.id,
      stepId: step.stepId,
      attempt: step.attempt,
      executionId: executionIdForEngine,
      prompt: "",
      env: {},
    });
    if (this.dispatchErrors.has(run.id)) {
      return { handled: true, run, steps };
    }
    const scopedEngine = this.createScopedPackageEngine(scopedStore, [workflowIr]);
    if (res.status === "completed") {
      await scopedEngine.completeAgentStep({
        runId: run.id,
        executionId: executionIdForEngine,
        ...(res.outcome === undefined ? {} : { outcome: res.outcome }),
        ...(res.output === undefined ? {} : { output: res.output }),
      });
      const refreshedRun = await database.findTriggerRunById(run.id);
      const refreshedSteps = await database.listWorkflowStepRunsForTriggerRun(run.id);
      const stillRunning = refreshedSteps.some((candidate) => candidate.status === "running");
      return {
        handled:
          stillRunning ||
          (refreshedRun?.outcome === "accepted" && refreshedRun.status !== "running"),
        run: refreshedRun?.outcome === "accepted" ? refreshedRun : run,
        steps: refreshedSteps,
      };
    }
    if (res.status === "failed") {
      await scopedEngine.completeAgentStep({
        runId: run.id,
        executionId: executionIdForEngine,
        error: res.error,
      });
      return { handled: true, run, steps };
    }
    return { handled: true, run, steps };
  }

  private async settlePostEngineHooks(
    runId: string,
    wakeup: WorkflowWakeupRecord,
    workflowIr: WorkflowIR,
    scopedStore: HubWorkflowStoreContract,
  ): Promise<"deferred" | "errored" | "ok"> {
    const database = this.options.database!;
    const dispatchError = this.dispatchErrors.get(runId);
    if (dispatchError !== undefined) {
      this.dispatchErrors.delete(runId);
      // Preserve the leased wakeup so lease expiration triggers pre-handoff crash recovery.
      this.report(dispatchError, "workflow.wakeup.process", { triggerRunId: runId });
      return "errored";
    }
    const deferred = this.deferredDispatches.get(runId);
    if (deferred !== undefined) {
      this.deferredDispatches.delete(runId);
      const currentSteps = await database.listWorkflowStepRunsForTriggerRun(runId);
      const unstarted = currentSteps.find(
        (candidate) =>
          candidate.stepId === deferred.request.stepId &&
          candidate.status === "running" &&
          candidate.agentExecutionId === null,
      );
      if (unstarted !== undefined) {
        const incrementLoop = workflowIr.states[deferred.request.stepId] !== undefined;
        await scopedStore.revertUnstartedAttempt(
          runId,
          unstarted.id,
          incrementLoop ? deferred.request.stepId : undefined,
        );
      }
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

  private async prepareLegacyAdvance(
    run: AcceptedWorkflowRun,
    steps: readonly WorkflowStepRun[],
    legacyTrigger: CompiledProjectConfiguration["triggers"][number],
    scopedStore: WorkflowStore,
  ): Promise<{ run: AcceptedWorkflowRun; steps: readonly WorkflowStepRun[] } | "done" | "failed"> {
    const database = this.options.database!;
    const nextPending = steps.find((candidate) => candidate.status === "pending");
    if (nextPending === undefined) {
      if (
        steps.every(
          (candidate) => candidate.status === "succeeded" || candidate.status === "skipped",
        )
      ) {
        await this.finishWorkflowRunIfComplete(run, steps, legacyTrigger);
      }
      return "done";
    }

    // Reconcile linear cursor if external DB helpers completed or skipped prior steps directly.
    if (run.currentState !== nextPending.stepId) {
      await scopedStore.transitionRun({
        runId: run.id,
        status: "running",
        currentState: nextPending.stepId,
        now: this.now(),
      });
    }

    const strictStatus = await this.evaluateLegacyConditionsFromStep(
      run,
      steps,
      legacyTrigger,
      nextPending.stepId,
    );
    if (strictStatus === "failed") return "failed";

    const refreshedRun = await database.findTriggerRunById(run.id);
    const refreshedSteps = await database.listWorkflowStepRunsForTriggerRun(run.id);
    return {
      run: refreshedRun?.outcome === "accepted" ? refreshedRun : run,
      steps: refreshedSteps,
    };
  }

  private async evaluateLegacyConditionsFromStep(
    run: AcceptedWorkflowRun,
    steps: readonly WorkflowStepRun[],
    legacyTrigger: CompiledProjectConfiguration["triggers"][number],
    startStepId: string,
  ): Promise<"ok" | "failed"> {
    const database = this.options.database!;
    const startIndex = legacyTrigger.steps.findIndex((step) => step.id === startStepId);
    if (startIndex < 0) return "ok";

    const simulatedSteps = steps.map((s) => ({ ...s }));
    for (let index = startIndex; index < legacyTrigger.steps.length; index++) {
      const stepRow = simulatedSteps[index];
      const compiledStep = legacyTrigger.steps[index];
      if (compiledStep === undefined) break;
      if (stepRow !== undefined && stepRow.status !== "pending") continue;

      const context = legacyExpressionContext(run, simulatedSteps, legacyTrigger.values);
      let shouldRun = true;
      try {
        shouldRun =
          compiledStep.condition === undefined ||
          truthy(evaluateExpression(compiledStep.condition, context));
      } catch (error) {
        const reason =
          error instanceof Error ? error.message : "workflow_condition_evaluation_failed";
        this.report(error, "workflow.condition.evaluate", {
          triggerRunId: run.id,
          stepId: compiledStep.id,
        });
        const failed = await database.failWorkflowRun(run.id, "failed", reason, compiledStep.id);
        if (failed?.transitioned === true) await this.notifyWorkflowRunTerminal(failed.run);
        return "failed";
      }

      try {
        const composedValues = composeValuesIfAvailable(legacyTrigger.values, context);
        if (composedValues !== undefined) {
          await database.updateTriggerRunValues(run.id, composedValues);
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : "workflow_value_evaluation_failed";
        this.report(error, "workflow.values.evaluate", {
          triggerRunId: run.id,
          stepId: compiledStep.id,
        });
        const failed = await database.failWorkflowRun(run.id, "failed", reason, compiledStep.id);
        if (failed?.transitioned === true) await this.notifyWorkflowRunTerminal(failed.run);
        return "failed";
      }

      if (shouldRun) break;
      if (stepRow !== undefined) {
        simulatedSteps[index] = { ...stepRow, status: "skipped" };
      } else {
        simulatedSteps.push({
          id: `sim:${compiledStep.id}`,
          triggerRunId: run.id,
          stepId: compiledStep.id,
          attempt: 1,
          ordinal: index,
          status: "skipped",
          executionId: null,
          agentExecutionId: null,
          outcome: "skipped",
          output: null,
          activeLeases: [],
          failureReason: null,
          deadlineKind: null,
          deadlineAt: null,
          idleDeadlineAt: null,
          startedAt: null,
          completedAt: this.now(),
          dispatchIntent: null,
        });
      }
    }
    return "ok";
  }

  private wrapLegacyTransitionStore(
    baseStore: HubWorkflowStoreContract,
    legacyTrigger: CompiledProjectConfiguration["triggers"][number],
  ): HubWorkflowStoreContract {
    return delegateWorkflowStore(baseStore, {
      transitionRun: async (input) => {
        const updated = await baseStore.transitionRun(input);
        if (input.status === "running" && input.currentState !== undefined) {
          const database = this.options.database;
          if (database !== null) {
            const run = await database.findTriggerRunById(input.runId);
            if (run?.outcome === "accepted") {
              const steps = await database.listWorkflowStepRunsForTriggerRun(run.id);
              const check = await this.evaluateLegacyConditionsFromStep(
                run,
                steps,
                legacyTrigger,
                input.currentState,
              );
              if (check === "failed") {
                return (await baseStore.loadRun(input.runId)) ?? updated;
              }
            }
          }
        }
        return updated;
      },
    });
  }

  private createScopedPackageEngine(
    store: WorkflowStore,
    workflows: readonly WorkflowIR[] = [],
  ): WorkflowEngine {
    return createWorkflowEngine({
      store,
      runner: this.agentRunner!,
      gates: this.gateSink,
      integrations: [],
      clock: { now: this.now },
      workflows,
    });
  }

  private async advanceExistingRun(
    store: HubWorkflowStoreContract,
    runId: string,
    workflowIr: WorkflowIR,
  ): Promise<WorkflowRunSnapshot> {
    const resumeStore = delegateWorkflowStore(store, {
      acceptRun: async () => {
        const existing = await store.loadRun(runId);
        if (existing === undefined) {
          throw new Error(`workflow run not found: ${runId}`);
        }
        return { action: "started", run: existing };
      },
    });

    if (this.agentRunner === undefined) {
      throw new DatabaseUnavailableError();
    }
    const advanceEngine = this.createScopedPackageEngine(resumeStore, [workflowIr]);
    return advanceEngine.start({ workflowId: workflowIr.id });
  }

  private async finalizeLegacyValuesOrFail(
    run: AcceptedWorkflowRun,
    steps: readonly WorkflowStepRun[],
    trigger: CompiledProjectConfiguration["triggers"][number],
    scopedStore: WorkflowStore,
  ): Promise<void> {
    const database = this.options.database;
    if (database === null) return;
    try {
      await database.updateTriggerRunValues(
        run.id,
        composeValues(trigger.values, legacyExpressionContext(run, steps, trigger.values)),
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : "workflow_value_evaluation_failed";
      this.report(error, "workflow.final-values.evaluate", { triggerRunId: run.id });
      await scopedStore.transitionRun({
        runId: run.id,
        status: "failed",
        terminalReason: reason,
        now: this.now(),
      });
    }
  }

  private async finishWorkflowRunIfComplete(
    run: AcceptedWorkflowRun,
    steps: readonly WorkflowStepRun[],
    trigger: CompiledProjectConfiguration["triggers"][number],
  ): Promise<void> {
    const database = this.options.database;
    if (database === null) return;
    try {
      await database.updateTriggerRunValues(
        run.id,
        composeValues(trigger.values, legacyExpressionContext(run, steps, trigger.values)),
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : "workflow_value_evaluation_failed";
      this.report(error, "workflow.final-values.evaluate", { triggerRunId: run.id });
      const failed = await database.failWorkflowRun(run.id, "failed", reason);
      if (failed?.transitioned === true) await this.notifyWorkflowRunTerminal(failed.run);
      return;
    }
    const succeeded = await database.succeedTriggerRun(run.id);
    if (succeeded?.transitioned === true) await this.notifyWorkflowRunTerminal(succeeded.run);
  }

  private async loadWorkflowForRun(run: AcceptedWorkflowRun): Promise<
    | {
        workflowIr: WorkflowIR;
        configuration?: CompiledProjectConfiguration;
        triggerName: string;
        legacyTrigger?: CompiledProjectConfiguration["triggers"][number];
      }
    | undefined
  > {
    const stateIr = readNativeWorkflowFromStateData(run.stateData);
    if (stateIr !== undefined) {
      return {
        workflowIr: stateIr,
        triggerName: readWorkflowIdFromStateData(run.stateData) ?? run.configuredTriggerName,
      };
    }
    const { configuration, triggerName } = await this.configurationForRun(run);
    const trigger = configuration.triggers.find(
      (candidate) => candidate.name === run.configuredTriggerName,
    );
    if (trigger === undefined) {
      throw new Error(`workflow trigger not found: ${run.configuredTriggerName}`);
    }
    return {
      workflowIr: compileLegacyTriggerToWorkflowIR(trigger, configuration),
      configuration,
      triggerName,
      legacyTrigger: trigger,
    };
  }

  private async recoverWorkflowDeadlines(now: Date): Promise<void> {
    const database = this.options.database;
    if (database === null) return;
    for (const recovery of await database.recoverWorkflowDeadlines(now)) {
      if (this.options.onWorkflowDeadlineExceeded !== undefined) {
        await this.options.onWorkflowDeadlineExceeded(recovery);
      }
      const run = await database.findTriggerRunById(recovery.triggerRunId);
      if (run?.outcome === "accepted" && isTerminalWorkflowRunStatus(run.status)) {
        await this.notifyWorkflowRunTerminal(run);
      }
    }
  }

  private notifyWorkflowRunTerminal(run: TriggerRunRecord): Promise<void> {
    if (run.outcome !== "accepted" || !isTerminalWorkflowRunStatus(run.status)) {
      return Promise.resolve();
    }
    this.kickTerminalNotificationRecovery();
    return Promise.resolve();
  }

  private runSerializedReaction(triggerRunId: string, work: () => Promise<void>): Promise<void> {
    const previous = this.reactionQueues.get(triggerRunId) ?? Promise.resolve();
    const run = previous.then(work);
    const tail = run.catch(() => {});
    this.reactionQueues.set(triggerRunId, tail);
    void tail.finally(() => {
      if (this.reactionQueues.get(triggerRunId) === tail) {
        this.reactionQueues.delete(triggerRunId);
      }
    });
    return run;
  }

  private deliverWorkflowRunAccepted(run: AcceptedTriggerRunRecord): Promise<void> {
    const callback = this.options.onWorkflowRunAccepted;
    const database = this.options.database;
    if (callback === undefined || database === null) return Promise.resolve();
    return this.runSerializedReaction(run.id, async () => {
      const current = await database.findTriggerRunById(run.id);
      if (
        current?.outcome !== "accepted" ||
        current.status !== "running" ||
        current.reactionState !== null
      ) {
        return;
      }
      try {
        const result = await callback(current);
        await database.setWorkflowRunReactionState(
          current.id,
          result === undefined ? current.reactionState : result,
        );
      } catch (error: unknown) {
        this.report(error, "workflow.reaction.accepted", { triggerRunId: current.id });
      }
    });
  }

  private deliverWorkflowRunStarted(run: AcceptedTriggerRunRecord): Promise<void> {
    const callback = this.options.onWorkflowRunStarted;
    const database = this.options.database;
    if (callback === undefined || database === null) return Promise.resolve();
    return this.runSerializedReaction(run.id, async () => {
      const current = await database.findTriggerRunById(run.id);
      if (current?.outcome !== "accepted" || current.terminalNotificationDeliveredAt !== null) {
        return;
      }
      try {
        const result = await callback(current);
        await database.setWorkflowRunReactionState(
          current.id,
          result === undefined ? current.reactionState : result,
        );
      } catch (error: unknown) {
        this.report(error, "workflow.reaction.started", { triggerRunId: current.id });
      }
    });
  }

  private kickTerminalNotificationRecovery(): void {
    if (this.options.database === null || this.stopped) return;
    this.terminalNotificationRecoveryRequested = true;
    if (this.terminalNotificationProcessing !== undefined) return;
    this.terminalNotificationProcessing = this.recoverRequestedWorkflowRunTerminalNotifications()
      .catch((error: unknown) => {
        this.report(error, "workflow.notification.terminal.recover");
      })
      .finally(() => {
        this.terminalNotificationProcessing = undefined;
        if (this.terminalNotificationRecoveryRequested) {
          this.kickTerminalNotificationRecovery();
        }
      });
  }

  private async recoverRequestedWorkflowRunTerminalNotifications(): Promise<void> {
    do {
      this.terminalNotificationRecoveryRequested = false;
      await this.recoverPendingWorkflowRunTerminalNotifications();
    } while (this.terminalNotificationRecoveryRequested && !this.stopped);
  }

  private async recoverPendingWorkflowRunTerminalNotifications(): Promise<void> {
    const database = this.options.database;
    if (database === null) return;
    const inFlight: Promise<void>[] = [];
    while (!this.stopped) {
      const run = await database.claimPendingWorkflowRunTerminalNotification(
        this.now(),
        this.leaseMs,
      );
      if (run === undefined) break;
      inFlight.push(
        this.runSerializedReaction(run.id, async () => {
          const latest = await database.findTriggerRunById(run.id);
          const terminalRun = latest?.outcome === "accepted" ? latest : run;
          const reactionState = await this.options.onWorkflowRunTerminal?.(terminalRun);
          const deliveredReactionState =
            reactionState === undefined ? terminalReactionState(terminalRun) : reactionState;
          await database.markWorkflowRunTerminalNotificationDelivered(
            run.id,
            this.now(),
            deliveredReactionState,
          );
        }).catch((error: unknown) => this.settleFailedTerminalNotification(run, error)),
      );
    }
    await Promise.all(inFlight);
  }

  /** Logs the failed attempt once, then either schedules the next attempt or abandons. */
  private async settleFailedTerminalNotification(
    run: AcceptedTriggerRunRecord,
    error: unknown,
  ): Promise<void> {
    const database = this.options.database;
    if (database === null) return;
    const attempts = run.terminalNotificationAttempts;
    const next = nextTerminalNotificationAttempt(error, attempts, this.now());
    this.report(
      error,
      next.abandon
        ? "workflow.notification.terminal.abandon"
        : "workflow.notification.terminal.deliver",
      {
        triggerRunId: run.id,
        attempts,
        ...(next.abandon ? {} : { retryAt: next.retryAt.toISOString() }),
      },
    );
    try {
      if (next.abandon) {
        await database.abandonWorkflowRunTerminalNotification(run.id, this.now());
      } else {
        await database.retryWorkflowRunTerminalNotification(run.id, next.retryAt);
      }
    } catch (settleError: unknown) {
      this.report(settleError, "workflow.notification.terminal.settle", { triggerRunId: run.id });
    }
  }

  private report(error: unknown, operation: string, diagnostic?: Record<string, unknown>): void {
    reportFailure(
      error,
      { operation, component: "workflows" },
      { logger: this.logger, ...(diagnostic === undefined ? {} : { diagnostic }) },
    );
  }

  private async failTerminalWorkflowStep(
    triggerRunId: string,
    steps: readonly WorkflowStepRun[],
  ): Promise<boolean> {
    const database = this.options.database;
    if (database === null) return false;
    const terminalFailure = steps.find(
      (candidate) => candidate.status === "failed" || candidate.status === "timed_out",
    );
    if (terminalFailure === undefined) return false;
    const status = terminalFailure.status === "timed_out" ? "timed_out" : "failed";
    const failed = await database.failWorkflowRun(
      triggerRunId,
      status,
      terminalFailure.failureReason ?? `workflow_step_${status}`,
      terminalFailure.stepId,
    );
    if (failed?.transitioned === true) await this.notifyWorkflowRunTerminal(failed.run);
    return true;
  }

  private async configurationForRun(
    run: AcceptedWorkflowRun,
  ): Promise<{ configuration: CompiledProjectConfiguration; triggerName: string }> {
    const database = this.options.database;
    if (database === null) throw new DatabaseUnavailableError();
    const revision = await database.findProjectConfigurationRevision(
      run.projectId,
      run.configurationRevisionId,
    );
    if (revision === undefined)
      throw new Error(`workflow configuration revision not found: ${run.configurationRevisionId}`);
    return {
      configuration: asProjectConfiguration(
        parseCompiledHubConfig(revision.normalizedConfiguration),
      ),
      triggerName: triggerDocumentName(revision) ?? run.configuredTriggerName,
    };
  }
}

function composeValues(
  values: Readonly<Record<string, Expression>>,
  context: ExpressionContext,
): Readonly<Record<string, JsonValue>> {
  return Object.fromEntries(
    Object.entries(values).map(([name, expression]) => [
      name,
      evaluateExpression(expression, context),
    ]),
  );
}

function composeValuesIfAvailable(
  values: Readonly<Record<string, Expression>>,
  context: ExpressionContext,
): Readonly<Record<string, JsonValue>> | undefined {
  try {
    return composeValues(values, context);
  } catch (error) {
    if (error instanceof ExpressionEvaluationError) return undefined;
    throw error;
  }
}

function isTerminalWorkflowRunStatus(status: AcceptedTriggerRunRecord["status"]): boolean {
  return (
    status === "succeeded" ||
    status === "failed" ||
    status === "timed_out" ||
    status === "cancelled"
  );
}

function buildGateSinkLogger(
  logger: Pick<Logger, "warn" | "error"> & Partial<Pick<Logger, "info">>,
): Pick<Logger, "info" | "warn" | "error"> {
  return {
    info: (...args: Parameters<Logger["info"]>) => {
      logger.info?.(...args);
    },
    warn: (...args: Parameters<Logger["warn"]>) => {
      logger.warn(...args);
    },
    error: (...args: Parameters<Logger["error"]>) => {
      logger.error(...args);
    },
  };
}

function readWorkflowIdFromStateData(stateData: unknown): string | undefined {
  if (!isRecord(stateData)) return undefined;
  return typeof stateData["workflowId"] === "string" ? stateData["workflowId"] : undefined;
}

function readLastCompletedAttemptId(stateData: unknown): string | undefined {
  if (!isRecord(stateData)) return undefined;
  return typeof stateData["lastCompletedAttemptId"] === "string"
    ? stateData["lastCompletedAttemptId"]
    : undefined;
}

function delegateWorkflowStore(
  baseStore: HubWorkflowStoreContract,
  overrides: Partial<HubWorkflowStoreContract>,
): HubWorkflowStoreContract {
  return {
    acceptRun: (input) =>
      overrides.acceptRun !== undefined ? overrides.acceptRun(input) : baseStore.acceptRun(input),
    loadRun: (id) =>
      overrides.loadRun !== undefined ? overrides.loadRun(id) : baseStore.loadRun(id),
    listRuns: (filter) =>
      overrides.listRuns !== undefined ? overrides.listRuns(filter) : baseStore.listRuns(filter),
    dequeueNextRun: (workflowId, subjectKey, now) =>
      overrides.dequeueNextRun !== undefined
        ? overrides.dequeueNextRun(workflowId, subjectKey, now)
        : baseStore.dequeueNextRun(workflowId, subjectKey, now),
    beginStepAttempt: (input) =>
      overrides.beginStepAttempt !== undefined
        ? overrides.beginStepAttempt(input)
        : baseStore.beginStepAttempt(input),
    setAttemptLeases: (attemptId, leases) =>
      overrides.setAttemptLeases !== undefined
        ? overrides.setAttemptLeases(attemptId, leases)
        : baseStore.setAttemptLeases(attemptId, leases),
    setAttemptExecutionId: (attemptId, executionId) =>
      overrides.setAttemptExecutionId !== undefined
        ? overrides.setAttemptExecutionId(attemptId, executionId)
        : baseStore.setAttemptExecutionId(attemptId, executionId),
    suspendStepAttempt: (attemptId, wait) =>
      overrides.suspendStepAttempt !== undefined
        ? overrides.suspendStepAttempt(attemptId, wait)
        : baseStore.suspendStepAttempt(attemptId, wait),
    completeStepAttempt: (input) =>
      overrides.completeStepAttempt !== undefined
        ? overrides.completeStepAttempt(input)
        : baseStore.completeStepAttempt(input),
    transitionRun: (input) =>
      overrides.transitionRun !== undefined
        ? overrides.transitionRun(input)
        : baseStore.transitionRun(input),
    listSuspendedWaits: (kind, opts) =>
      overrides.listSuspendedWaits !== undefined
        ? overrides.listSuspendedWaits(kind, opts)
        : baseStore.listSuspendedWaits(kind, opts),
    findExpiredWaits: (now) =>
      overrides.findExpiredWaits !== undefined
        ? overrides.findExpiredWaits(now)
        : baseStore.findExpiredWaits(now),
    publishWorkflowOutput: (input) =>
      overrides.publishWorkflowOutput !== undefined
        ? overrides.publishWorkflowOutput(input)
        : baseStore.publishWorkflowOutput(input),
    findWorkflowOutput: (workflowId, key) =>
      overrides.findWorkflowOutput !== undefined
        ? overrides.findWorkflowOutput(workflowId, key)
        : baseStore.findWorkflowOutput(workflowId, key),
    openGate: (input) =>
      overrides.openGate !== undefined ? overrides.openGate(input) : baseStore.openGate(input),
    getGate: (gateId) =>
      overrides.getGate !== undefined ? overrides.getGate(gateId) : baseStore.getGate(gateId),
    listOpenGates: (filter) =>
      overrides.listOpenGates !== undefined
        ? overrides.listOpenGates(filter)
        : baseStore.listOpenGates(filter),
    resolveGate: (gateId, resolution) =>
      overrides.resolveGate !== undefined
        ? overrides.resolveGate(gateId, resolution)
        : baseStore.resolveGate(gateId, resolution),
    expireGate: (gateId) =>
      overrides.expireGate !== undefined
        ? overrides.expireGate(gateId)
        : baseStore.expireGate(gateId),
    cancelRunGates: (id) =>
      overrides.cancelRunGates !== undefined
        ? overrides.cancelRunGates(id)
        : baseStore.cancelRunGates(id),
    revertUnstartedAttempt: (runId, attemptId, decrementLoopStepId) =>
      overrides.revertUnstartedAttempt !== undefined
        ? overrides.revertUnstartedAttempt(runId, attemptId, decrementLoopStepId)
        : baseStore.revertUnstartedAttempt(runId, attemptId, decrementLoopStepId),
  };
}

function wrapAttemptAsRunningForComplete(
  baseStore: HubWorkflowStoreContract,
  attemptId: string,
): HubWorkflowStoreContract {
  let completed = false;
  return delegateWorkflowStore(baseStore, {
    loadRun: async (runId) => {
      const snapshot = await baseStore.loadRun(runId);
      if (snapshot === undefined || completed) return snapshot;
      const attempts = snapshot.attempts.slice();
      for (let idx = 0; idx < attempts.length; idx++) {
        const current = attempts[idx]!;
        if (current.id === attemptId) {
          attempts[idx] = { ...current, status: "running" };
        }
      }
      return { ...snapshot, attempts };
    },
    completeStepAttempt: async (input) => {
      const snapshot = await baseStore.completeStepAttempt(input);
      if (input.attemptId === attemptId) {
        completed = true;
      }
      return snapshot;
    },
  });
}

function asProjectConfiguration(
  configuration: Awaited<ReturnType<typeof parseCompiledHubConfig>>,
): CompiledProjectConfiguration {
  const environments: CompiledProjectConfiguration["environments"] = configuration.environments.map(
    (environment) => {
      if (environment.kind !== "daemon") return environment;
      if (environment.daemonId === undefined)
        throw new Error(`daemon environment ${environment.name} is not activated`);
      return {
        name: environment.name,
        kind: "daemon",
        daemon: environment.daemon,
        daemonId: environment.daemonId,
        cwd: environment.cwd,
        ...(environment.worktree === undefined ? {} : { worktree: environment.worktree }),
      };
    },
  );
  return { environments, triggers: configuration.triggers };
}

function readNativeWorkflowFromStateData(stateData: unknown): WorkflowIR | undefined {
  if (!isRecord(stateData)) return undefined;
  const ir = stateData["workflowIr"];
  if (!isRecord(ir) || typeof ir["id"] !== "string" || typeof ir["initial"] !== "string") {
    return undefined;
  }
  return validateWorkflowIR(toWorkflowJsonObject(ir));
}

function readExecutionOutput(result: unknown): Record<string, JsonValue> | undefined {
  if (!isRecord(result)) return undefined;
  const output = result["output"];
  if (isRecord(output)) return toHubJsonRecord(output);
  return undefined;
}

function readExecutionOutcome(result: unknown): string {
  const output = readExecutionOutput(result);
  if (output !== undefined && typeof output["outcome"] === "string") {
    return output["outcome"];
  }
  if (isRecord(result) && typeof result["outcome"] === "string") {
    return result["outcome"];
  }
  return "ok";
}

function truthy(value: unknown): boolean {
  return value !== false && value !== null && value !== undefined && value !== 0 && value !== "";
}

function terminalReactionState(run: TriggerRunRecord): JsonValue | null {
  if (run.outcome === "accepted") return run.reactionState;
  return null;
}

async function collectProviderMatches(
  providers: readonly TriggerProvider[],
  trigger: DurableProviderEvent,
): Promise<{
  matches: readonly TriggerProviderMatch[];
  dropReason: ProviderEventDropReasonCode;
}> {
  if (!isTriggerEventName(trigger.source))
    return { matches: [], dropReason: "no_trigger_for_source" };
  const matchingProviders = providers.filter((provider) =>
    provider.eventNames.some((name) => name === trigger.source),
  );
  const results = await Promise.all(matchingProviders.map((provider) => provider.match(trigger)));
  const matches = results.flatMap((result) => (typeof result === "string" ? [] : result));
  const reasons = results.filter(
    (result): result is ProviderEventDropReasonCode => typeof result === "string",
  );
  return {
    matches,
    dropReason:
      reasons.find((reason) => reason === "configuration_unavailable") ??
      reasons.find((reason) => reason === "trigger_filters_rejected") ??
      "no_trigger_for_source",
  };
}

function isTriggerEventName(value: string): value is TriggerEventName {
  return /^[^.]+\.[^.]+$/u.test(value);
}

export function createDurableWorkflowHandler(options: DurableWorkflowEngineOptions): {
  handler: TriggerHandler;
  engine: DurableWorkflowEngine;
} {
  const engine = new DurableWorkflowEngine(options);
  return { handler: (trigger) => engine.enqueue(trigger), engine };
}
