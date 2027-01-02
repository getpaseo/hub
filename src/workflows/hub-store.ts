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
  GateChoiceIR,
  GateSettlement,
  JsonObject,
  JsonValue,
  ListOpenGatesFilter,
  ListRunsFilter,
  NormalizedIntegrationEvent,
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
  WorkflowIR,
  WorkflowRunEnd,
  WorkflowRunSnapshot,
  WorkflowRunStatus,
  WorkflowStore,
} from "@getpaseo/workflows";
import { durableExecutionId } from "../daemons/lifecycle.js";
import type {
  DatabaseRuntime,
  QueryHandle,
  QueryRow,
  TransactionHandle,
} from "../db/runtime/index.js";
import type { Locks } from "../db/runtime/locks/index.js";
import { isTerminalTriggerRunStatus } from "../db/types.js";
import { nudgeWorkflowRun } from "../db/workflow-wakeups.js";
import type { Conversation } from "../triggers/continuation.js";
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

const VALID_RECEIPT_PROVIDERS = new Set([
  "github",
  "slack",
  "discord",
  "linear",
  "manual",
  "schedule",
  "webhook",
]);

/**
 * Exact project and immutable configuration revision bound to a loaded org workflow so `callWorkflow`
 * always pins the new run to the same revision whose IR supplied `initialState`, `inputs`, `key`,
 * and `onConflict`.
 */
export interface PinnedWorkflowTarget {
  readonly projectId: string;
  readonly configurationRevisionId: string;
  readonly maxRuntimeMs?: number;
}

export interface HubWorkflowStoreScope {
  readonly organizationId?: string;
  readonly projectId?: string;
  readonly configurationRevisionId?: string;
  readonly defaultReceiptId?: string;
  /** The runtime limit of the workflow whose runs this store accepts; recorded on each run. */
  readonly runtime?: RecordedRuntime;
  /** Pinned target revisions keyed by workflow ID for `callWorkflow` calls in this advance pass. */
  readonly targetWorkflows?: ReadonlyMap<string, PinnedWorkflowTarget>;
  readonly triggerContext?: unknown;
  readonly outputContext?: unknown;
  readonly conversation?: Conversation | null | undefined;
}

export interface HubWorkflowStoreOptions {
  readonly runtime: DatabaseRuntime;
  readonly locks: Locks;
  readonly scope?: HubWorkflowStoreScope;
}

interface TriggerRunRow extends QueryRow {
  id: string;
  organization_id: string;
  project_id: string;
  configuration_revision_id: string;
  provider_event_receipt_id: string;
  configured_trigger_name: string;
  workflow_version: number;
  subject_key: string | null;
  current_state: string | null;
  loop_counts: Record<string, number> | null;
  state_data: Record<string, unknown> | null;
  outcome: "accepted" | "rejected";
  status:
    | "queued"
    | "running"
    | "waiting"
    | "paused"
    | "succeeded"
    | "failed"
    | "timed_out"
    | "skipped"
    | "cancelled"
    | "rejected";
  finish_outcome: string | null;
  prompt: string;
  inputs: Record<string, JsonValue> | null;
  trigger_context: unknown;
  values: unknown;
  failure_reason: string | null;
  created_at: Date;
  completed_at: Date | null;
}

interface WorkflowStepRunRow extends QueryRow {
  id: string;
  trigger_run_id: string;
  step_id: string;
  attempt: number;
  ordinal: number;
  execution_id: string | null;
  outcome: string | null;
  active_leases: ActiveAuthLease[] | null;
  status:
    | "pending"
    | "running"
    | "waiting"
    | "succeeded"
    | "skipped"
    | "failed"
    | "timed_out"
    | "cancelled";
  agent_execution_id: string | null;
  output: JsonObject | null;
  failure_reason: string | null;
  started_at: Date | null;
  completed_at: Date | null;
}

interface WorkflowWaitRow extends QueryRow {
  id: string;
  trigger_run_id: string;
  step_attempt_id: string;
  step_id: string;
  kind: StepWaitSpec["kind"];
  integration_id: string | null;
  step_name: string | null;
  wait_key: string | null;
  target_workflow_id: string | null;
  target_run_id: string | null;
  gate_id: string | null;
  wait_input: JsonObject | null;
  wake_at: Date | null;
}

interface StepUsageRow extends QueryRow {
  running: number;
  starts: number;
  oldest_start: Date | null;
}

/** Whose runs share a step's limits: every revision of one workflow in one project. */
interface LimitedWorkflow {
  readonly organizationId: string;
  readonly projectId: string;
  readonly workflowId: string;
}

interface WorkflowGateRow extends QueryRow {
  id: string;
  trigger_run_id: string;
  workflow_id: string;
  step_id: string;
  step_attempt_id: string;
  title: string;
  summary: string | null;
  recommended: string | null;
  choices: GateChoiceIR[];
  status: "open" | "resolved" | "expired" | "cancelled";
  opened_at: Date;
  expires_at: Date | null;
  resolved_choice: string | null;
  resolved_note: string | null;
  resolved_actor: string | null;
  resolved_at: Date | null;
}

interface StoredStateData extends RecordedRuntime {
  workflowId?: string;
  event?: SerializedNormalizedEvent;
  lastGate?: { choice: string; note: string | null; actor: string | null };
  pendingEnd?: WorkflowRunEnd;
  terminalReason?: string;
  terminalOutputs?: JsonObject;
  updatedAt?: string;
  pendingSignals?: SerializedNormalizedEvent[];
  lastWaitPollAt?: Record<string, string>;
  /** Loop visit number for step attempts whose logical visit differs from `workflow_step_runs.attempt`. */
  attemptVisits?: AttemptVisits;
}

interface ResolvedTargetScope {
  readonly organizationId: string;
  readonly projectId: string;
  readonly configurationRevisionId: string;
  readonly providerEventReceiptId: string;
  readonly runtime: RecordedRuntime;
  readonly triggerContext?: unknown;
  readonly outputContext?: unknown;
  readonly conversation?: Conversation | null | undefined;
}

export interface SerializedNormalizedEvent {
  id: string;
  type: string;
  connection?: string;
  actor?: NormalizedIntegrationEvent["actor"];
  payload: JsonObject;
  prompt?: string;
  occurredAt: string;
}

export interface HubWorkflowStoreContract extends WorkflowStore {
  revertUnstartedAttempt(
    runId: string,
    attemptId: string,
    decrementLoopStepId?: string,
  ): Promise<void>;
}

/**
 * Durable Postgres/PGlite implementation of `@getpaseo/workflows`'s 20-method atomic
 * `WorkflowStore`. Strictly isolated to `workflow_version = 2` runs so v1 triggers and v2
 * workflows never read, lock, or mutate each other's rows.
 */
export class HubWorkflowStore implements HubWorkflowStoreContract {
  readonly enforcesStepLimits = true as const;
  readonly supportsStepRetry = true as const;

  private readonly runtime: DatabaseRuntime;
  private readonly locks: Locks;
  private readonly scope: HubWorkflowStoreScope;

  constructor(options: HubWorkflowStoreOptions) {
    this.runtime = options.runtime;
    this.locks = options.locks;
    this.scope = options.scope ?? {};
  }

  async acceptRun(input: AcceptWorkflowRunInput): Promise<AcceptWorkflowRunResult> {
    return this.runtime.transaction(async (tx) => {
      const scope = await this.resolveAcceptanceScope(tx, input);
      if ("existingRun" in scope) {
        return { action: "kept", run: scope.existingRun };
      }
      if (input.key !== undefined) {
        await this.lockWorkflowKey(tx, scope.projectId, input.key);
      }
      return this.acceptRunOnLockedKey(tx, input, scope);
    });
  }

  async loadRun(runId: string): Promise<WorkflowRunSnapshot | undefined> {
    const params: unknown[] = [runId];
    const scopeClauses = this.runOrgScopeClauses(params);
    const rows = await this.runtime.query<TriggerRunRow>(
      `select * from trigger_runs where id = $1 and ${scopeClauses.join(" and ")}`,
      params,
    );
    const row = rows.rows[0];
    if (row === undefined || row.outcome === "rejected") return undefined;
    return this.buildRunSnapshot(this.runtime, row);
  }

  async listRuns(filter?: ListRunsFilter): Promise<readonly WorkflowRunSnapshot[]> {
    const params: unknown[] = [];
    const clauses: string[] = [`outcome = 'accepted'`, ...this.runScopeClauses(params)];
    const addParam = (value: unknown): string => {
      params.push(value);
      return `$${String(params.length)}`;
    };

    if (filter?.workflowId !== undefined) {
      clauses.push(`configured_trigger_name = ${addParam(filter.workflowId)}`);
    }
    if (filter?.key !== undefined) {
      clauses.push(`subject_key = ${addParam(filter.key)}`);
    }
    if (filter?.status !== undefined) {
      const requested = Array.isArray(filter.status) ? filter.status : [filter.status];
      const dbStatuses: string[] = requested.flatMap(mapStatusFilterToDb);
      clauses.push(`status = any(${addParam(dbStatuses)}::text[])`);
    }

    const rows = await this.runtime.query<TriggerRunRow>(
      `select * from trigger_runs where ${clauses.join(" and ")} order by created_at asc, id asc`,
      params,
    );
    return Promise.all(rows.rows.map((row) => this.buildRunSnapshot(this.runtime, row)));
  }

  async pauseRun(runId: string, now: Date): Promise<PauseRunResult | undefined> {
    return this.runtime.transaction(async (tx) => {
      const run = await this.lockOrgScopedRunIfPresent(tx, runId);
      if (run === undefined || (run.status !== "running" && run.status !== "waiting")) {
        return undefined;
      }
      const running = await tx.query<WorkflowStepRunRow>(
        `select * from workflow_step_runs
         where trigger_run_id = $1 and status = 'running'
         order by ordinal asc, attempt asc
         for update`,
        [run.id],
      );
      const cancelledExecutions = running.rows.map(stepExecutionId);
      if (running.rows.length > 0) {
        await tx.query(
          `update workflow_step_runs
           set status = 'cancelled', failure_reason = 'paused', completed_at = $2
           where trigger_run_id = $1 and status = 'running'`,
          [run.id, now],
        );
      }
      const nextData = updateStateData(run.state_data, { updatedAt: now.toISOString() });
      const updated = await tx.query<TriggerRunRow>(
        `update trigger_runs
         set status = 'paused', state_data = $2
         where id = $1
         returning *`,
        [run.id, nextData],
      );
      for (const step of running.rows) {
        await this.wakeNextInLine(tx, run, step.step_id, placesFreed(), now);
      }
      return {
        run: await this.buildRunSnapshot(tx, updated.rows[0]!),
        cancelledExecutions,
      };
    });
  }

  async resumeRun(runId: string, now: Date): Promise<ResumeRunResult | undefined> {
    return this.runtime.transaction(async (tx) => {
      // Lock-free read of immutable (project_id, subject_key) so the key advisory lock is always
      // acquired BEFORE `trigger_runs FOR UPDATE`, matching every other run-ending path.
      await this.lockKeyForRunBeforeRowLock(tx, runId);
      const run = await this.lockOrgScopedRunIfPresent(tx, runId);
      if (run === undefined || run.status !== "paused") {
        return undefined;
      }
      const stateData = readStateData(run.state_data);
      if (stateData.pendingEnd !== undefined) {
        const finished = await this.endRunOnClient(tx, run, stateData.pendingEnd, now);
        return { action: "ended", finished };
      }
      const waitingCurrent = await tx.query<{ id: string }>(
        `select id from workflow_step_runs
         where trigger_run_id = $1 and step_id = $2 and status = 'waiting'
         limit 1`,
        [run.id, run.current_state ?? ""],
      );
      const nextStatus = waitingCurrent.rows[0] !== undefined ? "waiting" : "running";
      const nextData = updateStateData(run.state_data, { updatedAt: now.toISOString() });
      const updated = await tx.query<TriggerRunRow>(
        `update trigger_runs
         set status = $2, state_data = $3
         where id = $1
         returning *`,
        [run.id, nextStatus, nextData],
      );
      return {
        action: "resumed",
        run: await this.buildRunSnapshot(tx, updated.rows[0]!),
      };
    });
  }

  async cancelRun(input: CancelRunInput): Promise<CancelRunResult | undefined> {
    return this.runtime.transaction(async (tx) => {
      await this.lockKeyForRunBeforeRowLock(tx, input.runId);
      const run = await this.lockOrgScopedRunIfPresent(tx, input.runId);
      if (run === undefined || isTerminalTriggerRunStatus(run.status)) {
        return undefined;
      }
      const { cancelledExecutions, runningStepIds } = await this.cancelLiveAttemptsOnClient(
        tx,
        run.id,
        input.reason,
        input.now,
      );
      const finished = await this.endRunOnClient(
        tx,
        run,
        { status: "cancelled", terminalReason: input.reason },
        input.now,
      );
      for (const stepId of runningStepIds) {
        await this.wakeNextInLine(tx, run, stepId, placesFreed(), input.now);
      }
      return { ...finished, cancelledExecutions };
    });
  }

  async transitionState(input: TransitionStateInput): Promise<TransitionStateResult | undefined> {
    return this.runtime.transaction(async (tx) => {
      if (input.next.kind === "end") {
        await this.lockKeyForRunBeforeRowLock(tx, input.runId);
      }
      const run = await this.lockOrgScopedRunIfPresent(tx, input.runId);
      if (
        run === undefined ||
        isTerminalTriggerRunStatus(run.status) ||
        !input.expectedStatus.includes(fromDbRunStatus(run.status))
      ) {
        return undefined;
      }
      if (input.expectedState !== undefined && run.current_state !== input.expectedState) {
        return undefined;
      }
      if (input.next.kind === "continue") {
        const nextData = updateStateData(run.state_data, { updatedAt: input.now.toISOString() });
        delete nextData.pendingEnd;
        const nextStatus = run.status === "paused" ? "paused" : "running";
        const updated = await tx.query<TriggerRunRow>(
          `update trigger_runs
           set status = $2, current_state = $3, state_data = $4
           where id = $1
           returning *`,
          [run.id, nextStatus, input.next.stateId, nextData],
        );
        return {
          run: await this.buildRunSnapshot(tx, updated.rows[0]!),
          cancelledExecutions: [],
        };
      }
      const reason = input.next.end.terminalReason ?? input.next.end.status;
      const { cancelledExecutions, runningStepIds } = await this.cancelLiveAttemptsOnClient(
        tx,
        run.id,
        reason,
        input.now,
      );
      const ended = await this.endRunOnClient(tx, run, input.next.end, input.now);
      for (const stepId of runningStepIds) {
        await this.wakeNextInLine(tx, run, stepId, placesFreed(), input.now);
      }
      return {
        run: ended.run,
        ended,
        cancelledExecutions,
      };
    });
  }

  async beginStepAttempt(input: BeginStepAttemptInput): Promise<StepAttemptRecord> {
    return this.runtime.transaction(async (tx) => {
      if (input.limits !== undefined) {
        await this.lockStepLimits(tx, input.runId, input.stepId);
      }
      const run = await this.lockOrgScopedRunOnClient(tx, input.runId);
      if (run.status !== "running" && run.status !== "waiting") {
        // Ephemeral refusal: paused/queued/ended runs never insert rows, increment loops, or mutate state_data.
        const reason =
          readStateData(run.state_data).terminalReason ??
          run.failure_reason ??
          fromDbRunStatus(run.status);
        return {
          id: randomUUID(),
          runId: run.id,
          stepId: input.stepId,
          attempt: run.loop_counts?.[input.stepId] ?? 0,
          executionId: randomUUID(),
          status: "cancelled",
          error: reason,
          activeLeases: [],
          startedAt: new Date(input.now.getTime()),
          finishedAt: new Date(input.now.getTime()),
        };
      }
      const existingActive = await tx.query<{ id: string }>(
        `select id from workflow_step_runs
         where trigger_run_id = $1 and step_id = $2 and status in ('running', 'waiting')
         limit 1
         for update`,
        [input.runId, input.stepId],
      );
      if (existingActive.rows[0] !== undefined) {
        throw new Error(
          `step "${input.stepId}" already has an active attempt on run "${input.runId}"`,
        );
      }

      const loopCounts: Record<string, number> =
        run.loop_counts === null ? {} : { ...run.loop_counts };
      const visit = (loopCounts[input.stepId] ?? 0) + 1;
      loopCounts[input.stepId] = visit;
      const { row: step, dbAttempt } = await this.insertWaitingAttempt(tx, run, input.stepId);
      const runState = readStateData(run.state_data);
      const nextVisits = withAttemptVisit(runState.attemptVisits, step.id, visit, dbAttempt);
      const nextData = updateStateData(run.state_data, {
        updatedAt: input.now.toISOString(),
        ...(nextVisits === undefined ? {} : { attemptVisits: nextVisits }),
      });
      await tx.query(`update trigger_runs set loop_counts = $2, state_data = $3 where id = $1`, [
        run.id,
        loopCounts,
        nextData,
      ]);
      return this.admitAttempt(
        tx,
        { ...run, loop_counts: loopCounts, state_data: { ...nextData } },
        step,
        input.limits,
        input.now,
      );
    });
  }

  async setAttemptLeases(attemptId: string, leases: readonly ActiveAuthLease[]): Promise<void> {
    const params: unknown[] = [attemptId, JSON.stringify(leases)];
    const existsClause = this.stepRunExistsOrgScopeClause(params);
    await this.runtime.query(
      `update workflow_step_runs set active_leases = $2 where id = $1${existsClause}`,
      params,
    );
  }

  async setAttemptExecutionId(
    attemptId: string,
    executionId: string,
  ): Promise<SetAttemptExecutionIdResult> {
    // Fast no-write path for the common case where executionId matches the pre-assigned durable ID.
    const readParams: unknown[] = [attemptId];
    const readScope = this.runOrgScopeClauses(readParams, "runs");
    const quick = await this.runtime.query<{
      step_status: WorkflowStepRunRow["status"];
      execution_id: string | null;
      step_failure_reason: string | null;
      run_status: TriggerRunRow["status"];
      run_failure_reason: string | null;
      run_state_data: Record<string, unknown> | null;
    }>(
      `select
         steps.status as step_status,
         steps.execution_id,
         steps.failure_reason as step_failure_reason,
         runs.status as run_status,
         runs.failure_reason as run_failure_reason,
         runs.state_data as run_state_data
       from workflow_step_runs steps
       join trigger_runs runs on runs.id = steps.trigger_run_id
       where steps.id = $1 and ${readScope.join(" and ")}`,
      readParams,
    );
    const snapshot = quick.rows[0];
    if (snapshot === undefined) {
      return { active: false, reason: "cancelled" };
    }
    if (
      snapshot.step_status === "succeeded" ||
      snapshot.step_status === "failed" ||
      snapshot.step_status === "timed_out"
    ) {
      return { active: true };
    }
    if (snapshot.execution_id === executionId) {
      if (snapshot.step_status === "running" && snapshot.run_status === "running") {
        return { active: true };
      }
      return {
        active: false,
        reason:
          snapshot.step_failure_reason ??
          readStateData(snapshot.run_state_data).terminalReason ??
          snapshot.run_failure_reason ??
          fromDbRunStatus(snapshot.run_status),
      };
    }

    // Execution ID changed: lock trigger_runs first, then workflow_step_runs, so a racing
    // cancelRun/pauseRun never misses the persisted execution ID.
    return this.runtime.transaction(async (tx) => {
      const params: unknown[] = [attemptId];
      const scopeClauses = this.runOrgScopeClauses(params);
      const runRows = await tx.query<TriggerRunRow>(
        `select * from trigger_runs
         where id = (select trigger_run_id from workflow_step_runs where id = $1)
           and ${scopeClauses.join(" and ")}
         for update`,
        params,
      );
      const run = runRows.rows[0];
      if (run === undefined) {
        return { active: false, reason: "cancelled" };
      }
      const stepRows = await tx.query<WorkflowStepRunRow>(
        `select * from workflow_step_runs where id = $1 and trigger_run_id = $2 for update`,
        [attemptId, run.id],
      );
      const step = stepRows.rows[0];
      if (step === undefined) {
        return { active: false, reason: "cancelled" };
      }
      if (step.status === "succeeded" || step.status === "failed" || step.status === "timed_out") {
        return { active: true };
      }
      if (
        (step.status === "running" || step.status === "cancelled") &&
        step.execution_id !== executionId
      ) {
        await tx.query(`update workflow_step_runs set execution_id = $2 where id = $1`, [
          step.id,
          executionId,
        ]);
      }
      if (step.status === "running" && run.status === "running") {
        return { active: true };
      }
      return {
        active: false,
        reason:
          step.failure_reason ??
          readStateData(run.state_data).terminalReason ??
          run.failure_reason ??
          fromDbRunStatus(run.status),
      };
    });
  }

  async suspendStepAttempt(
    attemptId: string,
    wait: StepWaitSpec,
    now: Date,
  ): Promise<StepAttemptRecord | undefined> {
    return this.runtime.transaction(async (tx) => {
      const locked = await this.lockAttemptOnClient(tx, attemptId);
      if (locked === undefined || locked.step.status !== "running") return undefined;
      const { run, step } = locked;
      const parked = await this.parkAttempt(tx, run, step, wait, now);
      await this.wakeNextInLine(tx, run, step.step_id, placesFreed(wait), now);
      return parked;
    });
  }

  async resumeStepAttempt(
    attemptId: string,
    options: ResumeStepAttemptOptions = {},
  ): Promise<StepAttemptRecord | undefined> {
    const { limits } = options;
    const now = resumeTime(options);
    return this.runtime.transaction(async (tx) => {
      if (limits !== undefined) {
        const found = await tx.query<WorkflowStepRunRow>(
          `select * from workflow_step_runs where id = $1`,
          [attemptId],
        );
        const attempt = found.rows[0];
        if (attempt === undefined) return undefined;
        await this.lockStepLimits(tx, attempt.trigger_run_id, attempt.step_id);
      }
      const locked = await this.lockAttemptOnClient(tx, attemptId);
      if (locked === undefined || locked.step.status !== "waiting") return undefined;
      return this.admitAttempt(tx, locked.run, locked.step, limits, now);
    });
  }

  async callWorkflow(input: CallWorkflowInput): Promise<AcceptWorkflowRunResult | undefined> {
    return this.runtime.transaction(async (tx) => {
      // Lock-free read of caller org/project to resolve callee scope and acquire target key lock
      // BEFORE any `trigger_runs FOR UPDATE`.
      const callerParams: unknown[] = [input.runId];
      const callerClauses = this.runOrgScopeClauses(callerParams);
      const callerPeek = await tx.query<{
        organization_id: string;
        project_id: string;
        configuration_revision_id: string;
      }>(
        `select organization_id, project_id, configuration_revision_id
         from trigger_runs
         where id = $1 and ${callerClauses.join(" and ")}`,
        callerParams,
      );
      const callerMeta = callerPeek.rows[0];
      if (callerMeta === undefined) return undefined;

      const targetMeta = await this.resolveCalleeTargetMeta(
        tx,
        callerMeta,
        input.target.workflowId,
      );
      if (input.target.key !== undefined) {
        await this.lockWorkflowKey(tx, targetMeta.projectId, input.target.key);
      }

      const callerRun = await this.lockOrgScopedRunIfPresent(tx, input.runId);
      if (
        callerRun === undefined ||
        (callerRun.status !== "running" && callerRun.status !== "waiting")
      ) {
        return undefined;
      }
      const attemptRows = await tx.query<WorkflowStepRunRow>(
        `select * from workflow_step_runs where id = $1 and trigger_run_id = $2 for update`,
        [input.attemptId, callerRun.id],
      );
      const callerStep = attemptRows.rows[0];
      if (callerStep === undefined || callerStep.status !== "running") {
        return undefined;
      }

      const providerEventReceiptId = await this.ensureSyntheticReceipt(
        tx,
        targetMeta.organizationId,
        targetMeta.projectId,
        input.target,
        "workflow.call",
      );
      const targetScope: ResolvedTargetScope = {
        organizationId: targetMeta.organizationId,
        projectId: targetMeta.projectId,
        configurationRevisionId: targetMeta.configurationRevisionId,
        providerEventReceiptId,
        runtime: targetMeta.runtime,
        triggerContext: {
          provider: "manual",
          source: "workflow.call",
          callerRunId: callerRun.id,
          callerStepId: callerStep.step_id,
          inputs: input.target.inputs,
        },
        outputContext: { provider: "manual" },
      };
      const accepted = await this.acceptRunOnLockedKey(tx, input.target, targetScope);
      const wait: StepWaitSpec = {
        kind: "workflow",
        workflowId: input.target.workflowId,
        targetRunId: accepted.run.id,
        ...(input.wakeAt === undefined ? {} : { wakeAt: input.wakeAt }),
      };
      await this.parkAttempt(tx, callerRun, callerStep, wait, input.target.now);
      await this.wakeNextInLine(
        tx,
        callerRun,
        callerStep.step_id,
        placesFreed(wait),
        input.target.now,
      );

      if (accepted.action === "started" || accepted.action === "replaced") {
        await nudgeWorkflowRun(tx, accepted.run.id, input.target.now);
      }
      if (accepted.action === "kept" && isTerminalWorkflowStatus(accepted.run.status)) {
        await nudgeWorkflowRun(tx, callerRun.id, input.target.now);
      }
      return accepted;
    });
  }

  async settleStepAttempt(
    input: SettleStepAttemptInput,
  ): Promise<SettleStepAttemptResult | undefined> {
    return this.runtime.transaction(async (tx) => {
      if (input.next.kind === "end") {
        await this.lockKeyForRunBeforeRowLock(tx, input.runId);
      }
      const target = await this.lockSettleableTargetOnClient(tx, input);
      if (target === undefined) return undefined;

      const { run, step, settledGate, resolvedLastGate } = target;
      await this.recordSettledAttemptOnClient(tx, run, step, input.attempt, input.now);

      const statePatch: Partial<StoredStateData> = {
        updatedAt: input.now.toISOString(),
        ...(resolvedLastGate === undefined ? {} : { lastGate: resolvedLastGate }),
      };
      return this.applySettlementNextOnClient(
        tx,
        run,
        step,
        input.next,
        input.now,
        statePatch,
        settledGate,
      );
    });
  }

  private async lockSettleableTargetOnClient(
    tx: QueryHandle,
    input: SettleStepAttemptInput,
  ): Promise<
    | {
        run: TriggerRunRow;
        step: WorkflowStepRunRow;
        settledGate?: WorkflowGateRecord;
        resolvedLastGate?: StoredStateData["lastGate"];
      }
    | undefined
  > {
    const run = await this.lockOrgScopedRunIfPresent(tx, input.runId);
    const allowPaused = input.allowPaused ?? true;
    const runStatusOk =
      run !== undefined &&
      (run.status === "running" ||
        run.status === "waiting" ||
        (run.status === "paused" && allowPaused));
    if (!runStatusOk) return undefined;

    const stepRows = await tx.query<WorkflowStepRunRow>(
      `select * from workflow_step_runs where id = $1 and trigger_run_id = $2 for update`,
      [input.attemptId, run.id],
    );
    const step = stepRows.rows[0];
    if (step === undefined || (step.status !== "running" && step.status !== "waiting")) {
      return undefined;
    }

    if (input.expectedTargetRunId !== undefined) {
      if (step.status !== "waiting") return undefined;
      // IS NOT DISTINCT FROM handles expectedTargetRunId: null after ON DELETE SET NULL.
      const matchingWait = await tx.query<{ id: string }>(
        `select id from workflow_waits
         where step_attempt_id = $1
           and kind = 'workflow'
           and target_run_id is not distinct from $2::uuid
         for update`,
        [step.id, input.expectedTargetRunId],
      );
      if (matchingWait.rows[0] === undefined) return undefined;
    }

    if (input.gate === undefined) {
      return { run, step };
    }
    const appliedGate = await this.applyGateSettlementOnClient(tx, run.id, step.id, input.gate);
    if (appliedGate === undefined) return undefined;
    return {
      run,
      step,
      settledGate: appliedGate.gate,
      ...(appliedGate.lastGate === undefined ? {} : { resolvedLastGate: appliedGate.lastGate }),
    };
  }

  private async recordSettledAttemptOnClient(
    tx: QueryHandle,
    run: TriggerRunRow,
    step: WorkflowStepRunRow,
    attempt: SettleStepAttemptInput["attempt"],
    now: Date,
  ): Promise<void> {
    const wasRunning = step.status === "running";
    await tx.query(
      `update workflow_step_runs
       set status = $3,
           outcome = $4,
           output = $5,
           failure_reason = $6,
           completed_at = $7
       where id = $1 and trigger_run_id = $2`,
      [
        step.id,
        run.id,
        toDbStepStatus(attempt.status),
        attempt.status === "completed" ? attempt.outcome : null,
        attempt.status === "completed" && attempt.output !== undefined
          ? JSON.stringify(attempt.output)
          : null,
        attempt.status === "failed" || attempt.status === "cancelled"
          ? (attempt.error ?? null)
          : null,
        now,
      ],
    );
    await tx.query(`delete from workflow_waits where step_attempt_id = $1`, [step.id]);
    if (wasRunning) {
      await this.wakeNextInLine(tx, run, step.step_id, placesFreed(), now);
    }
  }

  private async applySettlementNextOnClient(
    tx: QueryHandle,
    run: TriggerRunRow,
    step: WorkflowStepRunRow,
    next: SettleStepAttemptInput["next"],
    now: Date,
    statePatch: Partial<StoredStateData>,
    settledGate: WorkflowGateRecord | undefined,
  ): Promise<SettleStepAttemptResult> {
    const gatePart = settledGate === undefined ? {} : { gate: settledGate };
    if (next.kind === "none") {
      const nextData = updateStateData(run.state_data, statePatch);
      const updated = await tx.query<TriggerRunRow>(
        `update trigger_runs set state_data = $2 where id = $1 returning *`,
        [run.id, nextData],
      );
      return { run: await this.buildRunSnapshot(tx, updated.rows[0]!), ...gatePart };
    }
    if (next.kind === "retry") {
      const visit = attemptVisit(run.state_data, step.id, step.attempt);
      const { row: retryStep, dbAttempt } = await this.insertWaitingAttempt(tx, run, step.step_id);
      const nextVisits = withAttemptVisit(
        readStateData(run.state_data).attemptVisits,
        retryStep.id,
        visit,
        dbAttempt,
      );
      const nextData = updateStateData(run.state_data, {
        ...statePatch,
        ...(nextVisits === undefined ? {} : { attemptVisits: nextVisits }),
      });
      await this.upsertWaitOnClient(tx, run.id, retryStep.id, retryStep.step_id, next.wait);
      const nextStatus = run.status === "paused" ? "paused" : "waiting";
      const updated = await tx.query<TriggerRunRow>(
        `update trigger_runs
         set status = $2, current_state = $3, state_data = $4
         where id = $1
         returning *`,
        [run.id, nextStatus, step.step_id, nextData],
      );
      return { run: await this.buildRunSnapshot(tx, updated.rows[0]!), ...gatePart };
    }
    if (next.kind === "continue") {
      const nextData = updateStateData(run.state_data, statePatch);
      delete nextData.pendingEnd;
      const nextStatus = run.status === "paused" ? "paused" : "running";
      const updated = await tx.query<TriggerRunRow>(
        `update trigger_runs
         set status = $2, current_state = $3, state_data = $4
         where id = $1
         returning *`,
        [run.id, nextStatus, next.stateId, nextData],
      );
      return { run: await this.buildRunSnapshot(tx, updated.rows[0]!), ...gatePart };
    }
    if (run.status === "paused") {
      const nextData = updateStateData(run.state_data, {
        ...statePatch,
        pendingEnd: structuredClone(next.end),
      });
      const updated = await tx.query<TriggerRunRow>(
        `update trigger_runs set state_data = $2 where id = $1 returning *`,
        [run.id, nextData],
      );
      return { run: await this.buildRunSnapshot(tx, updated.rows[0]!), ...gatePart };
    }
    const ended = await this.endRunOnClient(tx, run, next.end, now, statePatch);
    return { run: ended.run, ended, ...gatePart };
  }

  async listSuspendedWaits(
    kind?: StepWaitSpec["kind"],
    options?: { readonly includePaused?: boolean },
  ): Promise<readonly SuspendedWaitRecord[]> {
    const allowedRunStatuses =
      options?.includePaused === true ? ["waiting", "paused"] : ["waiting"];
    const params: unknown[] = [allowedRunStatuses];
    const clauses: string[] = [
      `steps.status = 'waiting'`,
      `runs.status = any($1::text[])`,
      ...this.runScopeClauses(params, "runs"),
    ];
    if (kind !== undefined) {
      params.push(kind);
      clauses.push(`waits.kind = $${String(params.length)}`);
    }
    const rows = await this.runtime.query<WorkflowWaitRow>(
      `select waits.*
       from workflow_waits waits
       join workflow_step_runs steps on steps.id = waits.step_attempt_id
       join trigger_runs runs on runs.id = waits.trigger_run_id
       where ${clauses.join(" and ")}
       order by waits.created_at asc, waits.id asc`,
      params,
    );
    return rows.rows.map(toSuspendedWaitRecord);
  }

  /**
   * Due waits in scope. A store scoped to a revision lists only that revision's, since its engine
   * cannot move another's runs.
   */
  async findExpiredWaits(now: Date): Promise<readonly SuspendedWaitRecord[]> {
    const params: unknown[] = [now];
    const scopeClauses = this.runScopeClauses(params, "runs");
    if (this.scope.configurationRevisionId !== undefined) {
      params.push(this.scope.configurationRevisionId);
      scopeClauses.push(`runs.configuration_revision_id = $${String(params.length)}`);
    }
    const rows = await this.runtime.query<WorkflowWaitRow>(
      `select waits.*
       from workflow_waits waits
       join workflow_step_runs steps on steps.id = waits.step_attempt_id
       join trigger_runs runs on runs.id = waits.trigger_run_id
       where steps.status = 'waiting'
         and runs.status = 'waiting'
         and waits.wake_at is not null
         and waits.wake_at <= $1
         and ${scopeClauses.join(" and ")}
       order by waits.wake_at asc, waits.id asc`,
      params,
    );
    return rows.rows.map(toSuspendedWaitRecord);
  }

  async findNextStepLimitWait(
    workflowId: string,
    stepId: string,
    reasons: readonly StepLimitWaitReason[],
  ): Promise<SuspendedWaitRecord | undefined> {
    const { organizationId, projectId } = this.scope;
    if (organizationId === undefined || projectId === undefined) {
      throw new Error(
        "HubWorkflowStore requires organizationId and projectId scope to find a step limit wait",
      );
    }
    const workflow = { organizationId, projectId, workflowId };
    const row = await this.findStepLimitWaitRow(this.runtime, workflow, stepId, reasons);
    return row === undefined ? undefined : toSuspendedWaitRecord(row);
  }

  async openGate(input: OpenGateInput): Promise<WorkflowGateRecord | undefined> {
    return this.runtime.transaction(async (tx) => {
      const run = await this.lockOrgScopedRunIfPresent(tx, input.runId);
      if (run === undefined || (run.status !== "running" && run.status !== "waiting")) {
        return undefined;
      }
      const stepRows = await tx.query<WorkflowStepRunRow>(
        `select * from workflow_step_runs where id = $1 and trigger_run_id = $2 for update`,
        [input.attemptId, run.id],
      );
      const step = stepRows.rows[0];
      if (step === undefined || step.status !== "running") {
        return undefined;
      }
      const rows = await tx.query<WorkflowGateRow>(
        `insert into workflow_gates
           (trigger_run_id, workflow_id, step_id, step_attempt_id, title, summary, recommended, choices, status, opened_at, expires_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, 'open', $9, $10)
         returning *`,
        [
          input.runId,
          input.workflowId,
          input.stepId,
          input.attemptId,
          input.title,
          input.summary ?? null,
          input.recommended ?? null,
          JSON.stringify(input.choices),
          input.openedAt,
          input.expiresAt ?? null,
        ],
      );
      const gate = toGateRecord(rows.rows[0]!);
      const wait: StepWaitSpec = {
        kind: "gate",
        gateId: gate.id,
        ...(gate.expiresAt === undefined ? {} : { wakeAt: gate.expiresAt }),
      };
      await this.parkAttempt(tx, run, step, wait, input.openedAt);
      await this.wakeNextInLine(tx, run, step.step_id, placesFreed(wait), input.openedAt);
      return gate;
    });
  }

  async getGate(gateId: string): Promise<WorkflowGateRecord | undefined> {
    const params: unknown[] = [gateId];
    const scopeClauses = this.runOrgScopeClauses(params, "runs");
    const rows = await this.runtime.query<WorkflowGateRow>(
      `select gates.*
       from workflow_gates gates
       join trigger_runs runs on runs.id = gates.trigger_run_id
       where gates.id = $1 and ${scopeClauses.join(" and ")}`,
      params,
    );
    return rows.rows[0] === undefined ? undefined : toGateRecord(rows.rows[0]);
  }

  async listOpenGates(filter?: ListOpenGatesFilter): Promise<readonly WorkflowGateRecord[]> {
    const params: unknown[] = [];
    const clauses: string[] = [`gates.status = 'open'`, ...this.runScopeClauses(params, "runs")];
    const addParam = (value: unknown): string => {
      params.push(value);
      return `$${String(params.length)}`;
    };
    if (filter?.workflowId !== undefined) {
      clauses.push(`gates.workflow_id = ${addParam(filter.workflowId)}`);
    }
    if (filter?.runId !== undefined) {
      clauses.push(`gates.trigger_run_id = ${addParam(filter.runId)}`);
    }
    const rows = await this.runtime.query<WorkflowGateRow>(
      `select gates.*
       from workflow_gates gates
       join trigger_runs runs on runs.id = gates.trigger_run_id
       where ${clauses.join(" and ")}
       order by gates.opened_at asc, gates.id asc`,
      params,
    );
    return rows.rows.map(toGateRecord);
  }

  async revertUnstartedAttempt(
    runId: string,
    attemptId: string,
    decrementLoopStepId?: string,
  ): Promise<void> {
    await this.runtime.transaction(async (tx) => {
      const run = await this.lockOrgScopedRunOnClient(tx, runId);
      const stepRows = await tx.query<WorkflowStepRunRow>(
        `select * from workflow_step_runs where id = $1 and trigger_run_id = $2 for update`,
        [attemptId, runId],
      );
      const step = stepRows.rows[0];
      if (step === undefined || step.status !== "running" || step.agent_execution_id !== null) {
        return;
      }
      await tx.query(`delete from workflow_waits where step_attempt_id = $1`, [attemptId]);
      await tx.query(`delete from workflow_step_runs where id = $1`, [attemptId]);
      const prevData = readStateData(run.state_data);
      const removedVisit = withoutAttemptVisit(prevData.attemptVisits, attemptId);
      if (decrementLoopStepId !== undefined || removedVisit.changed) {
        const nextLoops: Record<string, number> =
          run.loop_counts === null ? {} : { ...run.loop_counts };
        if (decrementLoopStepId !== undefined) {
          const prevCount = nextLoops[decrementLoopStepId] ?? 0;
          if (prevCount <= 1) {
            delete nextLoops[decrementLoopStepId];
          } else {
            nextLoops[decrementLoopStepId] = prevCount - 1;
          }
        }
        if (removedVisit.changed) {
          const nextData = readStateData(run.state_data);
          if (removedVisit.attemptVisits === undefined) {
            delete nextData.attemptVisits;
          } else {
            nextData.attemptVisits = removedVisit.attemptVisits;
          }
          await tx.query(
            `update trigger_runs set loop_counts = $2, state_data = $3 where id = $1`,
            [runId, nextLoops, nextData],
          );
        } else {
          await tx.query(`update trigger_runs set loop_counts = $2 where id = $1`, [
            runId,
            nextLoops,
          ]);
        }
      }
    });
  }

  /**
   * Acquires `workflow-key:<projectId>:<key>` before any `trigger_runs FOR UPDATE`.
   * Keyed only by stable `project_id` + `subject_key` (never trigger name) so renames survive.
   */
  private lockWorkflowKey(tx: TransactionHandle, projectId: string, key: string): Promise<void> {
    return this.locks.withTxLock(tx, `workflow-key:${projectId}:${key}`);
  }

  private async lockKeyForRunBeforeRowLock(tx: TransactionHandle, runId: string): Promise<void> {
    const params: unknown[] = [runId];
    const scopeClauses = this.runOrgScopeClauses(params);
    const meta = await tx.query<{ project_id: string; subject_key: string | null }>(
      `select project_id, subject_key
       from trigger_runs
       where id = $1 and ${scopeClauses.join(" and ")}`,
      params,
    );
    const row = meta.rows[0];
    if (row !== undefined && row.subject_key !== null) {
      await this.lockWorkflowKey(tx, row.project_id, row.subject_key);
    }
  }

  private async acceptRunOnLockedKey(
    tx: QueryHandle,
    input: AcceptWorkflowRunInput,
    scope: ResolvedTargetScope,
  ): Promise<AcceptWorkflowRunResult> {
    if (input.key !== undefined) {
      const existingActive = await this.findActiveRunForKeyOnClient(tx, scope.projectId, input.key);
      if (existingActive !== undefined) {
        if (input.onConflict.active === "keep") {
          return { action: "kept", run: await this.buildRunSnapshot(tx, existingActive) };
        }
        if (input.onConflict.active === "queue") {
          const queued = await this.insertTriggerRunOnClient(tx, input, scope, "queued");
          if (!queued.inserted) {
            return { action: "kept", run: await this.buildRunSnapshot(tx, queued.row) };
          }
          return { action: "queued", run: await this.buildRunSnapshot(tx, queued.row) };
        }
        // `active === "replace"`: cancel old run first so `trigger_runs_v2_active_key_unique`
        // permits inserting the replacement, then migrate waiting callers to the new run ID.
        const { cancelledRun, cancelledExecutions } = await this.supersedeRunOnClient(
          tx,
          existingActive,
          input.now,
        );
        const started = await this.insertTriggerRunOnClient(tx, input, scope, "running");
        if (!started.inserted) {
          return { action: "kept", run: await this.buildRunSnapshot(tx, started.row) };
        }
        await tx.query(
          `update workflow_waits
           set target_run_id = $2
           where kind = 'workflow' and target_run_id = $1`,
          [existingActive.id, started.row.id],
        );
        await nudgeWorkflowRun(tx, started.row.id, input.now);
        return {
          action: "replaced",
          run: await this.buildRunSnapshot(tx, started.row),
          cancelledRun,
          cancelledExecutions,
        };
      }

      if (input.onConflict.success === "keep") {
        const lastFinished = await this.findLastFinishedRunForKeyOnClient(
          tx,
          scope.projectId,
          input.key,
        );
        if (lastFinished?.status === "succeeded") {
          return { action: "kept", run: await this.buildRunSnapshot(tx, lastFinished) };
        }
      }
    }

    const inserted = await this.insertTriggerRunOnClient(tx, input, scope, "running");
    if (!inserted.inserted) {
      return { action: "kept", run: await this.buildRunSnapshot(tx, inserted.row) };
    }
    return { action: "started", run: await this.buildRunSnapshot(tx, inserted.row) };
  }

  private async supersedeRunOnClient(
    tx: QueryHandle,
    run: TriggerRunRow,
    now: Date,
  ): Promise<{ cancelledRun: WorkflowRunSnapshot; cancelledExecutions: readonly string[] }> {
    const reason = "superseded_by_new_run";
    const { cancelledExecutions, runningStepIds, runningAgentExecutionIds } =
      await this.cancelLiveAttemptsOnClient(tx, run.id, reason, now);
    await this.persistPendingAgentStopsOnClient(tx, runningAgentExecutionIds, reason, now);
    await tx.query(`delete from workflow_waits where trigger_run_id = $1`, [run.id]);
    await tx.query(
      `update workflow_gates set status = 'cancelled' where trigger_run_id = $1 and status = 'open'`,
      [run.id],
    );
    await tx.query(`delete from workflow_wakeups where trigger_run_id = $1`, [run.id]);
    const nextData = updateStateData(run.state_data, {
      terminalReason: reason,
      updatedAt: now.toISOString(),
    });
    delete nextData.pendingEnd;
    delete nextData.pendingSignals;
    delete nextData.lastWaitPollAt;
    const updated = await tx.query<TriggerRunRow>(
      `update trigger_runs
       set status = 'cancelled',
           finish_outcome = null,
           failure_reason = $2,
           state_data = $3,
           completed_at = $4::timestamptz
       where id = $1
         and status in ('queued', 'running', 'waiting', 'paused')
       returning *`,
      [run.id, reason, nextData, now],
    );
    for (const stepId of runningStepIds) {
      await this.wakeNextInLine(tx, run, stepId, placesFreed(), now);
    }
    return {
      cancelledRun: await this.buildRunSnapshot(tx, updated.rows[0] ?? run),
      cancelledExecutions,
    };
  }

  private async persistPendingAgentStopsOnClient(
    tx: QueryHandle,
    agentExecutionIds: readonly string[],
    reason: string,
    now: Date,
  ): Promise<void> {
    if (agentExecutionIds.length === 0) return;
    await tx.query(
      `update agent_executions
       set status = 'failed',
           completed_at = coalesce(completed_at, $2::timestamptz),
           result = coalesce(result, $3::jsonb),
           hub_action = case
             when daemon_id is null then null
             when coalesce((launch_intent ->> 'autoArchive')::boolean, false) then 'archive'
             else 'interrupt'
           end,
           hub_action_completed_at = case
             when daemon_id is null then $2::timestamptz
             else null
           end
       where id = any($1::uuid[])
         and status in ('spawning', 'running')`,
      [agentExecutionIds, now, JSON.stringify({ status: "failed", reason })],
    );
  }

  private async cancelLiveAttemptsOnClient(
    tx: QueryHandle,
    runId: string,
    reason: string,
    now: Date,
  ): Promise<{
    cancelledExecutions: readonly string[];
    runningStepIds: readonly string[];
    runningAgentExecutionIds: readonly string[];
  }> {
    const live = await tx.query<WorkflowStepRunRow>(
      `select * from workflow_step_runs
       where trigger_run_id = $1 and status in ('pending', 'running', 'waiting')
       order by ordinal asc, attempt asc
       for update`,
      [runId],
    );
    const running = live.rows.filter((row) => row.status === "running");
    const cancelledExecutions = running.map(stepExecutionId);
    const runningStepIds = running.map((row) => row.step_id);
    const runningAgentExecutionIds = running.flatMap((row) =>
      row.agent_execution_id === null ? [] : [row.agent_execution_id],
    );
    if (live.rows.length > 0) {
      await tx.query(
        `update workflow_step_runs
         set status = 'cancelled', failure_reason = $2, completed_at = $3
         where trigger_run_id = $1 and status in ('pending', 'running', 'waiting')`,
        [runId, reason, now],
      );
    }
    return { cancelledExecutions, runningStepIds, runningAgentExecutionIds };
  }

  private async endRunOnClient(
    tx: QueryHandle,
    run: TriggerRunRow,
    end: WorkflowRunEnd,
    now: Date,
    extraStatePatch: Partial<StoredStateData> = {},
  ): Promise<FinishRunResult> {
    const dbStatus = toDbRunStatus(end.status);
    const notifyTerminal =
      dbStatus !== "skipped" &&
      (dbStatus !== "cancelled" || end.terminalReason === "whole_run_timeout");
    const finishOutcome =
      end.status === "succeeded" || end.status === "skipped" ? end.finishOutcome : null;
    const nextData: StoredStateData = {
      ...readStateData(run.state_data),
      ...extraStatePatch,
      updatedAt: now.toISOString(),
      ...(end.terminalReason === undefined ? {} : { terminalReason: end.terminalReason }),
      ...(end.terminalOutputs === undefined ? {} : { terminalOutputs: end.terminalOutputs }),
    };
    delete nextData.pendingEnd;
    delete nextData.pendingSignals;
    delete nextData.lastWaitPollAt;

    await tx.query(
      `update workflow_gates set status = 'cancelled' where trigger_run_id = $1 and status = 'open'`,
      [run.id],
    );
    const updated = await tx.query<TriggerRunRow>(
      `update trigger_runs
       set status = $2,
           finish_outcome = $3,
           state_data = $4,
           failure_reason = case when $5::text is not null then $5 else failure_reason end,
           values = case when $6::jsonb is not null then $6 else values end,
           completed_at = $7::timestamptz,
           terminal_notification_pending_at = case
             when $8::boolean then coalesce(terminal_notification_pending_at, $7::timestamptz)
             else terminal_notification_pending_at
           end,
           terminal_notification_lease_expires_at = case
             when $8::boolean then null::timestamptz
             else terminal_notification_lease_expires_at
           end
       where id = $1
       returning *`,
      [
        run.id,
        dbStatus,
        finishOutcome,
        nextData,
        end.terminalReason ?? null,
        end.terminalOutputs === undefined ? null : JSON.stringify(end.terminalOutputs),
        now,
        notifyTerminal,
      ],
    );
    const endedRow = updated.rows[0]!;
    await tx.query(`delete from workflow_wakeups where trigger_run_id = $1`, [run.id]);
    await tx.query(`delete from workflow_waits where trigger_run_id = $1`, [run.id]);

    const waitingCallerRows = await tx.query<WorkflowWaitRow>(
      `select waits.*
       from workflow_waits waits
       join workflow_step_runs steps on steps.id = waits.step_attempt_id
       join trigger_runs runs on runs.id = waits.trigger_run_id
       where waits.kind = 'workflow'
         and waits.target_run_id = $1
         and steps.status = 'waiting'
         and runs.status = 'waiting'
       order by waits.created_at asc, waits.id asc`,
      [run.id],
    );
    const waitingCallers = waitingCallerRows.rows.map(toSuspendedWaitRecord);
    for (const caller of waitingCallers) {
      await nudgeWorkflowRun(tx, caller.runId, now);
    }

    const promotedRun = await this.promoteQueuedRunOnClient(tx, endedRow, now);
    if (promotedRun !== undefined) {
      await nudgeWorkflowRun(tx, promotedRun.id, now);
    }

    return {
      run: await this.buildRunSnapshot(tx, endedRow),
      waitingCallers,
      ...(promotedRun === undefined ? {} : { promotedRun }),
    };
  }

  /**
   * Promotes the oldest `queued` run on `(project_id, subject_key)` ONLY if no active run
   * currently holds the key (so cancelling a queued run while an active run is running never
   * violates `trigger_runs_v2_active_key_unique`).
   */
  private async promoteQueuedRunOnClient(
    tx: QueryHandle,
    endedRun: TriggerRunRow,
    now: Date,
  ): Promise<WorkflowRunSnapshot | undefined> {
    if (endedRun.subject_key === null) return undefined;
    const active = await this.findActiveRunForKeyOnClient(
      tx,
      endedRun.project_id,
      endedRun.subject_key,
    );
    if (active !== undefined) return undefined;

    const queuedRows = await tx.query<TriggerRunRow>(
      `select * from trigger_runs
       where project_id = $1
         and subject_key = $2
         and workflow_version = 2
         and outcome = 'accepted'
         and status = 'queued'
       order by created_at asc, id asc
       limit 1
       for update skip locked`,
      [endedRun.project_id, endedRun.subject_key],
    );
    const queued = queuedRows.rows[0];
    if (queued === undefined) return undefined;

    const nextData = updateStateData(queued.state_data, { updatedAt: now.toISOString() });
    const nextDeadlineAt = runDeadlineAt(readStateData(queued.state_data), now);
    const promoted = await tx.query<TriggerRunRow>(
      `update trigger_runs
       set status = 'running', state_data = $2, deadline_at = $3
       where id = $1 and status = 'queued'
       returning *`,
      [queued.id, nextData, nextDeadlineAt],
    );
    if (promoted.rows[0] === undefined) return undefined;
    return this.buildRunSnapshot(tx, promoted.rows[0]);
  }

  private async applyGateSettlementOnClient(
    tx: QueryHandle,
    runId: string,
    attemptId: string,
    settlement: GateSettlement,
  ): Promise<{ gate: WorkflowGateRecord; lastGate?: StoredStateData["lastGate"] } | undefined> {
    const locked = await tx.query<WorkflowGateRow>(
      `select * from workflow_gates
       where id = $1 and trigger_run_id = $2 and step_attempt_id = $3 and status = 'open'
       for update`,
      [settlement.gateId, runId, attemptId],
    );
    if (locked.rows[0] === undefined) return undefined;

    if (settlement.status === "resolved") {
      const { resolution } = settlement;
      const updated = await tx.query<WorkflowGateRow>(
        `update workflow_gates
         set status = 'resolved',
             resolved_choice = $2,
             resolved_note = $3,
             resolved_actor = $4,
             resolved_at = $5
         where id = $1
         returning *`,
        [
          settlement.gateId,
          resolution.choice,
          resolution.note ?? null,
          resolution.actor ?? null,
          resolution.resolvedAt,
        ],
      );
      return {
        gate: toGateRecord(updated.rows[0]!),
        lastGate: {
          choice: resolution.choice,
          note: resolution.note ?? null,
          actor: resolution.actor ?? null,
        },
      };
    }

    const updated = await tx.query<WorkflowGateRow>(
      `update workflow_gates set status = 'expired' where id = $1 returning *`,
      [settlement.gateId],
    );
    return { gate: toGateRecord(updated.rows[0]!) };
  }

  private async insertWaitingAttempt(
    tx: QueryHandle,
    run: TriggerRunRow,
    stepId: string,
  ): Promise<{ row: WorkflowStepRunRow; dbAttempt: number }> {
    const attemptStats = await tx.query<{ max_attempt: number; max_ordinal: number }>(
      `select
         coalesce((select max(attempt) from workflow_step_runs where trigger_run_id = $1 and step_id = $2), 0)::int as max_attempt,
         coalesce((select max(ordinal) from workflow_step_runs where trigger_run_id = $1), -1)::int as max_ordinal`,
      [run.id, stepId],
    );
    const dbAttempt = (attemptStats.rows[0]?.max_attempt ?? 0) + 1;
    const ordinal = (attemptStats.rows[0]?.max_ordinal ?? -1) + 1;
    const stepRowId = randomUUID();
    const executionId = durableExecutionId({
      triggerRunId: run.id,
      configurationRevisionId: run.configuration_revision_id,
      triggerName: run.configured_trigger_name,
      workflowStepRunId: stepRowId,
    });
    const inserted = await tx.query<WorkflowStepRunRow>(
      `insert into workflow_step_runs
         (id, trigger_run_id, step_id, attempt, ordinal, execution_id, status, active_leases)
       values ($1, $2, $3, $4, $5, $6, 'waiting', '[]'::jsonb)
       returning *`,
      [stepRowId, run.id, stepId, dbAttempt, ordinal, executionId],
    );
    return { row: inserted.rows[0]!, dbAttempt };
  }

  /**
   * Serializes the admissions of one limited step across workers. Take it before locking any run,
   * so two admissions cannot each hold a lock the other needs.
   */
  private async lockStepLimits(tx: TransactionHandle, runId: string, stepId: string) {
    const params: unknown[] = [runId];
    const scopeClauses = this.runOrgScopeClauses(params);
    const found = await tx.query<TriggerRunRow>(
      `select * from trigger_runs where id = $1 and ${scopeClauses.join(" and ")}`,
      params,
    );
    const run = found.rows[0];
    if (run === undefined) return;
    await this.locks.withTxLock(
      tx,
      `workflow-step-limit:${run.organization_id}:${run.project_id}:${run.configured_trigger_name}:${stepId}`,
    );
  }

  /**
   * The one way an attempt starts, new or resumed. With `limits`, one that is over a limit is parked.
   */
  private async admitAttempt(
    tx: QueryHandle,
    run: TriggerRunRow,
    step: WorkflowStepRunRow,
    limits: StepLimitsIR | undefined,
    now: Date | undefined,
  ): Promise<StepAttemptRecord> {
    const visit = attemptVisit(run.state_data, step.id, step.attempt);
    const admission =
      limits === undefined || now === undefined
        ? UNLIMITED_ADMISSION
        : decideLiveAdmission(limits, await this.readStepUsage(tx, run, step, limits, now), now);
    if (admission.kind === "park") {
      return this.parkAttempt(tx, run, step, admission.wait, admission.at);
    }
    await tx.query(
      `update trigger_runs
       set status = 'running', current_state = $2, state_data = $3
       where id = $1 and status in ('running', 'waiting')`,
      [
        run.id,
        step.step_id,
        now === undefined
          ? run.state_data
          : updateStateData(run.state_data, { updatedAt: now.toISOString() }),
      ],
    );
    await tx.query(`delete from workflow_waits where step_attempt_id = $1`, [step.id]);
    const started = await tx.query<WorkflowStepRunRow>(
      `update workflow_step_runs
       set status = 'running', started_at = coalesce($2::timestamptz, started_at, now())
       where id = $1
       returning *`,
      [step.id, now ?? null],
    );
    const { wake } = admission;
    if (wake !== undefined) {
      await this.wakeNextInLine(tx, run, step.step_id, wake.reasons, wake.at);
    }
    return toStepAttemptRecord(started.rows[0]!, visit);
  }

  private async upsertWaitOnClient(
    tx: QueryHandle,
    runId: string,
    stepAttemptId: string,
    stepId: string,
    wait: StepWaitSpec,
  ): Promise<void> {
    const fields = waitSpecColumns(wait);
    // Updating in place keeps `created_at`, which is the attempt's place in line.
    await tx.query(
      `insert into workflow_waits
         (trigger_run_id, step_attempt_id, step_id, kind, integration_id, step_name, wait_key, target_workflow_id, target_run_id, gate_id, wait_input, wake_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       on conflict (step_attempt_id) do update
       set kind = excluded.kind,
           integration_id = excluded.integration_id,
           step_name = excluded.step_name,
           wait_key = excluded.wait_key,
           target_workflow_id = excluded.target_workflow_id,
           target_run_id = excluded.target_run_id,
           gate_id = excluded.gate_id,
           wait_input = excluded.wait_input,
           wake_at = excluded.wake_at`,
      [
        runId,
        stepAttemptId,
        stepId,
        wait.kind,
        fields.integrationId,
        fields.stepName,
        fields.waitKey,
        fields.targetWorkflowId,
        fields.targetRunId,
        fields.gateId,
        fields.waitInput,
        fields.wakeAt,
      ],
    );
  }

  /**
   * Parks an attempt and its run on `wait`. Parking on `pending` means the attempt never started,
   * so it loses its `started_at` and takes nothing from a `pace` window.
   */
  private async parkAttempt(
    tx: QueryHandle,
    run: TriggerRunRow,
    step: WorkflowStepRunRow,
    wait: StepWaitSpec,
    now: Date,
  ): Promise<StepAttemptRecord> {
    await this.upsertWaitOnClient(tx, run.id, step.id, step.step_id, wait);
    await tx.query(
      `update trigger_runs set status = 'waiting', current_state = $2, state_data = $3 where id = $1`,
      [run.id, step.step_id, updateStateData(run.state_data, { updatedAt: now.toISOString() })],
    );
    const parked = await tx.query<WorkflowStepRunRow>(
      `update workflow_step_runs
       set status = 'waiting', started_at = case when $2::boolean then null else started_at end
       where id = $1
       returning *`,
      [step.id, wait.kind === "pending"],
    );
    return toStepAttemptRecord(
      parked.rows[0]!,
      attemptVisit(run.state_data, step.id, step.attempt),
      wait,
    );
  }

  private async readStepUsage(
    tx: QueryHandle,
    run: TriggerRunRow,
    step: WorkflowStepRunRow,
    limits: StepLimitsIR,
    now: Date,
  ): Promise<StepUsage> {
    // Only non-terminal runs hold concurrency slots; pace counts all starts in the window.
    const counted = await tx.query<StepUsageRow>(
      `select
         count(*) filter (
           where steps.status = 'running' and runs.status in ('running', 'waiting', 'paused')
         )::int as running,
         count(*) filter (
           where steps.status <> 'skipped' and steps.started_at > $6
         )::int as starts,
         min(steps.started_at) filter (
           where steps.status <> 'skipped' and steps.started_at > $6
         ) as oldest_start
       from trigger_runs runs
       join workflow_step_runs steps on steps.trigger_run_id = runs.id
       where runs.workflow_version = 2
         and runs.organization_id = $1
         and runs.project_id = $2
         and runs.configured_trigger_name = $3
         and steps.step_id = $4
         and steps.id <> $5`,
      [
        run.organization_id,
        run.project_id,
        run.configured_trigger_name,
        step.step_id,
        step.id,
        paceWindowStart(limits, now),
      ],
    );
    const { running, starts, oldest_start: oldestStart } = counted.rows[0]!;
    return { running, starts, oldestStart };
  }

  /** The wait of the longest-parked attempt of a step held for one of `reasons`. */
  private async findStepLimitWaitRow(
    handle: QueryHandle,
    workflow: LimitedWorkflow,
    stepId: string,
    reasons: readonly StepLimitWaitReason[],
  ): Promise<WorkflowWaitRow | undefined> {
    const found = await handle.query<WorkflowWaitRow>(
      `select waits.*
       from workflow_waits waits
       join workflow_step_runs steps on steps.id = waits.step_attempt_id
       join trigger_runs runs on runs.id = waits.trigger_run_id
       where runs.workflow_version = 2
         and runs.organization_id = $1
         and runs.project_id = $2
         and runs.configured_trigger_name = $3
         and runs.status = 'waiting'
         and steps.step_id = $4
         and steps.status = 'waiting'
         and waits.kind = 'pending'
         and waits.wait_key = any($5)
       order by waits.created_at asc, waits.id asc
       limit 1`,
      [workflow.organizationId, workflow.projectId, workflow.workflowId, stepId, reasons],
    );
    return found.rows[0];
  }

  /**
   * Queues the run next in line behind a limit of `stepId`, in the transaction that made room, so
   * the wakeup survives a crash before the engine sends its own.
   */
  private async wakeNextInLine(
    tx: QueryHandle,
    run: TriggerRunRow,
    stepId: string,
    reasons: readonly StepLimitWaitReason[],
    now: Date,
  ): Promise<void> {
    const workflow = {
      organizationId: run.organization_id,
      projectId: run.project_id,
      workflowId: run.configured_trigger_name,
    };
    const next = await this.findStepLimitWaitRow(tx, workflow, stepId, reasons);
    if (next !== undefined) await nudgeWorkflowRun(tx, next.trigger_run_id, now);
  }

  /** Organization-only scope (never projectId) for ID-addressed operations and cross-project calls. */
  private runOrgScopeClauses(params: unknown[], alias?: string): string[] {
    const prefix = alias === undefined ? "" : `${alias}.`;
    const clauses: string[] = [`${prefix}workflow_version = 2`];
    if (this.scope.organizationId !== undefined) {
      params.push(this.scope.organizationId);
      clauses.push(`${prefix}organization_id = $${String(params.length)}`);
    }
    return clauses;
  }

  /** Collection scope that also filters by projectId when the store is project-scoped. */
  private runScopeClauses(params: unknown[], alias?: string): string[] {
    const clauses = this.runOrgScopeClauses(params, alias);
    const prefix = alias === undefined ? "" : `${alias}.`;
    if (this.scope.projectId !== undefined) {
      params.push(this.scope.projectId);
      clauses.push(`${prefix}project_id = $${String(params.length)}`);
    }
    return clauses;
  }

  private stepRunExistsOrgScopeClause(params: unknown[]): string {
    const clauses = this.runOrgScopeClauses(params, "runs");
    return ` and exists (select 1 from trigger_runs runs where runs.id = workflow_step_runs.trigger_run_id and ${clauses.join(" and ")})`;
  }

  private async lockOrgScopedRunIfPresent(
    tx: QueryHandle,
    runId: string,
  ): Promise<TriggerRunRow | undefined> {
    const params: unknown[] = [runId];
    const scopeClauses = this.runOrgScopeClauses(params);
    const runRows = await tx.query<TriggerRunRow>(
      `select * from trigger_runs where id = $1 and ${scopeClauses.join(" and ")} for update`,
      params,
    );
    const row = runRows.rows[0];
    return row === undefined || row.outcome === "rejected" ? undefined : row;
  }

  private async lockOrgScopedRunOnClient(tx: QueryHandle, runId: string): Promise<TriggerRunRow> {
    const run = await this.lockOrgScopedRunIfPresent(tx, runId);
    if (run === undefined) {
      throw new Error(`run "${runId}" not found`);
    }
    return run;
  }

  /**
   * Locks an attempt's run before the attempt, the order every other writer uses. Resolves to
   * `undefined` unless the run can still change its wait state: waiting or running.
   */
  private async lockAttemptOnClient(
    tx: QueryHandle,
    attemptId: string,
  ): Promise<{ run: TriggerRunRow; step: WorkflowStepRunRow } | undefined> {
    const params: unknown[] = [attemptId];
    const scopeClauses = this.runOrgScopeClauses(params);
    const runRows = await tx.query<TriggerRunRow>(
      `select * from trigger_runs
       where id = (select trigger_run_id from workflow_step_runs where id = $1)
         and ${scopeClauses.join(" and ")}
       for update`,
      params,
    );
    const run = runRows.rows[0];
    if (run === undefined || (run.status !== "running" && run.status !== "waiting")) {
      return undefined;
    }
    const stepRows = await tx.query<WorkflowStepRunRow>(
      `select * from workflow_step_runs where id = $1 for update`,
      [attemptId],
    );
    const step = stepRows.rows[0];
    return step === undefined ? undefined : { run, step };
  }

  private async resolveCalleeTargetMeta(
    tx: QueryHandle,
    caller: {
      organization_id: string;
      project_id: string;
      configuration_revision_id: string;
    },
    workflowId: string,
  ): Promise<{
    organizationId: string;
    projectId: string;
    configurationRevisionId: string;
    runtime: RecordedRuntime;
  }> {
    if (this.scope.targetWorkflows !== undefined) {
      const pinned = this.scope.targetWorkflows.get(workflowId);
      if (pinned === undefined) {
        throw new Error(`target workflow "${workflowId}" is not pinned in call scope`);
      }
      return {
        organizationId: caller.organization_id,
        projectId: pinned.projectId,
        configurationRevisionId: pinned.configurationRevisionId,
        runtime: recordRuntime(pinned.maxRuntimeMs),
      };
    }
    const rows = await tx.query<{
      project_id: string;
      configuration_revision_id: string;
      workflow_ir: WorkflowIR | null;
    }>(
      `select
         triggers.runtime_project_id as project_id,
         projects.active_configuration_revision_id as configuration_revision_id,
         revisions.workflow_ir
       from organization_triggers triggers
       join projects on projects.id = triggers.runtime_project_id
       left join project_configuration_revisions revisions
         on revisions.id = projects.active_configuration_revision_id
       where triggers.organization_id = $1
         and triggers.format = 'workflow_v2'
         and triggers.name = $2
         and triggers.runtime_project_id is not null
         and projects.active_configuration_revision_id is not null
       limit 1`,
      [caller.organization_id, workflowId],
    );
    const target = rows.rows[0];
    if (target !== undefined) {
      return {
        organizationId: caller.organization_id,
        projectId: target.project_id,
        configurationRevisionId: target.configuration_revision_id,
        runtime: recordRuntime(target.workflow_ir?.maxRuntimeMs),
      };
    }
    return {
      organizationId: caller.organization_id,
      projectId: this.scope.projectId ?? caller.project_id,
      configurationRevisionId:
        this.scope.configurationRevisionId ?? caller.configuration_revision_id,
      runtime: this.scope.runtime ?? {},
    };
  }

  private async resolveAcceptanceScope(
    tx: TransactionHandle,
    input: AcceptWorkflowRunInput,
  ): Promise<ResolvedTargetScope | { existingRun: WorkflowRunSnapshot }> {
    const { organizationId, projectId, configurationRevisionId, defaultReceiptId } = this.scope;
    if (
      organizationId === undefined ||
      projectId === undefined ||
      configurationRevisionId === undefined
    ) {
      throw new Error(
        "HubWorkflowStore requires organizationId, projectId, and configurationRevisionId scope to accept new runs",
      );
    }

    if (defaultReceiptId !== undefined) {
      await this.locks.withTxLock(
        tx,
        `workflow-receipt:${projectId}:${input.workflowId}:${defaultReceiptId}`,
      );
      const existing = await tx.query<TriggerRunRow>(
        `select * from trigger_runs
         where provider_event_receipt_id = $1
           and project_id = $2
           and configured_trigger_name = $3
         limit 1`,
        [defaultReceiptId, projectId, input.workflowId],
      );
      if (existing.rows[0] !== undefined) {
        return { existingRun: await this.buildRunSnapshot(tx, existing.rows[0]) };
      }
      return {
        organizationId,
        projectId,
        configurationRevisionId,
        providerEventReceiptId: defaultReceiptId,
        runtime: this.scope.runtime ?? {},
        triggerContext: this.scope.triggerContext,
        outputContext: this.scope.outputContext,
        conversation: this.scope.conversation,
      };
    }

    const providerEventReceiptId = await this.ensureSyntheticReceipt(
      tx,
      organizationId,
      projectId,
      input,
    );
    return {
      organizationId,
      projectId,
      configurationRevisionId,
      providerEventReceiptId,
      runtime: this.scope.runtime ?? {},
      triggerContext: this.scope.triggerContext,
      outputContext: this.scope.outputContext,
      conversation: this.scope.conversation,
    };
  }

  private async ensureSyntheticReceipt(
    tx: QueryHandle,
    organizationId: string,
    projectId: string,
    input: AcceptWorkflowRunInput,
    sourceOverride?: string,
  ): Promise<string> {
    const syntheticId = randomUUID();
    const source = sourceOverride ?? input.event?.type ?? "manual.workflow";
    const rawProvider = source.split(".", 1)[0] ?? "manual";
    const provider = VALID_RECEIPT_PROVIDERS.has(rawProvider) ? rawProvider : "manual";
    const baseDeliveryId =
      sourceOverride !== undefined
        ? `${sourceOverride}:${syntheticId}`
        : (input.event?.id ?? syntheticId);
    const inserted = await tx.query<{ id: string }>(
      `insert into provider_event_receipts
         (id, organization_id, provider, delivery_id, source, payload, received_at)
       values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (organization_id, delivery_id) do nothing
       returning id`,
      [
        syntheticId,
        organizationId,
        provider,
        baseDeliveryId,
        source,
        JSON.stringify(input.event?.payload ?? input.inputs ?? {}),
        input.now,
      ],
    );
    if (inserted.rows[0] !== undefined) {
      return inserted.rows[0].id;
    }
    const existing = await tx.query<{ id: string }>(
      `select id from provider_event_receipts
       where organization_id = $1 and delivery_id = $2
       limit 1`,
      [organizationId, baseDeliveryId],
    );
    const existingId = existing.rows[0]?.id;
    if (existingId !== undefined) {
      const collision = await tx.query<{ id: string }>(
        `select id from trigger_runs
         where provider_event_receipt_id = $1
           and project_id = $2
           and configured_trigger_name = $3
         limit 1`,
        [existingId, projectId, input.workflowId],
      );
      if (collision.rows[0] === undefined) {
        return existingId;
      }
    }
    const uniqueId = randomUUID();
    await tx.query(
      `insert into provider_event_receipts
         (id, organization_id, provider, delivery_id, source, payload, received_at)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [
        uniqueId,
        organizationId,
        provider,
        `${baseDeliveryId}:${uniqueId}`,
        source,
        JSON.stringify(input.event?.payload ?? input.inputs ?? {}),
        input.now,
      ],
    );
    return uniqueId;
  }

  private async findActiveRunForKeyOnClient(
    tx: QueryHandle,
    projectId: string,
    key: string,
  ): Promise<TriggerRunRow | undefined> {
    const rows = await tx.query<TriggerRunRow>(
      `select * from trigger_runs
       where project_id = $1
         and subject_key = $2
         and workflow_version = 2
         and outcome = 'accepted'
         and status in ('running', 'waiting', 'paused')
       order by created_at desc, id desc
       limit 1
       for update`,
      [projectId, key],
    );
    return rows.rows[0];
  }

  private async findLastFinishedRunForKeyOnClient(
    tx: QueryHandle,
    projectId: string,
    key: string,
  ): Promise<TriggerRunRow | undefined> {
    const rows = await tx.query<TriggerRunRow>(
      `select * from trigger_runs
       where project_id = $1
         and subject_key = $2
         and workflow_version = 2
         and outcome = 'accepted'
         and status in ('succeeded', 'failed', 'timed_out', 'skipped', 'cancelled')
       order by completed_at desc nulls last, id desc
       limit 1`,
      [projectId, key],
    );
    return rows.rows[0];
  }

  private async insertTriggerRunOnClient(
    tx: QueryHandle,
    input: AcceptWorkflowRunInput,
    scope: ResolvedTargetScope,
    status: "running" | "queued",
  ): Promise<{ row: TriggerRunRow; inserted: boolean }> {
    const deadlineAt = runDeadlineAt(scope.runtime, input.now);
    const stateData = buildInitialStateData(input, scope.runtime);
    const triggerContext = scope.triggerContext ?? input.event?.payload ?? {};
    const outputContext = scope.outputContext ?? {};
    const conversation = scope.conversation ?? null;
    const inserted = await tx.query<TriggerRunRow>(
      `insert into trigger_runs
         (organization_id, project_id, configuration_revision_id, provider_event_receipt_id,
          configured_trigger_name, workflow_version, subject_key, current_state, loop_counts, state_data,
          conversation, outcome, status, finish_outcome, prompt, inputs, values, trigger_context, output_context,
          deadline_at, created_at)
       values ($1, $2, $3, $4, $5, 2, $6, $7, '{}'::jsonb, $8, $9, 'accepted', $10, null, $11, $12, $13, $14, $15, $16, $17)
       on conflict (provider_event_receipt_id, project_id, configured_trigger_name) do nothing
       returning *`,
      [
        scope.organizationId,
        scope.projectId,
        scope.configurationRevisionId,
        scope.providerEventReceiptId,
        input.workflowId,
        input.key ?? null,
        input.initialState,
        stateData,
        conversation,
        status,
        input.event?.prompt ?? "",
        input.inputs,
        {},
        triggerContext,
        outputContext,
        deadlineAt,
        input.now,
      ],
    );
    if (inserted.rows[0] !== undefined) {
      return { row: inserted.rows[0], inserted: true };
    }
    const existing = await tx.query<TriggerRunRow>(
      `select * from trigger_runs
       where provider_event_receipt_id = $1
         and project_id = $2
         and configured_trigger_name = $3
       limit 1`,
      [scope.providerEventReceiptId, scope.projectId, input.workflowId],
    );
    return { row: existing.rows[0]!, inserted: false };
  }

  private async buildRunSnapshot(
    handle: QueryHandle,
    row: TriggerRunRow,
  ): Promise<WorkflowRunSnapshot> {
    const [stepsResult, waitsResult] = await Promise.all([
      handle.query<WorkflowStepRunRow>(
        `select * from workflow_step_runs
         where trigger_run_id = $1 and status <> 'pending'
         order by ordinal asc, attempt asc`,
        [row.id],
      ),
      handle.query<WorkflowWaitRow>(`select * from workflow_waits where trigger_run_id = $1`, [
        row.id,
      ]),
    ]);
    const waitsByAttempt = new Map<string, StepWaitSpec>(
      waitsResult.rows.map((wait) => [wait.step_attempt_id, toStepWaitSpec(wait)]),
    );
    const data = readStateData(row.state_data);
    const attempts = stepsResult.rows.map((step) =>
      toStepAttemptRecord(
        step,
        attemptVisit(row.state_data, step.id, step.attempt),
        waitsByAttempt.get(step.id),
      ),
    );
    const status = fromDbRunStatus(row.status);
    const updatedAt =
      data.updatedAt !== undefined
        ? new Date(data.updatedAt)
        : (row.completed_at ?? row.created_at);
    const terminalReason = data.terminalReason ?? row.failure_reason ?? undefined;
    const event = data.event === undefined ? undefined : deserializeEvent(data.event);
    return {
      id: row.id,
      workflowId: data.workflowId ?? row.configured_trigger_name,
      status,
      ...(row.subject_key === null ? {} : { key: row.subject_key }),
      inputs: data.event === undefined ? inputContext(row.inputs) : (row.inputs ?? {}),
      ...(event === undefined ? {} : { event }),
      currentState: row.current_state ?? "",
      loopCounts: row.loop_counts ?? {},
      attempts,
      ...(data.lastGate === undefined ? {} : { lastGate: data.lastGate }),
      ...(row.finish_outcome === null ? {} : { finishOutcome: row.finish_outcome }),
      ...(terminalReason === undefined ? {} : { terminalReason }),
      ...(data.terminalOutputs === undefined ? {} : { terminalOutputs: data.terminalOutputs }),
      createdAt: row.created_at,
      updatedAt,
      ...(row.completed_at === null ? {} : { completedAt: row.completed_at }),
    };
  }
}

function buildInitialStateData(
  input: AcceptWorkflowRunInput,
  runtime: RecordedRuntime,
): StoredStateData {
  return {
    workflowId: input.workflowId,
    ...runtime,
    ...(input.event === undefined ? {} : { event: serializeEvent(input.event) }),
    updatedAt: input.now.toISOString(),
  };
}

function isTerminalWorkflowStatus(status: WorkflowRunStatus): boolean {
  return (
    status === "succeeded" || status === "failed" || status === "skipped" || status === "cancelled"
  );
}

function mapStatusFilterToDb(status: WorkflowRunStatus): readonly string[] {
  if (status === "failed") return ["failed", "timed_out"];
  return [status];
}

function toDbRunStatus(status: WorkflowRunStatus): TriggerRunRow["status"] {
  return status;
}

function fromDbRunStatus(status: TriggerRunRow["status"]): WorkflowRunStatus {
  if (status === "timed_out" || status === "rejected") return "failed";
  return status;
}

function toDbStepStatus(
  status: SettleStepAttemptInput["attempt"]["status"],
): WorkflowStepRunRow["status"] {
  return status === "completed" ? "succeeded" : status;
}

function fromDbStepStatus(status: WorkflowStepRunRow["status"]): StepAttemptStatus {
  if (status === "succeeded") return "completed";
  if (status === "pending") return "running";
  if (status === "skipped") return "cancelled";
  return status;
}

function stepExecutionId(row: WorkflowStepRunRow): string {
  return row.execution_id ?? row.agent_execution_id ?? row.id;
}

function toStepAttemptRecord(
  row: WorkflowStepRunRow,
  visit: number,
  wait?: StepWaitSpec,
): StepAttemptRecord {
  const status = fromDbStepStatus(row.status);
  return {
    id: row.id,
    runId: row.trigger_run_id,
    stepId: row.step_id,
    attempt: visit,
    executionId: stepExecutionId(row),
    status,
    ...(row.outcome === null ? {} : { outcome: row.outcome }),
    ...(row.output === null ? {} : { output: row.output }),
    ...(row.failure_reason === null ? {} : { error: row.failure_reason }),
    ...(wait === undefined || status !== "waiting" ? {} : { wait }),
    activeLeases: Array.isArray(row.active_leases) ? row.active_leases : [],
    // An attempt parked before it started has no start of its own.
    startedAt: row.started_at ?? new Date(0),
    ...(row.completed_at === null ? {} : { finishedAt: row.completed_at }),
  };
}

function waitSpecColumns(wait: StepWaitSpec): {
  integrationId: string | null;
  stepName: string | null;
  waitKey: string | null;
  targetWorkflowId: string | null;
  targetRunId: string | null;
  gateId: string | null;
  waitInput: JsonObject | null;
  wakeAt: Date | null;
} {
  switch (wait.kind) {
    case "integration":
      return {
        integrationId: wait.integrationId,
        stepName: wait.stepName,
        waitKey: wait.waitKey,
        targetWorkflowId: null,
        targetRunId: null,
        gateId: null,
        waitInput: wait.input,
        wakeAt: wait.wakeAt ?? null,
      };
    case "workflow":
      return {
        integrationId: null,
        stepName: null,
        waitKey: null,
        targetWorkflowId: wait.workflowId,
        targetRunId: wait.targetRunId,
        gateId: null,
        waitInput: null,
        wakeAt: wait.wakeAt ?? null,
      };
    case "gate":
      return {
        integrationId: null,
        stepName: null,
        waitKey: null,
        targetWorkflowId: null,
        targetRunId: null,
        gateId: wait.gateId,
        waitInput: null,
        wakeAt: wait.wakeAt ?? null,
      };
    case "sleep":
      return {
        integrationId: null,
        stepName: null,
        waitKey: null,
        targetWorkflowId: null,
        targetRunId: null,
        gateId: null,
        waitInput: null,
        wakeAt: wait.wakeAt,
      };
    case "pending":
      return {
        integrationId: null,
        stepName: null,
        // What the next run in line behind a step limit is found by.
        waitKey: wait.reason,
        targetWorkflowId: null,
        targetRunId: null,
        gateId: null,
        waitInput: { reason: wait.reason },
        wakeAt: wait.wakeAt ?? null,
      };
    default:
      throw new Error("unsupported wait kind");
  }
}

function toStepWaitSpec(row: WorkflowWaitRow): StepWaitSpec {
  switch (row.kind) {
    case "integration":
      return {
        kind: "integration",
        integrationId: row.integration_id ?? "",
        stepName: row.step_name ?? "",
        waitKey: row.wait_key ?? "",
        input: row.wait_input ?? {},
        ...(row.wake_at === null ? {} : { wakeAt: row.wake_at }),
      };
    case "workflow":
      return {
        kind: "workflow",
        workflowId: row.target_workflow_id ?? "",
        targetRunId: row.target_run_id,
        ...(row.wake_at === null ? {} : { wakeAt: row.wake_at }),
      };
    case "gate":
      return {
        kind: "gate",
        gateId: row.gate_id ?? "",
        ...(row.wake_at === null ? {} : { wakeAt: row.wake_at }),
      };
    case "sleep":
      return {
        kind: "sleep",
        wakeAt: row.wake_at ?? new Date(0),
      };
    case "pending": {
      const reason = row.wait_input?.["reason"];
      return {
        kind: "pending",
        reason: typeof reason === "string" ? reason : "",
        ...(row.wake_at === null ? {} : { wakeAt: row.wake_at }),
      };
    }
    default:
      throw new Error("unsupported workflow wait row kind");
  }
}

function toSuspendedWaitRecord(row: WorkflowWaitRow): SuspendedWaitRecord {
  return {
    runId: row.trigger_run_id,
    attemptId: row.step_attempt_id,
    stepId: row.step_id,
    wait: toStepWaitSpec(row),
  };
}

function toGateRecord(row: WorkflowGateRow): WorkflowGateRecord {
  return {
    id: row.id,
    runId: row.trigger_run_id,
    workflowId: row.workflow_id,
    stepId: row.step_id,
    attemptId: row.step_attempt_id,
    title: row.title,
    ...(row.summary === null ? {} : { summary: row.summary }),
    ...(row.recommended === null ? {} : { recommended: row.recommended }),
    choices: row.choices,
    status: row.status,
    openedAt: row.opened_at,
    ...(row.expires_at === null ? {} : { expiresAt: row.expires_at }),
    ...(row.resolved_choice !== null && row.resolved_at !== null
      ? {
          resolution: {
            choice: row.resolved_choice,
            ...(row.resolved_note === null ? {} : { note: row.resolved_note }),
            ...(row.resolved_actor === null ? {} : { actor: row.resolved_actor }),
            resolvedAt: row.resolved_at,
          },
        }
      : {}),
  };
}

function readStateData(raw: Record<string, unknown> | null): StoredStateData {
  return raw === null ? {} : (raw as StoredStateData);
}

function updateStateData(
  raw: Record<string, unknown> | null,
  patch: Partial<StoredStateData>,
): StoredStateData {
  return { ...readStateData(raw), ...patch };
}

export function serializeWorkflowEvent(
  event: NormalizedIntegrationEvent,
): SerializedNormalizedEvent {
  return {
    id: event.id,
    type: event.type,
    ...(event.connection === undefined ? {} : { connection: event.connection }),
    ...(event.actor === undefined ? {} : { actor: event.actor }),
    payload: event.payload,
    ...(event.prompt === undefined ? {} : { prompt: event.prompt }),
    occurredAt: event.occurredAt.toISOString(),
  };
}

export function deserializeWorkflowEvent(
  event: SerializedNormalizedEvent,
): NormalizedIntegrationEvent {
  return {
    id: event.id,
    type: event.type,
    ...(event.connection === undefined ? {} : { connection: event.connection }),
    ...(event.actor === undefined ? {} : { actor: event.actor }),
    payload: event.payload,
    ...(event.prompt === undefined ? {} : { prompt: event.prompt }),
    occurredAt: new Date(event.occurredAt),
  };
}

function serializeEvent(event: NormalizedIntegrationEvent): SerializedNormalizedEvent {
  return serializeWorkflowEvent(event);
}

function deserializeEvent(event: SerializedNormalizedEvent): NormalizedIntegrationEvent {
  return deserializeWorkflowEvent(event);
}
