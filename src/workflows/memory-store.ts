import { randomUUID } from "node:crypto";
import type {
  AcceptWorkflowRunInput,
  AcceptWorkflowRunResult,
  ActiveAuthLease,
  BeginStepAttemptInput,
  CallWorkflowInput,
  CancelRunInput,
  CancelRunResult,
  FinishRunResult,
  GateSettlement,
  JsonObject,
  ListOpenGatesFilter,
  ListRunsFilter,
  OpenGateInput,
  PauseRunResult,
  ResumeRunResult,
  ResumeStepAttemptOptions,
  SetAttemptExecutionIdResult,
  SettleStepAttemptInput,
  SettleStepAttemptResult,
  StepAttemptRecord,
  StepAttemptStatus,
  StepLimitsIR,
  StepLimitWaitReason,
  StepWaitSpec,
  SuspendedWaitRecord,
  TransitionStateInput,
  TransitionStateResult,
  WorkflowGateRecord,
  WorkflowRunEnd,
  WorkflowRunSnapshot,
  WorkflowRunStatus,
} from "@getpaseo/workflows";
import { durableExecutionId } from "../daemons/lifecycle.js";
import {
  hubActionForFailedExecution,
  isTerminalTriggerRunStatus,
  type AcceptedTriggerRunRecord,
  type AgentExecutionRecord,
  type OrganizationTriggerRecord,
  type ProjectConfigurationRevisionRecord,
  type ProjectRecord,
  type TriggerRunRecord,
  type WorkflowStepRunRecord,
  type WorkflowWakeupRecord,
} from "../db/types.js";
import { nudgeMemoryWorkflowRun } from "../db/workflow-wakeups.js";
import type { HubWorkflowStoreContract, HubWorkflowStoreScope } from "./hub-store.js";
import { toHubJsonRecord, toWorkflowJsonObject } from "./json-bridge.js";
import { recordRuntime, runDeadlineAt, type RecordedRuntime } from "./run-deadline.js";
import { inputContext } from "./step-context.js";
import {
  decideLiveAdmission,
  paceWindowStart,
  placesFreed,
  resumeTime,
  UNLIMITED_ADMISSION,
  type StepUsage,
} from "./step-limits.js";
import {
  attemptVisit,
  withAttemptVisit,
  withoutAttemptVisit,
  type AttemptVisits,
} from "./step-visits.js";

export interface MemoryWorkflowStoreBacking {
  readonly triggerRuns: Map<string, TriggerRunRecord>;
  readonly triggerRunIdsByProviderEventReceipt?: Map<string, Map<string, Map<string, string>>>;
  readonly workflowStepRuns: Map<string, WorkflowStepRunRecord>;
  readonly workflowWakeups: Map<string, WorkflowWakeupRecord>;
  readonly workflowWaits?: Map<string, SuspendedWaitRecord>;
  readonly workflowGates?: Map<string, WorkflowGateRecord>;
  readonly agentExecutions?: Map<string, AgentExecutionRecord>;
  readonly organizationTriggers?: Map<string, OrganizationTriggerRecord>;
  readonly projects?: Map<string, ProjectRecord>;
  readonly configurationRevisions?: Map<string, ProjectConfigurationRevisionRecord>;
  readonly pendingV2Signals?: Map<
    string,
    import("@getpaseo/workflows").NormalizedIntegrationEvent[]
  >;
  readonly lastV2WaitPolls?: Map<string, Date>;
  readonly scope?: HubWorkflowStoreScope;
  readonly now?: () => Date;
}

interface StoredStateData extends RecordedRuntime {
  workflowId?: string;
  event?: ReturnType<typeof serializeEvent>;
  lastGate?: WorkflowRunSnapshot["lastGate"];
  pendingEnd?: WorkflowRunEnd;
  terminalReason?: string;
  terminalOutputs?: JsonObject;
  updatedAt?: string;
  /** Loop visit number for step attempts whose logical visit differs from `workflow_step_runs.attempt`. */
  attemptVisits?: AttemptVisits;
}

interface ResolvedMemoryTargetScope {
  readonly organizationId: string;
  readonly projectId: string;
  readonly configurationRevisionId: string;
  readonly runtime: RecordedRuntime;
  readonly providerEventReceiptId?: string;
  readonly triggerContext?: unknown;
  readonly outputContext?: unknown;
  readonly conversation?: HubWorkflowStoreScope["conversation"];
}

function serializeEvent(event: NonNullable<AcceptWorkflowRunInput["event"]>) {
  return {
    id: event.id,
    type: event.type,
    ...(event.connection === undefined ? {} : { connection: event.connection }),
    ...(event.actor === undefined ? {} : { actor: structuredClone(event.actor) }),
    payload: structuredClone(event.payload),
    ...(event.prompt === undefined ? {} : { prompt: event.prompt }),
    occurredAt: event.occurredAt.toISOString(),
  };
}

function deserializeEvent(
  serialized: StoredStateData["event"],
): WorkflowRunSnapshot["event"] | undefined {
  if (serialized === undefined) return undefined;
  return {
    id: serialized.id,
    type: serialized.type,
    ...(serialized.connection === undefined ? {} : { connection: serialized.connection }),
    ...(serialized.actor === undefined ? {} : { actor: structuredClone(serialized.actor) }),
    payload: structuredClone(serialized.payload),
    ...(serialized.prompt === undefined ? {} : { prompt: serialized.prompt }),
    occurredAt: new Date(serialized.occurredAt),
  };
}

function mapRunStatusToWorkflow(status: AcceptedTriggerRunRecord["status"]): WorkflowRunStatus {
  if (status === "timed_out") return "failed";
  return status;
}

function mapWorkflowStatusToDb(status: WorkflowRunStatus): AcceptedTriggerRunRecord["status"] {
  return status;
}

function mapStepStatusToAttempt(status: WorkflowStepRunRecord["status"]): StepAttemptStatus {
  if (status === "succeeded") return "completed";
  if (status === "pending") return "running";
  if (status === "skipped") return "cancelled";
  return status;
}

function mapAttemptStatusToDb(
  status: SettleStepAttemptInput["attempt"]["status"],
): WorkflowStepRunRecord["status"] {
  if (status === "completed") return "succeeded";
  return status;
}

function isTerminalWorkflowStatus(status: WorkflowRunStatus): boolean {
  return (
    status === "succeeded" || status === "failed" || status === "skipped" || status === "cancelled"
  );
}

function isActiveWorkflowStatus(status: WorkflowRunStatus): boolean {
  return status === "running" || status === "waiting" || status === "paused";
}

function readStateData(run: AcceptedTriggerRunRecord): StoredStateData {
  return structuredClone((run.stateData ?? {}) as StoredStateData);
}

function stepExecutionId(step: WorkflowStepRunRecord): string {
  return step.executionId ?? step.agentExecutionId ?? step.id;
}

/** Whose runs share a step's limits: every revision of one workflow in one project. */
type LimitedWorkflow = Pick<
  AcceptedTriggerRunRecord,
  "organizationId" | "projectId" | "configuredTriggerName"
>;

function sharesStepLimits(
  run: TriggerRunRecord,
  workflow: LimitedWorkflow,
): run is AcceptedTriggerRunRecord {
  return (
    run.outcome === "accepted" &&
    run.workflowVersion === 2 &&
    run.organizationId === workflow.organizationId &&
    run.projectId === workflow.projectId &&
    run.configuredTriggerName === workflow.configuredTriggerName
  );
}

/**
 * In-memory 20-method atomic `WorkflowStore` backed by `MemoryDatabase`'s maps, strictly parity-aligned
 * with `HubWorkflowStore` and scoped to `workflowVersion === 2` runs.
 */
export class MemoryWorkflowStore implements HubWorkflowStoreContract {
  readonly enforcesStepLimits = true as const;
  readonly supportsStepRetry = true as const;

  private readonly waitsByAttempt: Map<string, SuspendedWaitRecord>;
  private readonly gates: Map<string, WorkflowGateRecord>;
  private readonly scope: HubWorkflowStoreScope;

  constructor(private readonly backing: MemoryWorkflowStoreBacking) {
    this.waitsByAttempt = backing.workflowWaits ?? new Map<string, SuspendedWaitRecord>();
    this.gates = backing.workflowGates ?? new Map<string, WorkflowGateRecord>();
    this.scope = backing.scope ?? {};
  }

  async acceptRun(input: AcceptWorkflowRunInput): Promise<AcceptWorkflowRunResult> {
    const acceptanceScope = this.resolveAcceptanceScope();
    if (this.scope.defaultReceiptId !== undefined) {
      const existingByReceipt = this.findRunByReceipt(
        this.scope.defaultReceiptId,
        acceptanceScope.projectId,
        input.workflowId,
      );
      if (existingByReceipt !== undefined) {
        return { action: "kept", run: this.toSnapshot(existingByReceipt) };
      }
    }
    return this.acceptRunWithScope(input, acceptanceScope);
  }

  async loadRun(runId: string): Promise<WorkflowRunSnapshot | undefined> {
    const run = this.backing.triggerRuns.get(runId);
    if (run === undefined || run.outcome !== "accepted" || !this.runMatchesOrgScope(run)) {
      return undefined;
    }
    return this.toSnapshot(run);
  }

  async listRuns(filter?: ListRunsFilter): Promise<readonly WorkflowRunSnapshot[]> {
    let statuses: readonly WorkflowRunStatus[] | undefined;
    if (filter?.status !== undefined) {
      statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
    }
    const results: WorkflowRunSnapshot[] = [];
    for (const run of this.listAcceptedRuns()) {
      const snapshot = this.toSnapshot(run);
      if (filter?.workflowId !== undefined && snapshot.workflowId !== filter.workflowId) continue;
      if (filter?.key !== undefined && snapshot.key !== filter.key) continue;
      if (statuses !== undefined && !statuses.includes(snapshot.status)) continue;
      results.push(snapshot);
    }
    return results.sort(
      (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id),
    );
  }

  async pauseRun(runId: string, now: Date): Promise<PauseRunResult | undefined> {
    const run = this.findOrgScopedRun(runId);
    if (run === undefined || (run.status !== "running" && run.status !== "waiting")) {
      return undefined;
    }
    const running = this.listStepsForRun(run.id).filter((step) => step.status === "running");
    const cancelledExecutions: string[] = [];
    for (const step of running) {
      cancelledExecutions.push(stepExecutionId(step));
      this.backing.workflowStepRuns.set(step.id, {
        ...step,
        status: "cancelled",
        failureReason: "paused",
        completedAt: now,
      });
    }
    const state = readStateData(run);
    state.updatedAt = now.toISOString();
    const paused: AcceptedTriggerRunRecord = {
      ...run,
      status: "paused",
      stateData: toHubJsonRecord(state),
    };
    this.backing.triggerRuns.set(run.id, paused);
    for (const step of running) {
      this.wakeNextInLine(run, step.stepId, placesFreed(), now);
    }
    return { run: this.toSnapshot(paused), cancelledExecutions };
  }

  async resumeRun(runId: string, now: Date): Promise<ResumeRunResult | undefined> {
    const run = this.findOrgScopedRun(runId);
    if (run === undefined || run.status !== "paused") {
      return undefined;
    }
    const state = readStateData(run);
    if (state.pendingEnd !== undefined) {
      const finished = this.endRunInternal(run, state.pendingEnd, now);
      return { action: "ended", finished };
    }
    const hasWaitingCurrent = this.listStepsForRun(run.id).some(
      (step) => step.stepId === run.currentState && step.status === "waiting",
    );
    state.updatedAt = now.toISOString();
    const resumed: AcceptedTriggerRunRecord = {
      ...run,
      status: hasWaitingCurrent ? "waiting" : "running",
      stateData: toHubJsonRecord(state),
    };
    this.backing.triggerRuns.set(run.id, resumed);
    return { action: "resumed", run: this.toSnapshot(resumed) };
  }

  async cancelRun(input: CancelRunInput): Promise<CancelRunResult | undefined> {
    const run = this.findOrgScopedRun(input.runId);
    if (run === undefined || isTerminalTriggerRunStatus(run.status)) {
      return undefined;
    }
    const { cancelledExecutions, runningStepIds } = this.cancelLiveAttemptsInternal(
      run.id,
      input.reason,
      input.now,
    );
    const finished = this.endRunInternal(
      run,
      { status: "cancelled", terminalReason: input.reason },
      input.now,
    );
    for (const stepId of runningStepIds) {
      this.wakeNextInLine(run, stepId, placesFreed(), input.now);
    }
    return { ...finished, cancelledExecutions };
  }

  async transitionState(input: TransitionStateInput): Promise<TransitionStateResult | undefined> {
    const run = this.findOrgScopedRun(input.runId);
    if (
      run === undefined ||
      isTerminalTriggerRunStatus(run.status) ||
      !input.expectedStatus.includes(mapRunStatusToWorkflow(run.status))
    ) {
      return undefined;
    }
    if (input.expectedState !== undefined && run.currentState !== input.expectedState) {
      return undefined;
    }
    if (input.next.kind === "continue") {
      const state = readStateData(run);
      delete state.pendingEnd;
      state.updatedAt = input.now.toISOString();
      const updated: AcceptedTriggerRunRecord = {
        ...run,
        status: run.status === "paused" ? "paused" : "running",
        currentState: input.next.stateId,
        stateData: toHubJsonRecord(state),
      };
      this.backing.triggerRuns.set(run.id, updated);
      return { run: this.toSnapshot(updated), cancelledExecutions: [] };
    }
    const reason = input.next.end.terminalReason ?? input.next.end.status;
    const { cancelledExecutions, runningStepIds } = this.cancelLiveAttemptsInternal(
      run.id,
      reason,
      input.now,
    );
    const ended = this.endRunInternal(run, input.next.end, input.now);
    for (const stepId of runningStepIds) {
      this.wakeNextInLine(run, stepId, placesFreed(), input.now);
    }
    return { run: ended.run, ended, cancelledExecutions };
  }

  async beginStepAttempt(input: BeginStepAttemptInput): Promise<StepAttemptRecord> {
    const run = this.requireOrgScopedRun(input.runId);
    if (run.status !== "running" && run.status !== "waiting") {
      const state = readStateData(run);
      return {
        id: randomUUID(),
        runId: run.id,
        stepId: input.stepId,
        attempt: run.loopCounts[input.stepId] ?? 0,
        executionId: randomUUID(),
        status: "cancelled",
        error: state.terminalReason ?? run.failureReason ?? mapRunStatusToWorkflow(run.status),
        activeLeases: [],
        startedAt: new Date(input.now.getTime()),
        finishedAt: new Date(input.now.getTime()),
      };
    }
    const runSteps = this.listStepsForRun(input.runId);
    const existingActive = runSteps.find(
      (step) =>
        step.stepId === input.stepId && (step.status === "running" || step.status === "waiting"),
    );
    if (existingActive !== undefined) {
      throw new Error(
        `step "${input.stepId}" already has an active attempt on run "${input.runId}"`,
      );
    }
    const { step: saved, dbAttempt } = this.insertWaitingAttempt(run, input.stepId);
    const state = readStateData(run);
    const loops = { ...run.loopCounts };
    const visit = (loops[input.stepId] ?? 0) + 1;
    loops[input.stepId] = visit;
    const nextVisits = withAttemptVisit(state.attemptVisits, saved.id, visit, dbAttempt);
    if (nextVisits !== undefined) {
      state.attemptVisits = nextVisits;
    }
    state.updatedAt = input.now.toISOString();
    const counted: AcceptedTriggerRunRecord = {
      ...run,
      loopCounts: loops,
      stateData: toHubJsonRecord(state),
    };
    this.backing.triggerRuns.set(run.id, counted);
    return this.admitAttempt(counted, saved, input.limits, input.now);
  }

  async setAttemptLeases(attemptId: string, leases: readonly ActiveAuthLease[]): Promise<void> {
    const step = this.backing.workflowStepRuns.get(attemptId);
    if (step === undefined || !this.runIdMatchesOrgScope(step.triggerRunId)) return;
    this.backing.workflowStepRuns.set(attemptId, {
      ...step,
      activeLeases: structuredClone(leases),
    });
  }

  async setAttemptExecutionId(
    attemptId: string,
    executionId: string,
  ): Promise<SetAttemptExecutionIdResult> {
    const step = this.backing.workflowStepRuns.get(attemptId);
    if (step === undefined || !this.runIdMatchesOrgScope(step.triggerRunId)) {
      return { active: false, reason: "cancelled" };
    }
    if (step.status === "succeeded" || step.status === "failed" || step.status === "timed_out") {
      return { active: true };
    }
    if (
      (step.status === "running" || step.status === "cancelled") &&
      step.executionId !== executionId
    ) {
      this.backing.workflowStepRuns.set(attemptId, {
        ...step,
        executionId,
      });
    }
    const run = this.findOrgScopedRun(step.triggerRunId);
    if (step.status === "running" && run?.status === "running") {
      return { active: true };
    }
    return {
      active: false,
      reason:
        step.failureReason ??
        (run === undefined
          ? undefined
          : (readStateData(run).terminalReason ??
            run.failureReason ??
            mapRunStatusToWorkflow(run.status))) ??
        "cancelled",
    };
  }

  async suspendStepAttempt(
    attemptId: string,
    wait: StepWaitSpec,
    now: Date,
  ): Promise<StepAttemptRecord | undefined> {
    const active = this.findActiveAttempt(attemptId);
    if (active === undefined || active.step.status !== "running") return undefined;
    const { run, step } = active;
    const parked = this.parkAttempt(run, step, wait, now);
    this.wakeNextInLine(run, step.stepId, placesFreed(wait), now);
    return parked;
  }

  async resumeStepAttempt(
    attemptId: string,
    options: ResumeStepAttemptOptions = {},
  ): Promise<StepAttemptRecord | undefined> {
    const active = this.findActiveAttempt(attemptId);
    if (active === undefined || active.step.status !== "waiting") return undefined;
    const now = resumeTime(options);
    return this.admitAttempt(active.run, active.step, options.limits, now);
  }

  async callWorkflow(input: CallWorkflowInput): Promise<AcceptWorkflowRunResult | undefined> {
    const callerRun = this.findOrgScopedRun(input.runId);
    if (
      callerRun === undefined ||
      (callerRun.status !== "running" && callerRun.status !== "waiting")
    ) {
      return undefined;
    }
    const callerStep = this.backing.workflowStepRuns.get(input.attemptId);
    if (
      callerStep === undefined ||
      callerStep.triggerRunId !== callerRun.id ||
      callerStep.status !== "running"
    ) {
      return undefined;
    }

    const targetScope = this.resolveCalleeScope(callerRun, callerStep, input.target);
    const accepted = this.acceptRunWithScope(input.target, targetScope);
    const wait: StepWaitSpec = {
      kind: "workflow",
      workflowId: input.target.workflowId,
      targetRunId: accepted.run.id,
      ...(input.wakeAt === undefined ? {} : { wakeAt: input.wakeAt }),
    };
    this.parkAttempt(callerRun, callerStep, wait, input.target.now);
    this.wakeNextInLine(callerRun, callerStep.stepId, placesFreed(wait), input.target.now);

    if (accepted.action === "started" || accepted.action === "replaced") {
      nudgeMemoryWorkflowRun(this.backing.workflowWakeups, accepted.run.id, input.target.now);
    }
    if (accepted.action === "kept" && isTerminalWorkflowStatus(accepted.run.status)) {
      nudgeMemoryWorkflowRun(this.backing.workflowWakeups, callerRun.id, input.target.now);
    }
    return accepted;
  }

  async settleStepAttempt(
    input: SettleStepAttemptInput,
  ): Promise<SettleStepAttemptResult | undefined> {
    const target = this.findSettleableTarget(input);
    if (target === undefined) return undefined;

    const { run, step, settledGate, resolvedLastGate } = target;
    this.recordSettledAttemptInternal(run, step, input.attempt, input.now);

    const state = readStateData(run);
    state.updatedAt = input.now.toISOString();
    if (resolvedLastGate !== undefined) {
      state.lastGate = structuredClone(resolvedLastGate);
    }
    return this.applySettlementNextInternal(run, step, state, input.next, input.now, settledGate);
  }

  private findSettleableTarget(input: SettleStepAttemptInput):
    | {
        run: AcceptedTriggerRunRecord;
        step: WorkflowStepRunRecord;
        settledGate?: WorkflowGateRecord;
        resolvedLastGate?: StoredStateData["lastGate"];
      }
    | undefined {
    const run = this.findOrgScopedRun(input.runId);
    const allowPaused = input.allowPaused ?? true;
    const statusOk =
      run !== undefined &&
      (run.status === "running" ||
        run.status === "waiting" ||
        (run.status === "paused" && allowPaused));
    if (!statusOk) return undefined;

    const step = this.backing.workflowStepRuns.get(input.attemptId);
    if (
      step === undefined ||
      step.triggerRunId !== run.id ||
      (step.status !== "running" && step.status !== "waiting")
    ) {
      return undefined;
    }
    if (input.expectedTargetRunId !== undefined) {
      const wait = this.waitsByAttempt.get(step.id)?.wait;
      if (
        step.status !== "waiting" ||
        wait?.kind !== "workflow" ||
        wait.targetRunId !== input.expectedTargetRunId
      ) {
        return undefined;
      }
    }
    if (input.gate === undefined) {
      return { run, step };
    }
    const applied = this.applyGateSettlementInternal(run.id, step.id, input.gate);
    if (applied === undefined) return undefined;
    return {
      run,
      step,
      settledGate: applied.gate,
      ...(applied.lastGate === undefined ? {} : { resolvedLastGate: applied.lastGate }),
    };
  }

  private recordSettledAttemptInternal(
    run: AcceptedTriggerRunRecord,
    step: WorkflowStepRunRecord,
    attempt: SettleStepAttemptInput["attempt"],
    now: Date,
  ): void {
    const wasRunning = step.status === "running";
    const updatedStep: WorkflowStepRunRecord = {
      ...step,
      status: mapAttemptStatusToDb(attempt.status),
      outcome: attempt.status === "completed" ? attempt.outcome : null,
      output:
        attempt.status === "completed" && attempt.output !== undefined
          ? structuredClone(attempt.output)
          : null,
      failureReason:
        attempt.status === "failed" || attempt.status === "cancelled"
          ? (attempt.error ?? null)
          : null,
      completedAt: now,
    };
    this.backing.workflowStepRuns.set(step.id, updatedStep);
    this.waitsByAttempt.delete(step.id);
    if (wasRunning) {
      this.wakeNextInLine(run, step.stepId, placesFreed(), now);
    }
  }

  private applySettlementNextInternal(
    run: AcceptedTriggerRunRecord,
    step: WorkflowStepRunRecord,
    state: StoredStateData,
    next: SettleStepAttemptInput["next"],
    now: Date,
    settledGate: WorkflowGateRecord | undefined,
  ): SettleStepAttemptResult {
    const gatePart = settledGate === undefined ? {} : { gate: settledGate };
    if (next.kind === "none") {
      const updatedRun: AcceptedTriggerRunRecord = { ...run, stateData: toHubJsonRecord(state) };
      this.backing.triggerRuns.set(run.id, updatedRun);
      return { run: this.toSnapshot(updatedRun), ...gatePart };
    }
    if (next.kind === "retry") {
      const visit = attemptVisit(run.stateData, step.id, step.attempt);
      const { step: retryStep, dbAttempt } = this.insertWaitingAttempt(run, step.stepId);
      const nextVisits = withAttemptVisit(state.attemptVisits, retryStep.id, visit, dbAttempt);
      if (nextVisits !== undefined) {
        state.attemptVisits = nextVisits;
      }
      this.waitsByAttempt.set(retryStep.id, {
        runId: run.id,
        attemptId: retryStep.id,
        stepId: retryStep.stepId,
        wait: structuredClone(next.wait),
      });
      const updatedRun: AcceptedTriggerRunRecord = {
        ...run,
        status: run.status === "paused" ? "paused" : "waiting",
        currentState: step.stepId,
        stateData: toHubJsonRecord(state),
      };
      this.backing.triggerRuns.set(run.id, updatedRun);
      return { run: this.toSnapshot(updatedRun), ...gatePart };
    }
    if (next.kind === "continue") {
      delete state.pendingEnd;
      const updatedRun: AcceptedTriggerRunRecord = {
        ...run,
        status: run.status === "paused" ? "paused" : "running",
        currentState: next.stateId,
        stateData: toHubJsonRecord(state),
      };
      this.backing.triggerRuns.set(run.id, updatedRun);
      return { run: this.toSnapshot(updatedRun), ...gatePart };
    }
    if (run.status === "paused") {
      state.pendingEnd = structuredClone(next.end);
      const updatedRun: AcceptedTriggerRunRecord = { ...run, stateData: toHubJsonRecord(state) };
      this.backing.triggerRuns.set(run.id, updatedRun);
      return { run: this.toSnapshot(updatedRun), ...gatePart };
    }
    const ended = this.endRunInternal({ ...run, stateData: toHubJsonRecord(state) }, next.end, now);
    return { run: ended.run, ended, ...gatePart };
  }

  async listSuspendedWaits(
    kind?: StepWaitSpec["kind"],
    options?: { readonly includePaused?: boolean },
  ): Promise<readonly SuspendedWaitRecord[]> {
    const includePaused = options?.includePaused ?? false;
    const results: SuspendedWaitRecord[] = [];
    for (const record of this.waitsByAttempt.values()) {
      const run = this.backing.triggerRuns.get(record.runId);
      if (run === undefined || run.outcome !== "accepted" || !this.runMatchesScope(run)) continue;
      if (!includePaused && run.status !== "waiting") continue;
      if (includePaused && run.status !== "waiting" && run.status !== "paused") continue;
      if (kind !== undefined && record.wait.kind !== kind) continue;
      results.push(structuredClone(record));
    }
    return results;
  }

  async findExpiredWaits(now: Date): Promise<readonly SuspendedWaitRecord[]> {
    const results: SuspendedWaitRecord[] = [];
    for (const record of this.waitsByAttempt.values()) {
      const run = this.backing.triggerRuns.get(record.runId);
      if (
        run === undefined ||
        run.outcome !== "accepted" ||
        run.status !== "waiting" ||
        !this.runMatchesScope(run) ||
        (this.scope.configurationRevisionId !== undefined &&
          run.configurationRevisionId !== this.scope.configurationRevisionId)
      ) {
        continue;
      }
      if (record.wait.wakeAt !== undefined && record.wait.wakeAt.getTime() <= now.getTime()) {
        results.push(structuredClone(record));
      }
    }
    return results;
  }

  async findNextStepLimitWait(
    workflowId: string,
    stepId: string,
    reasons: readonly StepLimitWaitReason[],
  ): Promise<SuspendedWaitRecord | undefined> {
    const { organizationId, projectId } = this.scope;
    if (organizationId === undefined || projectId === undefined) {
      throw new Error(
        "MemoryWorkflowStore requires organizationId and projectId scope to find a step limit wait",
      );
    }
    const workflow = { organizationId, projectId, configuredTriggerName: workflowId };
    const found = this.findStepLimitWaitRecord(workflow, stepId, reasons);
    return found === undefined ? undefined : structuredClone(found);
  }

  async openGate(input: OpenGateInput): Promise<WorkflowGateRecord | undefined> {
    const run = this.findOrgScopedRun(input.runId);
    if (run === undefined || (run.status !== "running" && run.status !== "waiting")) {
      return undefined;
    }
    const step = this.backing.workflowStepRuns.get(input.attemptId);
    if (step === undefined || step.triggerRunId !== run.id || step.status !== "running") {
      return undefined;
    }
    const record: WorkflowGateRecord = {
      id: randomUUID(),
      runId: input.runId,
      workflowId: input.workflowId,
      stepId: input.stepId,
      attemptId: input.attemptId,
      title: input.title,
      ...(input.summary === undefined ? {} : { summary: input.summary }),
      ...(input.recommended === undefined ? {} : { recommended: input.recommended }),
      choices: structuredClone(input.choices),
      status: "open",
      openedAt: input.openedAt,
      ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
    };
    this.gates.set(record.id, record);
    const wait: StepWaitSpec = {
      kind: "gate",
      gateId: record.id,
      ...(record.expiresAt === undefined ? {} : { wakeAt: record.expiresAt }),
    };
    this.parkAttempt(run, step, wait, input.openedAt);
    this.wakeNextInLine(run, step.stepId, placesFreed(wait), input.openedAt);
    return structuredClone(record);
  }

  async getGate(gateId: string): Promise<WorkflowGateRecord | undefined> {
    const gate = this.gates.get(gateId);
    if (gate === undefined || !this.runIdMatchesOrgScope(gate.runId)) return undefined;
    return structuredClone(gate);
  }

  async listOpenGates(filter?: ListOpenGatesFilter): Promise<readonly WorkflowGateRecord[]> {
    const results: WorkflowGateRecord[] = [];
    for (const gate of this.gates.values()) {
      if (gate.status !== "open" || !this.runIdMatchesScope(gate.runId)) continue;
      if (filter?.workflowId !== undefined && gate.workflowId !== filter.workflowId) continue;
      if (filter?.runId !== undefined && gate.runId !== filter.runId) continue;
      results.push(structuredClone(gate));
    }
    return results.sort((a, b) => a.openedAt.getTime() - b.openedAt.getTime());
  }

  async revertUnstartedAttempt(
    runId: string,
    attemptId: string,
    decrementLoopStepId?: string,
  ): Promise<void> {
    const run = this.requireOrgScopedRun(runId);
    const step = this.backing.workflowStepRuns.get(attemptId);
    if (
      step === undefined ||
      step.triggerRunId !== runId ||
      step.status !== "running" ||
      step.agentExecutionId !== null
    ) {
      return;
    }
    this.waitsByAttempt.delete(attemptId);
    this.backing.workflowStepRuns.delete(attemptId);
    const state = readStateData(run);
    const removedVisit = withoutAttemptVisit(state.attemptVisits, attemptId);
    if (decrementLoopStepId !== undefined || removedVisit.changed) {
      const nextLoops = { ...run.loopCounts };
      if (decrementLoopStepId !== undefined) {
        const prevCount = nextLoops[decrementLoopStepId] ?? 0;
        if (prevCount <= 1) {
          delete nextLoops[decrementLoopStepId];
        } else {
          nextLoops[decrementLoopStepId] = prevCount - 1;
        }
      }
      if (removedVisit.changed) {
        if (removedVisit.attemptVisits === undefined) {
          delete state.attemptVisits;
        } else {
          state.attemptVisits = removedVisit.attemptVisits;
        }
        this.backing.triggerRuns.set(runId, {
          ...run,
          loopCounts: nextLoops,
          stateData: toHubJsonRecord(state),
        });
      } else {
        this.backing.triggerRuns.set(runId, { ...run, loopCounts: nextLoops });
      }
    }
  }

  private acceptRunWithScope(
    input: AcceptWorkflowRunInput,
    scope: ResolvedMemoryTargetScope,
  ): AcceptWorkflowRunResult {
    const now = input.now;
    if (input.key !== undefined) {
      const active = this.findActiveRunForKey(scope.projectId, input.key);
      if (active !== undefined) {
        if (input.onConflict.active === "keep") {
          return { action: "kept", run: this.toSnapshot(active) };
        }
        if (input.onConflict.active === "queue") {
          const queued = this.insertAcceptedRun(input, scope, "queued", now);
          return { action: "queued", run: this.toSnapshot(queued) };
        }
        const { cancelledRun, cancelledExecutions } = this.supersedeRunInternal(active, now);
        const started = this.insertAcceptedRun(input, scope, "running", now);
        for (const [attemptId, record] of this.waitsByAttempt.entries()) {
          if (record.wait.kind === "workflow" && record.wait.targetRunId === active.id) {
            this.waitsByAttempt.set(attemptId, {
              ...record,
              wait: { ...record.wait, targetRunId: started.id },
            });
          }
        }
        nudgeMemoryWorkflowRun(this.backing.workflowWakeups, started.id, now);
        return {
          action: "replaced",
          run: this.toSnapshot(started),
          cancelledRun,
          cancelledExecutions,
        };
      }

      if (input.onConflict.success === "keep") {
        const lastFinished = this.findLastFinishedRunForKey(scope.projectId, input.key);
        if (lastFinished?.status === "succeeded") {
          return { action: "kept", run: this.toSnapshot(lastFinished) };
        }
      }
    }

    const started = this.insertAcceptedRun(input, scope, "running", now);
    return { action: "started", run: this.toSnapshot(started) };
  }

  private supersedeRunInternal(
    run: AcceptedTriggerRunRecord,
    now: Date,
  ): { cancelledRun: WorkflowRunSnapshot; cancelledExecutions: readonly string[] } {
    const reason = "superseded_by_new_run";
    const { cancelledExecutions, runningStepIds, runningAgentExecutionIds } =
      this.cancelLiveAttemptsInternal(run.id, reason, now);
    this.persistPendingAgentStopsInternal(runningAgentExecutionIds, reason, now);
    for (const [attemptId, wait] of this.waitsByAttempt.entries()) {
      if (wait.runId === run.id) {
        this.waitsByAttempt.delete(attemptId);
      }
    }
    this.cancelOpenGatesInternal(run.id);
    this.backing.workflowWakeups.delete(run.id);
    this.clearSignalsForRun(run.id);
    const state = readStateData(run);
    state.terminalReason = reason;
    state.updatedAt = now.toISOString();
    delete state.pendingEnd;
    const cancelled: AcceptedTriggerRunRecord = {
      ...run,
      status: "cancelled",
      finishOutcome: null,
      failureReason: reason,
      stateData: toHubJsonRecord(state),
      completedAt: now,
    };
    this.backing.triggerRuns.set(run.id, cancelled);
    for (const stepId of runningStepIds) {
      this.wakeNextInLine(run, stepId, placesFreed(), now);
    }
    return { cancelledRun: this.toSnapshot(cancelled), cancelledExecutions };
  }

  private persistPendingAgentStopsInternal(
    agentExecutionIds: readonly string[],
    reason: string,
    now: Date,
  ): void {
    const executions = this.backing.agentExecutions;
    if (executions === undefined) return;
    for (const id of agentExecutionIds) {
      const exec = executions.get(id);
      if (exec === undefined || (exec.status !== "spawning" && exec.status !== "running")) continue;
      const hubAction = hubActionForFailedExecution(exec);
      executions.set(id, {
        ...exec,
        status: "failed",
        completedAt: exec.completedAt ?? now,
        result: exec.result ?? { status: "failed", reason },
        hubAction,
        hubActionCompletedAt: hubAction === null ? now : null,
      });
    }
  }

  private cancelLiveAttemptsInternal(
    runId: string,
    reason: string,
    now: Date,
  ): {
    cancelledExecutions: readonly string[];
    runningStepIds: readonly string[];
    runningAgentExecutionIds: readonly string[];
  } {
    const steps = this.listStepsForRun(runId);
    const cancelledExecutions: string[] = [];
    const runningStepIds: string[] = [];
    const runningAgentExecutionIds: string[] = [];
    for (const step of steps) {
      if (step.status === "running") {
        cancelledExecutions.push(stepExecutionId(step));
        runningStepIds.push(step.stepId);
        if (step.agentExecutionId !== null) {
          runningAgentExecutionIds.push(step.agentExecutionId);
        }
      }
      if (step.status === "running" || step.status === "waiting" || step.status === "pending") {
        this.backing.workflowStepRuns.set(step.id, {
          ...step,
          status: "cancelled",
          failureReason: reason,
          completedAt: now,
        });
        this.waitsByAttempt.delete(step.id);
      }
    }
    return { cancelledExecutions, runningStepIds, runningAgentExecutionIds };
  }

  private cancelOpenGatesInternal(runId: string): void {
    for (const [gateId, gate] of this.gates.entries()) {
      if (gate.runId === runId && gate.status === "open") {
        this.gates.set(gateId, { ...gate, status: "cancelled" });
      }
    }
  }

  private endRunInternal(
    run: AcceptedTriggerRunRecord,
    end: WorkflowRunEnd,
    now: Date,
  ): FinishRunResult {
    this.cancelOpenGatesInternal(run.id);
    const updated = this.writeEndedRunRecord(run, end, now);
    this.clearRunRuntimeArtifacts(run.id);

    const waitingCallers = this.wakeWaitingCallersInternal(run.id, now);
    const promotedRun = this.promoteQueuedRunInternal(updated, now);
    if (promotedRun !== undefined) {
      nudgeMemoryWorkflowRun(this.backing.workflowWakeups, promotedRun.id, now);
    }

    return {
      run: this.toSnapshot(updated),
      waitingCallers,
      ...(promotedRun === undefined ? {} : { promotedRun }),
    };
  }

  private writeEndedRunRecord(
    run: AcceptedTriggerRunRecord,
    end: WorkflowRunEnd,
    now: Date,
  ): AcceptedTriggerRunRecord {
    const state = readStateData(run);
    state.updatedAt = now.toISOString();
    delete state.pendingEnd;
    if (end.terminalReason !== undefined) state.terminalReason = end.terminalReason;
    if (end.terminalOutputs !== undefined)
      state.terminalOutputs = structuredClone(end.terminalOutputs);

    const dbStatus = mapWorkflowStatusToDb(end.status);
    const notifyTerminal =
      dbStatus !== "skipped" &&
      (dbStatus !== "cancelled" || end.terminalReason === "whole_run_timeout");
    const finishOutcome =
      end.status === "succeeded" || end.status === "skipped" ? end.finishOutcome : null;

    const updated: AcceptedTriggerRunRecord = {
      ...run,
      status: dbStatus,
      finishOutcome,
      failureReason: end.terminalReason ?? run.failureReason,
      stateData: toHubJsonRecord(state),
      completedAt: now,
      terminalNotificationPendingAt: notifyTerminal
        ? (run.terminalNotificationPendingAt ?? now)
        : run.terminalNotificationPendingAt,
      terminalNotificationLeaseExpiresAt: notifyTerminal
        ? null
        : run.terminalNotificationLeaseExpiresAt,
    };
    this.backing.triggerRuns.set(run.id, updated);
    return updated;
  }

  private clearRunRuntimeArtifacts(runId: string): void {
    this.backing.workflowWakeups.delete(runId);
    this.clearSignalsForRun(runId);
    for (const [attemptId, wait] of this.waitsByAttempt.entries()) {
      if (wait.runId === runId) {
        this.waitsByAttempt.delete(attemptId);
      }
    }
  }

  private wakeWaitingCallersInternal(targetRunId: string, now: Date): SuspendedWaitRecord[] {
    const waitingCallers: SuspendedWaitRecord[] = [];
    for (const record of this.waitsByAttempt.values()) {
      if (record.wait.kind !== "workflow" || record.wait.targetRunId !== targetRunId) continue;
      const callerRun = this.backing.triggerRuns.get(record.runId);
      const callerStep = this.backing.workflowStepRuns.get(record.attemptId);
      if (
        callerRun?.outcome === "accepted" &&
        callerRun.status === "waiting" &&
        callerStep?.status === "waiting"
      ) {
        waitingCallers.push(structuredClone(record));
        nudgeMemoryWorkflowRun(this.backing.workflowWakeups, callerRun.id, now);
      }
    }
    return waitingCallers;
  }

  private promoteQueuedRunInternal(
    endedRun: AcceptedTriggerRunRecord,
    now: Date,
  ): WorkflowRunSnapshot | undefined {
    if (endedRun.subjectKey === null) return undefined;
    if (this.findActiveRunForKey(endedRun.projectId, endedRun.subjectKey) !== undefined) {
      return undefined;
    }
    const next = this.runsOfKey(endedRun.projectId, endedRun.subjectKey)
      .filter((candidate) => candidate.status === "queued")
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))[0];
    if (next === undefined) return undefined;
    const state = readStateData(next);
    state.updatedAt = now.toISOString();
    const promoted: AcceptedTriggerRunRecord = {
      ...next,
      status: "running",
      deadlineAt: runDeadlineAt(state, now),
      stateData: toHubJsonRecord(state),
    };
    this.backing.triggerRuns.set(next.id, promoted);
    return this.toSnapshot(promoted);
  }

  private applyGateSettlementInternal(
    runId: string,
    attemptId: string,
    settlement: GateSettlement,
  ): { gate: WorkflowGateRecord; lastGate?: StoredStateData["lastGate"] } | undefined {
    const gate = this.gates.get(settlement.gateId);
    if (
      gate === undefined ||
      gate.status !== "open" ||
      gate.runId !== runId ||
      gate.attemptId !== attemptId
    ) {
      return undefined;
    }
    if (settlement.status === "resolved") {
      const { resolution } = settlement;
      const updated: WorkflowGateRecord = {
        ...gate,
        status: "resolved",
        resolution: structuredClone(resolution),
      };
      this.gates.set(gate.id, updated);
      return {
        gate: structuredClone(updated),
        lastGate: {
          choice: resolution.choice,
          note: resolution.note ?? null,
          actor: resolution.actor ?? null,
        },
      };
    }
    const updated: WorkflowGateRecord = { ...gate, status: "expired" };
    this.gates.set(gate.id, updated);
    return { gate: structuredClone(updated) };
  }

  private insertWaitingAttempt(
    run: AcceptedTriggerRunRecord,
    stepId: string,
  ): { step: WorkflowStepRunRecord; dbAttempt: number } {
    const runSteps = this.listStepsForRun(run.id);
    const sameStepAttempts = runSteps.filter(
      (step) => step.stepId === stepId && step.status !== "pending",
    );
    const dbAttempt = sameStepAttempts.reduce((max, step) => Math.max(max, step.attempt), 0) + 1;
    const stepRowId = randomUUID();
    const executionId = durableExecutionId({
      triggerRunId: run.id,
      configurationRevisionId: run.configurationRevisionId,
      triggerName: run.configuredTriggerName,
      workflowStepRunId: stepRowId,
    });
    const nextOrdinal = runSteps.reduce((max, step) => Math.max(max, step.ordinal), -1) + 1;
    const saved: WorkflowStepRunRecord = {
      id: stepRowId,
      triggerRunId: run.id,
      stepId,
      attempt: dbAttempt,
      ordinal: nextOrdinal,
      status: "waiting",
      executionId,
      agentExecutionId: null,
      outcome: null,
      output: null,
      activeLeases: [],
      failureReason: null,
      deadlineKind: null,
      deadlineAt: null,
      idleDeadlineAt: null,
      startedAt: null,
      completedAt: null,
      dispatchIntent: null,
    };
    this.backing.workflowStepRuns.set(saved.id, saved);
    return { step: saved, dbAttempt };
  }

  private admitAttempt(
    run: AcceptedTriggerRunRecord,
    step: WorkflowStepRunRecord,
    limits: StepLimitsIR | undefined,
    now: Date | undefined,
  ): StepAttemptRecord {
    const visit = attemptVisit(run.stateData, step.id, step.attempt);
    const admission =
      limits === undefined || now === undefined
        ? UNLIMITED_ADMISSION
        : decideLiveAdmission(limits, this.readStepUsage(run, step, limits, now), now);
    if (admission.kind === "park") {
      return this.parkAttempt(run, step, admission.wait, admission.at);
    }
    const started: WorkflowStepRunRecord = {
      ...step,
      status: "running",
      startedAt: now ?? step.startedAt ?? new Date(),
    };
    this.backing.workflowStepRuns.set(step.id, started);
    this.waitsByAttempt.delete(step.id);
    const state = readStateData(run);
    if (now !== undefined) state.updatedAt = now.toISOString();
    this.backing.triggerRuns.set(run.id, {
      ...run,
      status: "running",
      currentState: step.stepId,
      stateData: toHubJsonRecord(state),
    });
    const { wake } = admission;
    if (wake !== undefined) this.wakeNextInLine(run, step.stepId, wake.reasons, wake.at);
    return this.toStepAttemptRecord(started, visit);
  }

  private parkAttempt(
    run: AcceptedTriggerRunRecord,
    step: WorkflowStepRunRecord,
    wait: StepWaitSpec,
    now: Date,
  ): StepAttemptRecord {
    const parked: WorkflowStepRunRecord = {
      ...step,
      status: "waiting",
      startedAt: wait.kind === "pending" ? null : step.startedAt,
    };
    this.backing.workflowStepRuns.set(step.id, parked);
    this.waitsByAttempt.set(step.id, {
      runId: run.id,
      attemptId: step.id,
      stepId: step.stepId,
      wait: structuredClone(wait),
    });
    const state = readStateData(run);
    state.updatedAt = now.toISOString();
    this.backing.triggerRuns.set(run.id, {
      ...run,
      status: "waiting",
      currentState: step.stepId,
      stateData: toHubJsonRecord(state),
    });
    return this.toStepAttemptRecord(parked, attemptVisit(run.stateData, step.id, step.attempt));
  }

  private readStepUsage(
    run: AcceptedTriggerRunRecord,
    step: WorkflowStepRunRecord,
    limits: StepLimitsIR,
    now: Date,
  ): StepUsage {
    const windowStart = paceWindowStart(limits, now);
    let running = 0;
    const starts: Date[] = [];
    for (const other of this.backing.workflowStepRuns.values()) {
      if (other.id === step.id || other.stepId !== step.stepId) continue;
      const owner = this.backing.triggerRuns.get(other.triggerRunId);
      if (owner === undefined || !sharesStepLimits(owner, run)) continue;
      // Only active runs hold concurrency slots; pace counts all starts in the window.
      if (other.status === "running" && !isTerminalTriggerRunStatus(owner.status)) running += 1;
      const { startedAt } = other;
      if (other.status === "skipped" || startedAt === null) continue;
      if (startedAt > windowStart) starts.push(startedAt);
    }
    starts.sort((a, b) => a.getTime() - b.getTime());
    return { running, starts: starts.length, oldestStart: starts[0] ?? null };
  }

  private findStepLimitWaitRecord(
    workflow: LimitedWorkflow,
    stepId: string,
    reasons: readonly StepLimitWaitReason[],
  ): SuspendedWaitRecord | undefined {
    for (const record of this.waitsByAttempt.values()) {
      const { wait } = record;
      if (record.stepId !== stepId || wait.kind !== "pending") continue;
      if (!reasons.some((reason) => reason === wait.reason)) continue;
      const run = this.backing.triggerRuns.get(record.runId);
      if (run === undefined || !sharesStepLimits(run, workflow) || run.status !== "waiting") {
        continue;
      }
      if (this.backing.workflowStepRuns.get(record.attemptId)?.status !== "waiting") continue;
      return record;
    }
    return undefined;
  }

  private wakeNextInLine(
    run: AcceptedTriggerRunRecord,
    stepId: string,
    reasons: readonly StepLimitWaitReason[],
    now: Date,
  ): void {
    const next = this.findStepLimitWaitRecord(run, stepId, reasons);
    if (next !== undefined) nudgeMemoryWorkflowRun(this.backing.workflowWakeups, next.runId, now);
  }

  private runsOfKey(projectId: string, key: string): AcceptedTriggerRunRecord[] {
    const results: AcceptedTriggerRunRecord[] = [];
    for (const run of this.backing.triggerRuns.values()) {
      if (
        run.outcome === "accepted" &&
        run.workflowVersion === 2 &&
        run.projectId === projectId &&
        run.subjectKey === key
      ) {
        results.push(run);
      }
    }
    return results;
  }

  private findActiveRunForKey(
    projectId: string,
    key: string,
  ): AcceptedTriggerRunRecord | undefined {
    return this.runsOfKey(projectId, key)
      .filter((run) => isActiveWorkflowStatus(mapRunStatusToWorkflow(run.status)))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id))[0];
  }

  private findLastFinishedRunForKey(
    projectId: string,
    key: string,
  ): AcceptedTriggerRunRecord | undefined {
    return this.runsOfKey(projectId, key)
      .filter((run) => isTerminalTriggerRunStatus(run.status))
      .sort((a, b) => {
        const aTime = a.completedAt?.getTime() ?? 0;
        const bTime = b.completedAt?.getTime() ?? 0;
        return bTime - aTime || b.id.localeCompare(a.id);
      })[0];
  }

  private runMatchesOrgScope(run: TriggerRunRecord): boolean {
    if (run.outcome !== "accepted" || run.workflowVersion !== 2) {
      return false;
    }
    if (
      this.scope.organizationId !== undefined &&
      run.organizationId !== this.scope.organizationId
    ) {
      return false;
    }
    return true;
  }

  private runMatchesScope(run: TriggerRunRecord): boolean {
    if (!this.runMatchesOrgScope(run)) return false;
    if (this.scope.projectId !== undefined && run.projectId !== this.scope.projectId) {
      return false;
    }
    return true;
  }

  private runIdMatchesOrgScope(runId: string): boolean {
    const run = this.backing.triggerRuns.get(runId);
    return run !== undefined && this.runMatchesOrgScope(run);
  }

  private runIdMatchesScope(runId: string): boolean {
    const run = this.backing.triggerRuns.get(runId);
    return run !== undefined && this.runMatchesScope(run);
  }

  private resolveCalleeScope(
    caller: AcceptedTriggerRunRecord,
    callerStep: WorkflowStepRunRecord,
    target: AcceptWorkflowRunInput,
  ): ResolvedMemoryTargetScope {
    const triggerContext = {
      provider: "manual",
      source: "workflow.call",
      callerRunId: caller.id,
      callerStepId: callerStep.stepId,
      inputs: target.inputs,
    };
    if (this.scope.targetWorkflows !== undefined) {
      const pinned = this.scope.targetWorkflows.get(target.workflowId);
      if (pinned === undefined) {
        throw new Error(`target workflow "${target.workflowId}" is not pinned in call scope`);
      }
      return {
        organizationId: caller.organizationId,
        projectId: pinned.projectId,
        configurationRevisionId: pinned.configurationRevisionId,
        runtime: recordRuntime(pinned.maxRuntimeMs),
        providerEventReceiptId: randomUUID(),
        triggerContext,
        outputContext: { provider: "manual" },
      };
    }
    const orgTriggers = this.backing.organizationTriggers;
    if (orgTriggers !== undefined) {
      for (const trigger of orgTriggers.values()) {
        if (
          trigger.organizationId === caller.organizationId &&
          trigger.format === "workflow_v2" &&
          trigger.name === target.workflowId &&
          trigger.runtimeProjectId !== null
        ) {
          const project = this.backing.projects?.get(trigger.runtimeProjectId);
          const revisionId = project?.activeConfigurationRevisionId ?? null;
          if (revisionId !== null) {
            const revision = this.backing.configurationRevisions?.get(revisionId);
            return {
              organizationId: caller.organizationId,
              projectId: trigger.runtimeProjectId,
              configurationRevisionId: revisionId,
              runtime: recordRuntime(revision?.workflowIr?.maxRuntimeMs),
              providerEventReceiptId: randomUUID(),
              triggerContext,
              outputContext: { provider: "manual" },
            };
          }
        }
      }
    }
    return {
      organizationId: caller.organizationId,
      projectId: this.scope.projectId ?? caller.projectId,
      configurationRevisionId: this.scope.configurationRevisionId ?? caller.configurationRevisionId,
      runtime: this.scope.runtime ?? {},
      providerEventReceiptId: randomUUID(),
      triggerContext: {
        provider: "manual",
        source: "workflow.call",
        callerRunId: caller.id,
        callerStepId: callerStep.stepId,
        inputs: target.inputs,
      },
      outputContext: { provider: "manual" },
    };
  }

  private resolveAcceptanceScope(): ResolvedMemoryTargetScope {
    const { organizationId, projectId, configurationRevisionId } = this.scope;
    if (
      organizationId === undefined &&
      projectId === undefined &&
      configurationRevisionId === undefined
    ) {
      return {
        organizationId: "memory-org",
        projectId: "memory-project",
        configurationRevisionId: "memory-revision",
        runtime: this.scope.runtime ?? {},
        ...(this.scope.defaultReceiptId === undefined
          ? {}
          : { providerEventReceiptId: this.scope.defaultReceiptId }),
        triggerContext: this.scope.triggerContext,
        outputContext: this.scope.outputContext,
        conversation: this.scope.conversation,
      };
    }
    if (
      organizationId === undefined ||
      projectId === undefined ||
      configurationRevisionId === undefined
    ) {
      throw new Error(
        "MemoryWorkflowStore requires organizationId, projectId, and configurationRevisionId scope to accept new runs",
      );
    }
    return {
      organizationId,
      projectId,
      configurationRevisionId,
      runtime: this.scope.runtime ?? {},
      ...(this.scope.defaultReceiptId === undefined
        ? {}
        : { providerEventReceiptId: this.scope.defaultReceiptId }),
      triggerContext: this.scope.triggerContext,
      outputContext: this.scope.outputContext,
      conversation: this.scope.conversation,
    };
  }

  private listAcceptedRuns(): AcceptedTriggerRunRecord[] {
    const runs: AcceptedTriggerRunRecord[] = [];
    for (const run of this.backing.triggerRuns.values()) {
      if (run.outcome === "accepted" && this.runMatchesScope(run)) {
        runs.push(run);
      }
    }
    return runs;
  }

  private findOrgScopedRun(runId: string): AcceptedTriggerRunRecord | undefined {
    const run = this.backing.triggerRuns.get(runId);
    if (run === undefined || run.outcome !== "accepted" || !this.runMatchesOrgScope(run)) {
      return undefined;
    }
    return run;
  }

  private requireOrgScopedRun(runId: string): AcceptedTriggerRunRecord {
    const run = this.findOrgScopedRun(runId);
    if (run === undefined) {
      throw new Error(`workflow run not found: ${runId}`);
    }
    return run;
  }

  private findActiveAttempt(
    attemptId: string,
  ): { run: AcceptedTriggerRunRecord; step: WorkflowStepRunRecord } | undefined {
    const step = this.backing.workflowStepRuns.get(attemptId);
    if (step === undefined) return undefined;
    const run = this.findOrgScopedRun(step.triggerRunId);
    if (run === undefined) return undefined;
    return run.status === "running" || run.status === "waiting" ? { run, step } : undefined;
  }

  private listStepsForRun(runId: string): WorkflowStepRunRecord[] {
    return Array.from(this.backing.workflowStepRuns.values())
      .filter((step) => step.triggerRunId === runId)
      .sort((a, b) => a.ordinal - b.ordinal || a.attempt - b.attempt);
  }

  private insertAcceptedRun(
    input: AcceptWorkflowRunInput,
    scope: ResolvedMemoryTargetScope,
    status: "queued" | "running",
    now: Date,
  ): AcceptedTriggerRunRecord {
    const stateData: StoredStateData = {
      workflowId: input.workflowId,
      ...scope.runtime,
      ...(input.event === undefined ? {} : { event: serializeEvent(input.event) }),
      updatedAt: now.toISOString(),
    };
    const providerEventReceiptId = scope.providerEventReceiptId ?? input.event?.id ?? randomUUID();
    const run: AcceptedTriggerRunRecord = {
      conversation: scope.conversation ?? null,
      id: randomUUID(),
      organizationId: scope.organizationId,
      projectId: scope.projectId,
      configurationRevisionId: scope.configurationRevisionId,
      providerEventReceiptId,
      configuredTriggerName: input.workflowId,
      workflowVersion: 2,
      outcome: "accepted",
      status,
      finishOutcome: null,
      prompt: input.event?.prompt ?? "",
      inputs: toHubJsonRecord(input.inputs),
      values: {},
      triggerContext: scope.triggerContext ?? input.event?.payload ?? {},
      outputContext: scope.outputContext ?? {},
      deadlineAt: runDeadlineAt(scope.runtime, now),
      deadlineKind: null,
      failureReason: null,
      reactionState: null,
      subjectKey: input.key ?? null,
      currentState: input.initialState,
      loopCounts: {},
      stateData: toHubJsonRecord(stateData),
      terminalNotificationPendingAt: null,
      terminalNotificationDeliveredAt: null,
      terminalNotificationLeaseExpiresAt: null,
      terminalNotificationAttempts: 0,
      terminalNotificationNextAttemptAt: null,
      terminalNotificationAbandonedAt: null,
      createdAt: now,
      completedAt: null,
    };
    this.backing.triggerRuns.set(run.id, run);
    this.indexReceiptRun(run);
    return run;
  }

  private findRunByReceipt(
    receiptId: string,
    projectId: string,
    workflowId: string,
  ): AcceptedTriggerRunRecord | undefined {
    const indexedId = this.backing.triggerRunIdsByProviderEventReceipt
      ?.get(receiptId)
      ?.get(projectId)
      ?.get(workflowId);
    if (indexedId !== undefined) {
      const candidate = this.backing.triggerRuns.get(indexedId);
      if (candidate?.outcome === "accepted") return candidate;
    }
    for (const candidate of this.backing.triggerRuns.values()) {
      if (
        candidate.outcome === "accepted" &&
        candidate.providerEventReceiptId === receiptId &&
        candidate.projectId === projectId &&
        candidate.configuredTriggerName === workflowId
      ) {
        return candidate;
      }
    }
    return undefined;
  }

  private indexReceiptRun(run: AcceptedTriggerRunRecord): void {
    const receiptIndex = this.backing.triggerRunIdsByProviderEventReceipt;
    if (receiptIndex === undefined) return;
    const projectRuns =
      receiptIndex.get(run.providerEventReceiptId) ?? new Map<string, Map<string, string>>();
    const triggerRuns = projectRuns.get(run.projectId) ?? new Map<string, string>();
    triggerRuns.set(run.configuredTriggerName, run.id);
    projectRuns.set(run.projectId, triggerRuns);
    receiptIndex.set(run.providerEventReceiptId, projectRuns);
  }

  private clearSignalsForRun(runId: string): void {
    this.backing.pendingV2Signals?.delete(runId);
    if (this.backing.lastV2WaitPolls !== undefined) {
      const prefix = `${runId}:`;
      for (const key of this.backing.lastV2WaitPolls.keys()) {
        if (key.startsWith(prefix)) {
          this.backing.lastV2WaitPolls.delete(key);
        }
      }
    }
  }

  private toStepAttemptRecord(step: WorkflowStepRunRecord, visit: number): StepAttemptRecord {
    const wait = this.waitsByAttempt.get(step.id)?.wait;
    const output =
      step.output !== null && typeof step.output === "object" && !Array.isArray(step.output)
        ? toWorkflowJsonObject(step.output)
        : undefined;
    return {
      id: step.id,
      runId: step.triggerRunId,
      stepId: step.stepId,
      attempt: visit,
      executionId: stepExecutionId(step),
      status: mapStepStatusToAttempt(step.status),
      ...(step.outcome === null ? {} : { outcome: step.outcome }),
      ...(output === undefined ? {} : { output }),
      ...(step.failureReason === null ? {} : { error: step.failureReason }),
      ...(wait === undefined ? {} : { wait: structuredClone(wait) }),
      activeLeases: Array.isArray(step.activeLeases) ? structuredClone(step.activeLeases) : [],
      startedAt: step.startedAt ?? new Date(0),
      ...(step.completedAt === null ? {} : { finishedAt: step.completedAt }),
    };
  }

  private toSnapshot(run: AcceptedTriggerRunRecord): WorkflowRunSnapshot {
    const state = readStateData(run);
    const attempts = this.listStepsForRun(run.id)
      .filter((step) => step.status !== "pending")
      .map((step) =>
        this.toStepAttemptRecord(step, attemptVisit(run.stateData, step.id, step.attempt)),
      );
    const event = state.event === undefined ? undefined : deserializeEvent(state.event);
    const status = mapRunStatusToWorkflow(run.status);
    const updatedAt =
      state.updatedAt !== undefined
        ? new Date(state.updatedAt)
        : (run.completedAt ?? run.createdAt);
    const terminalReason = state.terminalReason ?? run.failureReason ?? undefined;

    return {
      id: run.id,
      workflowId: state.workflowId ?? run.configuredTriggerName,
      status,
      ...(run.subjectKey === null ? {} : { key: run.subjectKey }),
      inputs:
        state.event === undefined ? inputContext(run.inputs) : toWorkflowJsonObject(run.inputs),
      ...(event === undefined ? {} : { event }),
      currentState: run.currentState ?? "",
      loopCounts: structuredClone(run.loopCounts ?? {}),
      attempts,
      ...(state.lastGate === undefined ? {} : { lastGate: structuredClone(state.lastGate) }),
      ...(run.finishOutcome === null ? {} : { finishOutcome: run.finishOutcome }),
      ...(terminalReason === undefined ? {} : { terminalReason }),
      ...(state.terminalOutputs === undefined
        ? {}
        : { terminalOutputs: structuredClone(state.terminalOutputs) }),
      createdAt: run.createdAt,
      updatedAt,
      ...(run.completedAt === null ? {} : { completedAt: run.completedAt }),
    };
  }
}
