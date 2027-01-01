import { randomUUID } from "node:crypto";
import type {
  AcceptWorkflowRunInput,
  AcceptWorkflowRunResult,
  ActiveAuthLease,
  BeginStepAttemptInput,
  CompleteStepAttemptInput,
  GateResolution,
  JsonObject,
  ListOpenGatesFilter,
  ListRunsFilter,
  OpenGateInput,
  PublishedWorkflowOutput,
  ResumeStepAttemptOptions,
  StepAttemptRecord,
  StepAttemptStatus,
  StepLimitsIR,
  StepLimitWaitReason,
  StepWaitSpec,
  SuspendedWaitRecord,
  TransitionRunInput,
  WorkflowGateRecord,
  WorkflowRunSnapshot,
  WorkflowRunStatus,
} from "@getpaseo/workflows";
import { durableExecutionId } from "../daemons/lifecycle.js";
import {
  isTerminalTriggerRunStatus,
  type AcceptedTriggerRunRecord,
  type TriggerRunRecord,
  type WorkflowStepRunRecord,
  type WorkflowWakeupRecord,
} from "../db/types.js";
import { nudgeMemoryWorkflowRun } from "../db/workflow-wakeups.js";
import type { HubWorkflowStoreContract, HubWorkflowStoreScope } from "./hub-store.js";
import { toHubJsonRecord, toWorkflowJsonObject } from "./json-bridge.js";
import { runDeadlineAt, type RecordedRuntime } from "./run-deadline.js";
import { inputContext } from "./step-context.js";
import {
  decideAdmission,
  paceWindowStart,
  placesFreed,
  refusalForAdmission,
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
  readonly workflowOutputs?: Map<string, PublishedWorkflowOutput>;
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
  subjectData?: JsonObject;
  event?: ReturnType<typeof serializeEvent>;
  pausedFromStatus?: "running" | "waiting";
  lastGate?: WorkflowRunSnapshot["lastGate"];
  terminalReason?: string;
  terminalOutputs?: JsonObject;
  updatedAt?: string;
  /** Loop visit number for step attempts whose logical visit differs from `workflow_step_runs.attempt`. */
  attemptVisits?: AttemptVisits;
}

function serializeEvent(event: NonNullable<AcceptWorkflowRunInput["event"]>) {
  return {
    id: event.id,
    type: event.type,
    ...(event.connection === undefined ? {} : { connection: event.connection }),
    ...(event.actor === undefined ? {} : { actor: structuredClone(event.actor) }),
    ...(event.subject === undefined ? {} : { subject: structuredClone(event.subject) }),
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
    ...(serialized.subject === undefined ? {} : { subject: structuredClone(serialized.subject) }),
    payload: structuredClone(serialized.payload),
    ...(serialized.prompt === undefined ? {} : { prompt: serialized.prompt }),
    occurredAt: new Date(serialized.occurredAt),
  };
}

function mapRunStatusToWorkflow(status: AcceptedTriggerRunRecord["status"]): WorkflowRunStatus {
  if (status === "succeeded") return "done";
  if (status === "timed_out") return "failed";
  return status;
}

function mapWorkflowStatusToDb(status: WorkflowRunStatus): AcceptedTriggerRunRecord["status"] {
  if (status === "done") return "succeeded";
  return status;
}

function mapStepStatusToAttempt(status: WorkflowStepRunRecord["status"]): StepAttemptStatus {
  if (status === "succeeded") return "completed";
  if (status === "pending") return "running";
  return status;
}

function mapAttemptStatusToDb(status: StepAttemptStatus): WorkflowStepRunRecord["status"] {
  if (status === "completed") return "succeeded";
  return status;
}

function isTerminalWorkflowStatus(status: WorkflowRunStatus): boolean {
  return status === "done" || status === "failed" || status === "cancelled";
}

function isActiveWorkflowStatus(status: WorkflowRunStatus): boolean {
  return status === "running" || status === "waiting" || status === "paused";
}

function readStateData(run: AcceptedTriggerRunRecord): StoredStateData {
  return structuredClone((run.stateData ?? {}) as StoredStateData);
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
 * In-memory `WorkflowStore` backed by `MemoryDatabase`'s `triggerRuns` and `workflowStepRuns`
 * maps, strictly scoped to `workflowVersion === 2` runs.
 */
export class MemoryWorkflowStore implements HubWorkflowStoreContract {
  private readonly waitsByAttempt: Map<string, SuspendedWaitRecord>;
  private readonly gates: Map<string, WorkflowGateRecord>;
  private readonly outputs: Map<string, PublishedWorkflowOutput>;
  private readonly scope: HubWorkflowStoreScope;

  constructor(private readonly backing: MemoryWorkflowStoreBacking) {
    this.waitsByAttempt = backing.workflowWaits ?? new Map<string, SuspendedWaitRecord>();
    this.gates = backing.workflowGates ?? new Map<string, WorkflowGateRecord>();
    this.outputs = backing.workflowOutputs ?? new Map<string, PublishedWorkflowOutput>();
    this.scope = backing.scope ?? {};
  }

  async acceptRun(input: AcceptWorkflowRunInput): Promise<AcceptWorkflowRunResult> {
    const workflowId = input.workflowId;
    const now = input.now;
    const acceptanceScope = this.resolveAcceptanceScope();
    if (this.scope.defaultReceiptId !== undefined) {
      const existingByReceipt = this.findRunByReceipt(
        this.scope.defaultReceiptId,
        acceptanceScope.projectId,
        workflowId,
      );
      if (existingByReceipt !== undefined) {
        return { action: "ignored", existingRun: this.toSnapshot(existingByReceipt) };
      }
    }
    const existing = this.listAcceptedRuns().filter((run) => {
      if (run.projectId !== acceptanceScope.projectId) return false;
      const state = readStateData(run);
      const runWorkflowId = state.workflowId ?? run.configuredTriggerName;
      return (
        runWorkflowId === workflowId && (run.subjectKey ?? null) === (input.subjectKey ?? null)
      );
    });
    const active = existing
      .filter((run) => isActiveWorkflowStatus(mapRunStatusToWorkflow(run.status)))
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0];

    if (input.subjectKey !== undefined && active !== undefined) {
      const policy = input.onConflict ?? "ignore";
      if (policy === "ignore") {
        return { action: "ignored", existingRun: this.toSnapshot(active) };
      }
      if (policy === "signal") {
        return { action: "signal", existingRun: this.toSnapshot(active) };
      }
      if (policy === "queue") {
        const queued = this.insertAcceptedRun(input, acceptanceScope, "queued", now);
        return { action: "queued", run: this.toSnapshot(queued) };
      }
      if (policy === "cancel_previous") {
        const preCancelSnapshot = this.toSnapshot(active);
        const cancelled = this.cancelRunInternal(active, "superseded_by_new_run", now);
        const started = this.insertAcceptedRun(input, acceptanceScope, "running", now);
        return {
          action: "replaced",
          run: this.toSnapshot(started),
          cancelledRun: { ...this.toSnapshot(cancelled), attempts: preCancelSnapshot.attempts },
        };
      }
    }

    const started = this.insertAcceptedRun(input, acceptanceScope, "running", now);
    return { action: "started", run: this.toSnapshot(started) };
  }

  async loadRun(runId: string): Promise<WorkflowRunSnapshot | undefined> {
    const run = this.backing.triggerRuns.get(runId);
    if (run === undefined || run.outcome !== "accepted" || !this.runMatchesScope(run)) {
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
      if (filter?.subjectKey !== undefined && snapshot.subjectKey !== filter.subjectKey) continue;
      if (statuses !== undefined && !statuses.includes(snapshot.status)) continue;
      results.push(snapshot);
    }
    return results.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }

  async dequeueNextRun(
    workflowId: string,
    subjectKey: string,
    now: Date,
  ): Promise<WorkflowRunSnapshot | undefined> {
    const projectId = this.scope.projectId;
    if (projectId === undefined) {
      throw new Error("MemoryWorkflowStore requires projectId scope to dequeue queued runs");
    }
    const matching = this.listAcceptedRuns().filter((run) => {
      if (run.projectId !== projectId) return false;
      const state = readStateData(run);
      return (
        (state.workflowId ?? run.configuredTriggerName) === workflowId &&
        run.subjectKey === subjectKey
      );
    });
    const active = matching.find((run) =>
      isActiveWorkflowStatus(mapRunStatusToWorkflow(run.status)),
    );
    if (active !== undefined) return undefined;

    const next = matching
      .filter((run) => run.status === "queued")
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0];
    if (next === undefined) return undefined;
    const state = readStateData(next);
    state.updatedAt = now.toISOString();
    const updated: AcceptedTriggerRunRecord = {
      ...next,
      status: "running",
      deadlineAt: runDeadlineAt(state, now),
      stateData: toHubJsonRecord(state),
    };
    this.backing.triggerRuns.set(next.id, updated);
    return this.toSnapshot(updated);
  }

  readonly enforcesStepLimits = true as const;
  readonly supportsStepRetry = true as const;

  async beginStepAttempt(input: BeginStepAttemptInput): Promise<StepAttemptRecord> {
    const run = this.requireAcceptedRun(input.runId);
    const managed = input.limits !== undefined || input.park !== undefined;
    // With limits or park, admission records an attempt on a paused or ended run as cancelled.
    if (!managed && run.status !== "running") {
      throw new Error(
        `cannot begin step attempt on run "${input.runId}" in status "${run.status}"`,
      );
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
    const sameStepAttempts = runSteps.filter(
      (step) => step.stepId === input.stepId && step.status !== "pending",
    );
    const nextAttemptNumber =
      sameStepAttempts.reduce((max, step) => Math.max(max, step.attempt), 0) + 1;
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
      triggerRunId: input.runId,
      stepId: input.stepId,
      attempt: nextAttemptNumber,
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
    const state = readStateData(run);
    const loops = { ...run.loopCounts };
    if (input.incrementLoop) {
      loops[input.stepId] = (loops[input.stepId] ?? 0) + 1;
    }
    const visit = loops[input.stepId] ?? 0;
    const refusal = managed
      ? refusalForAdmission(
          {
            status: mapRunStatusToWorkflow(run.status),
            terminalReason: state.terminalReason,
            failureReason: run.failureReason,
          },
          input.now,
        )
      : undefined;
    if (refusal !== undefined) {
      return this.refuseAttempt(run, saved, refusal.reason, refusal.at, visit);
    }
    state.updatedAt = input.now.toISOString();
    const nextVisits = withAttemptVisit(state.attemptVisits, stepRowId, visit, nextAttemptNumber);
    if (nextVisits !== undefined) {
      state.attemptVisits = nextVisits;
    }
    const counted: AcceptedTriggerRunRecord = {
      ...run,
      loopCounts: loops,
      stateData: toHubJsonRecord(state),
    };
    this.backing.triggerRuns.set(run.id, counted);
    return this.admitAttempt(counted, saved, { limits: input.limits, park: input.park }, input.now);
  }

  async setAttemptLeases(attemptId: string, leases: readonly ActiveAuthLease[]): Promise<void> {
    const step = this.backing.workflowStepRuns.get(attemptId);
    if (step === undefined || !this.runIdMatchesScope(step.triggerRunId)) return;
    this.backing.workflowStepRuns.set(attemptId, {
      ...step,
      activeLeases: structuredClone(leases),
    });
  }

  async setAttemptExecutionId(attemptId: string, executionId: string): Promise<void> {
    const step = this.backing.workflowStepRuns.get(attemptId);
    if (step === undefined || !this.runIdMatchesScope(step.triggerRunId)) return;
    this.backing.workflowStepRuns.set(attemptId, {
      ...step,
      executionId,
    });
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
    return this.admitAttempt(active.run, active.step, { limits: options.limits }, now);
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

  /**
   * The one way an attempt starts, new or resumed. One whose run has paused or ended is refused,
   * even without `limits`. An explicit `park` holds the attempt without starting it. With
   * `limits`, one that is over a limit is parked.
   */
  private admitAttempt(
    run: AcceptedTriggerRunRecord,
    step: WorkflowStepRunRecord,
    options: {
      readonly limits?: StepLimitsIR | undefined;
      readonly park?: StepWaitSpec | undefined;
    },
    now: Date | undefined,
  ): StepAttemptRecord {
    const { limits, park } = options;
    const visit = attemptVisit(run.stateData, step.id, step.attempt);
    const runState = readStateData(run);
    const at = now ?? new Date();
    const refusal = refusalForAdmission(
      {
        status: mapRunStatusToWorkflow(run.status),
        terminalReason: runState.terminalReason,
        failureReason: run.failureReason,
      },
      at,
    );
    if (refusal !== undefined) {
      return this.refuseAttempt(run, step, refusal.reason, refusal.at, visit);
    }
    if (park !== undefined) {
      if (now === undefined) {
        throw new Error("cannot park step attempt without a timestamp");
      }
      return this.parkAttempt(run, step, park, now);
    }
    const admission =
      limits === undefined || now === undefined
        ? UNLIMITED_ADMISSION
        : decideAdmission({
            run: {
              status: mapRunStatusToWorkflow(run.status),
              terminalReason: runState.terminalReason,
              failureReason: run.failureReason,
            },
            limits,
            usage: this.readStepUsage(run, step, limits, now),
            now,
          });
    if (admission.kind === "refuse") {
      return this.refuseAttempt(run, step, admission.reason, admission.at, visit);
    }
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
    if (now !== undefined) runState.updatedAt = now.toISOString();
    this.backing.triggerRuns.set(run.id, {
      ...run,
      status: "running",
      currentState: step.stepId,
      stateData: toHubJsonRecord(runState),
    });
    const { wake } = admission;
    if (wake !== undefined) this.wakeNextInLine(run, step.stepId, wake.reasons, wake.at);
    return this.toStepAttemptRecord(started, visit);
  }

  private refuseAttempt(
    run: AcceptedTriggerRunRecord,
    step: WorkflowStepRunRecord,
    reason: string,
    now: Date,
    visit: number,
  ): StepAttemptRecord {
    if (attemptVisit(run.stateData, step.id, step.attempt) !== visit) {
      const state = readStateData(run);
      const nextVisits = withAttemptVisit(state.attemptVisits, step.id, visit, step.attempt);
      if (nextVisits !== undefined) {
        state.attemptVisits = nextVisits;
        this.backing.triggerRuns.set(run.id, {
          ...run,
          stateData: toHubJsonRecord(state),
        });
      }
    }
    const refused: WorkflowStepRunRecord = {
      ...step,
      status: "cancelled",
      failureReason: reason,
      completedAt: now,
    };
    this.backing.workflowStepRuns.set(step.id, refused);
    this.waitsByAttempt.delete(step.id);
    return this.toStepAttemptRecord(refused, visit);
  }

  /**
   * Parks an attempt and its run on `wait`. Parking on `pending` means the attempt never started,
   * so it loses its `startedAt` and takes nothing from a `pace` window.
   */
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
    // Setting an existing key keeps its position, which is the attempt's place in line.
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
      if (other.status === "running") running += 1;
      const { startedAt } = other;
      if (other.status === "skipped" || startedAt === null) continue;
      // A start stamped after `now` still counts: its caller read the clock later and got here first.
      if (startedAt > windowStart) starts.push(startedAt);
    }
    starts.sort((a, b) => a.getTime() - b.getTime());
    return { running, starts: starts.length, oldestStart: starts[0] ?? null };
  }

  /** The wait of the longest-parked attempt of a step held for one of `reasons`. */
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

  /** Queues the run next in line behind a limit of `stepId`, as the change that made room lands. */
  private wakeNextInLine(
    run: AcceptedTriggerRunRecord,
    stepId: string,
    reasons: readonly StepLimitWaitReason[],
    now: Date,
  ): void {
    const next = this.findStepLimitWaitRecord(run, stepId, reasons);
    if (next !== undefined) nudgeMemoryWorkflowRun(this.backing.workflowWakeups, next.runId, now);
  }

  async completeStepAttempt(input: CompleteStepAttemptInput): Promise<WorkflowRunSnapshot> {
    const run = this.requireAcceptedRun(input.runId);
    if (isTerminalTriggerRunStatus(run.status)) {
      return this.toSnapshot(run);
    }
    const step = this.backing.workflowStepRuns.get(input.attemptId);
    if (step === undefined || step.triggerRunId !== input.runId) {
      throw new Error(`step attempt not found: ${input.attemptId}`);
    }
    if (step.status !== "running" && step.status !== "waiting") {
      return this.toSnapshot(run);
    }
    const wasRunning = step.status === "running";
    const updated: WorkflowStepRunRecord = {
      ...step,
      status: mapAttemptStatusToDb(input.status),
      outcome: input.outcome ?? null,
      output: input.output === undefined ? null : structuredClone(input.output),
      failureReason: input.error ?? null,
      completedAt: input.now,
    };
    this.backing.workflowStepRuns.set(step.id, updated);
    this.waitsByAttempt.delete(step.id);
    const state = readStateData(run);
    state.updatedAt = input.now.toISOString();
    const updatedRun: AcceptedTriggerRunRecord = {
      ...run,
      stateData: toHubJsonRecord(state),
    };
    this.backing.triggerRuns.set(run.id, updatedRun);
    if (wasRunning) this.wakeNextInLine(run, step.stepId, placesFreed(), input.now);
    return this.toSnapshot(updatedRun);
  }

  async transitionRun(input: TransitionRunInput): Promise<WorkflowRunSnapshot> {
    const run = this.requireAcceptedRun(input.runId);
    if (isTerminalTriggerRunStatus(run.status)) {
      return this.toSnapshot(run);
    }
    const state = readStateData(run);
    state.updatedAt = input.now.toISOString();
    if (input.pausedFromStatus === undefined) {
      delete state.pausedFromStatus;
    } else {
      state.pausedFromStatus = input.pausedFromStatus;
    }
    if (input.lastGate !== undefined) {
      state.lastGate = structuredClone(input.lastGate);
    }
    if (input.terminalReason !== undefined) {
      state.terminalReason = input.terminalReason;
    }
    if (input.terminalOutputs !== undefined) {
      state.terminalOutputs = structuredClone(input.terminalOutputs);
    }
    const terminal = isTerminalWorkflowStatus(input.status);
    const notifyTerminal =
      terminal && (input.status !== "cancelled" || input.terminalReason === "whole_run_timeout");
    if (terminal) {
      this.backing.workflowWakeups.delete(input.runId);
      this.clearSignalsForRun(input.runId);
      for (const [attemptId, wait] of this.waitsByAttempt.entries()) {
        if (wait.runId === input.runId) {
          this.waitsByAttempt.delete(attemptId);
        }
      }
    }
    const updated: AcceptedTriggerRunRecord = {
      ...run,
      status: mapWorkflowStatusToDb(input.status),
      currentState: input.currentState ?? run.currentState,
      failureReason: input.terminalReason ?? run.failureReason,
      stateData: toHubJsonRecord(state),
      completedAt: terminal ? (run.completedAt ?? input.now) : null,
      terminalNotificationPendingAt: notifyTerminal
        ? (run.terminalNotificationPendingAt ?? input.now)
        : run.terminalNotificationPendingAt,
      terminalNotificationLeaseExpiresAt: notifyTerminal
        ? null
        : run.terminalNotificationLeaseExpiresAt,
    };
    this.backing.triggerRuns.set(run.id, updated);
    return this.toSnapshot(updated);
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
        // An engine scoped to a revision cannot move another revision's runs.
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

  async publishWorkflowOutput(
    input: PublishedWorkflowOutput,
  ): Promise<readonly SuspendedWaitRecord[]> {
    const scopeId = this.outputScopeId();
    this.outputs.set(`${scopeId}:${input.workflowId}:${input.outputKey}`, structuredClone(input));
    const orgId = this.scope.organizationId ?? this.scope.outputScopeId;
    const waiters: SuspendedWaitRecord[] = [];
    for (const record of this.waitsByAttempt.values()) {
      if (record.wait.kind !== "wait_workflow") continue;
      if (
        record.wait.workflowId === input.workflowId &&
        record.wait.outputKey === input.outputKey
      ) {
        const run = this.backing.triggerRuns.get(record.runId);
        if (
          run?.outcome === "accepted" &&
          run.workflowVersion === 2 &&
          run.status === "waiting" &&
          (orgId === undefined || run.organizationId === orgId)
        ) {
          waiters.push(structuredClone(record));
        }
      }
    }
    return waiters;
  }

  async findWorkflowOutput(
    workflowId: string,
    outputKey: string,
  ): Promise<PublishedWorkflowOutput | undefined> {
    const found = this.outputs.get(`${this.outputScopeId()}:${workflowId}:${outputKey}`);
    return found === undefined ? undefined : structuredClone(found);
  }

  async openGate(input: OpenGateInput): Promise<WorkflowGateRecord> {
    this.requireAcceptedRun(input.runId);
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
    return structuredClone(record);
  }

  async getGate(gateId: string): Promise<WorkflowGateRecord | undefined> {
    const gate = this.gates.get(gateId);
    if (gate === undefined || !this.runIdMatchesScope(gate.runId)) return undefined;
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

  async resolveGate(
    gateId: string,
    resolution: GateResolution,
  ): Promise<WorkflowGateRecord | undefined> {
    const gate = this.gates.get(gateId);
    if (gate === undefined || gate.status !== "open" || !this.runIdMatchesScope(gate.runId)) {
      return undefined;
    }
    const updated: WorkflowGateRecord = {
      ...gate,
      status: "resolved",
      resolution: structuredClone(resolution),
    };
    this.gates.set(gateId, updated);
    return structuredClone(updated);
  }

  async expireGate(gateId: string): Promise<WorkflowGateRecord | undefined> {
    const gate = this.gates.get(gateId);
    if (gate === undefined || gate.status !== "open" || !this.runIdMatchesScope(gate.runId)) {
      return undefined;
    }
    const updated: WorkflowGateRecord = {
      ...gate,
      status: "expired",
    };
    this.gates.set(gateId, updated);
    return structuredClone(updated);
  }

  async cancelRunGates(runId: string): Promise<readonly WorkflowGateRecord[]> {
    if (!this.runIdMatchesScope(runId)) return [];
    const cancelled: WorkflowGateRecord[] = [];
    for (const [gateId, gate] of this.gates.entries()) {
      if (gate.runId === runId && gate.status === "open") {
        const updated: WorkflowGateRecord = { ...gate, status: "cancelled" };
        this.gates.set(gateId, updated);
        cancelled.push(structuredClone(updated));
      }
    }
    return cancelled;
  }

  async cancelGate(gateId: string): Promise<WorkflowGateRecord | undefined> {
    const gate = this.gates.get(gateId);
    if (gate === undefined || gate.status !== "open" || !this.runIdMatchesScope(gate.runId)) {
      return undefined;
    }
    const updated: WorkflowGateRecord = { ...gate, status: "cancelled" };
    this.gates.set(gateId, updated);
    return structuredClone(updated);
  }

  async revertUnstartedAttempt(
    runId: string,
    attemptId: string,
    decrementLoopStepId?: string,
  ): Promise<void> {
    const run = this.requireAcceptedRun(runId);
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

  private outputScopeId(): string {
    const scopeId = this.scope.outputScopeId ?? this.scope.organizationId;
    if (scopeId === undefined) {
      throw new Error(
        "MemoryWorkflowStore requires organizationId or outputScopeId scope for workflow outputs",
      );
    }
    return scopeId;
  }

  private runMatchesScope(run: TriggerRunRecord): boolean {
    if (run.outcome !== "accepted" || run.workflowVersion !== 2) {
      return false;
    }
    if (
      this.scope.organizationId !== undefined &&
      run.organizationId !== this.scope.organizationId
    ) {
      return false;
    }
    if (this.scope.projectId !== undefined && run.projectId !== this.scope.projectId) {
      return false;
    }
    return true;
  }

  private runIdMatchesScope(runId: string): boolean {
    const run = this.backing.triggerRuns.get(runId);
    return run !== undefined && this.runMatchesScope(run);
  }

  private resolveAcceptanceScope(): {
    organizationId: string;
    projectId: string;
    configurationRevisionId: string;
  } {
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
    return { organizationId, projectId, configurationRevisionId };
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

  private requireAcceptedRun(runId: string): AcceptedTriggerRunRecord {
    const run = this.backing.triggerRuns.get(runId);
    if (run === undefined || run.outcome !== "accepted" || !this.runMatchesScope(run)) {
      throw new Error(`workflow run not found: ${runId}`);
    }
    return run;
  }

  private findActiveAttempt(
    attemptId: string,
  ): { run: AcceptedTriggerRunRecord; step: WorkflowStepRunRecord } | undefined {
    const step = this.backing.workflowStepRuns.get(attemptId);
    if (step === undefined) return undefined;
    const run = this.backing.triggerRuns.get(step.triggerRunId);
    if (run === undefined || run.outcome !== "accepted" || !this.runMatchesScope(run)) {
      return undefined;
    }
    return run.status === "running" || run.status === "waiting" ? { run, step } : undefined;
  }

  private listStepsForRun(runId: string): WorkflowStepRunRecord[] {
    return Array.from(this.backing.workflowStepRuns.values())
      .filter((step) => step.triggerRunId === runId)
      .sort((a, b) => a.ordinal - b.ordinal || a.attempt - b.attempt);
  }

  private insertAcceptedRun(
    input: AcceptWorkflowRunInput,
    scope: {
      organizationId: string;
      projectId: string;
      configurationRevisionId: string;
    },
    status: "queued" | "running",
    now: Date,
  ): AcceptedTriggerRunRecord {
    const runtime = this.scope.runtime ?? {};
    const stateData: StoredStateData = {
      workflowId: input.workflowId,
      ...runtime,
      subjectData: structuredClone(input.subjectData),
      ...(input.event === undefined ? {} : { event: serializeEvent(input.event) }),
      updatedAt: now.toISOString(),
    };
    const providerEventReceiptId = this.scope.defaultReceiptId ?? input.event?.id ?? randomUUID();
    const run: AcceptedTriggerRunRecord = {
      conversation: this.scope.conversation ?? null,
      id: randomUUID(),
      organizationId: scope.organizationId,
      projectId: scope.projectId,
      configurationRevisionId: scope.configurationRevisionId,
      providerEventReceiptId,
      configuredTriggerName: input.workflowId,
      workflowVersion: 2,
      outcome: "accepted",
      status,
      prompt: input.event?.prompt ?? "",
      inputs: toHubJsonRecord(input.inputs),
      values: {},
      triggerContext: this.scope.triggerContext ?? input.event?.payload ?? {},
      outputContext: this.scope.outputContext ?? {},
      deadlineAt: runDeadlineAt(runtime, now),
      deadlineKind: null,
      failureReason: null,
      reactionState: null,
      subjectKey: input.subjectKey ?? null,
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

  private cancelRunInternal(
    run: AcceptedTriggerRunRecord,
    reason: string,
    now: Date,
  ): AcceptedTriggerRunRecord {
    const running = this.listStepsForRun(run.id).filter((step) => step.status === "running");
    for (const step of this.listStepsForRun(run.id)) {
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
    for (const [gateId, gate] of this.gates.entries()) {
      if (gate.runId === run.id && gate.status === "open") {
        this.gates.set(gateId, { ...gate, status: "cancelled" });
      }
    }
    this.backing.workflowWakeups.delete(run.id);
    this.clearSignalsForRun(run.id);
    const state = readStateData(run);
    state.terminalReason = reason;
    state.updatedAt = now.toISOString();
    const cancelled: AcceptedTriggerRunRecord = {
      ...run,
      status: "cancelled",
      failureReason: reason,
      stateData: toHubJsonRecord(state),
      completedAt: now,
    };
    this.backing.triggerRuns.set(run.id, cancelled);
    for (const step of running) this.wakeNextInLine(run, step.stepId, placesFreed(), now);
    return cancelled;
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
      executionId: step.executionId ?? step.agentExecutionId ?? step.id,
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
      ...(state.pausedFromStatus === undefined ? {} : { pausedFromStatus: state.pausedFromStatus }),
      ...(run.subjectKey === null ? {} : { subjectKey: run.subjectKey }),
      subjectData: structuredClone(state.subjectData ?? {}),
      inputs:
        state.event === undefined ? inputContext(run.inputs) : toWorkflowJsonObject(run.inputs),
      ...(event === undefined ? {} : { event }),
      currentState: run.currentState ?? "",
      loopCounts: structuredClone(run.loopCounts ?? {}),
      attempts,
      ...(state.lastGate === undefined ? {} : { lastGate: structuredClone(state.lastGate) }),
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
