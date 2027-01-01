import { randomUUID } from "node:crypto";
import type {
  AcceptWorkflowRunInput,
  AcceptWorkflowRunResult,
  ActiveAuthLease,
  BeginStepAttemptInput,
  CompleteStepAttemptInput,
  GateChoiceIR,
  GateResolution,
  JsonObject,
  JsonValue,
  ListOpenGatesFilter,
  ListRunsFilter,
  NormalizedIntegrationEvent,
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

const VALID_RECEIPT_PROVIDERS = new Set([
  "github",
  "slack",
  "discord",
  "linear",
  "manual",
  "schedule",
  "webhook",
]);

export interface HubWorkflowStoreScope {
  readonly organizationId?: string;
  readonly projectId?: string;
  readonly configurationRevisionId?: string;
  readonly defaultReceiptId?: string;
  readonly outputScopeId?: string;
  /** The runtime limit of the workflow whose runs this store accepts; recorded on each run. */
  readonly runtime?: RecordedRuntime;
  readonly triggerContext?: unknown;
  readonly outputContext?: unknown;
  readonly conversation?: Conversation | null;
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
    | "cancelled"
    | "rejected";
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

interface WorkflowOutputRow extends QueryRow {
  scope_id: string;
  workflow_id: string;
  output_key: string;
  payload: JsonObject;
  published_at: Date;
}

interface StoredStateData extends RecordedRuntime {
  workflowId?: string;
  subjectData?: JsonObject;
  event?: SerializedNormalizedEvent;
  pausedFromStatus?: "running" | "waiting";
  lastGate?: { choice: string; note: string | null; actor: string | null };
  terminalReason?: string;
  terminalOutputs?: JsonObject;
  updatedAt?: string;
  pendingSignals?: SerializedNormalizedEvent[];
  lastWaitPollAt?: Record<string, string>;
  /** Loop visit number for step attempts whose logical visit differs from `workflow_step_runs.attempt`. */
  attemptVisits?: AttemptVisits;
}

export interface SerializedNormalizedEvent {
  id: string;
  type: string;
  connection?: string;
  actor?: NormalizedIntegrationEvent["actor"];
  subject?: NormalizedIntegrationEvent["subject"];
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
 * Durable Postgres/PGlite implementation of `@getpaseo/workflows`'s `WorkflowStore`.
 * Strictly isolated to `workflow_version = 2` runs so v1 triggers and v2 workflows never
 * read, lock, or mutate each other's rows.
 */
export class HubWorkflowStore implements HubWorkflowStoreContract {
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
        return { action: "ignored", existingRun: scope.existingRun };
      }
      if (input.subjectKey !== undefined) {
        await this.locks.withTxLock(
          tx,
          `workflow-subject:${scope.projectId}:${input.workflowId}:${input.subjectKey}`,
        );
        const existingActive = await this.findActiveRunForSubjectOnClient(
          tx,
          scope.projectId,
          input.workflowId,
          input.subjectKey,
        );
        if (existingActive !== undefined) {
          const policy = input.onConflict ?? "ignore";
          const existingSnapshot = await this.buildRunSnapshot(tx, existingActive);
          if (policy === "ignore") {
            return { action: "ignored", existingRun: existingSnapshot };
          }
          if (policy === "signal") {
            return { action: "signal", existingRun: existingSnapshot };
          }
          if (policy === "queue") {
            const queued = await this.insertTriggerRunOnClient(tx, input, scope, "queued");
            if (!queued.inserted) {
              return {
                action: "ignored",
                existingRun: await this.buildRunSnapshot(tx, queued.row),
              };
            }
            return { action: "queued", run: await this.buildRunSnapshot(tx, queued.row) };
          }
          if (policy === "cancel_previous") {
            const cancelledRun = await this.cancelRunOnClient(
              tx,
              existingActive,
              "superseded_by_new_run",
              input.now,
            );
            const started = await this.insertTriggerRunOnClient(tx, input, scope, "running");
            if (!started.inserted) {
              return {
                action: "ignored",
                existingRun: await this.buildRunSnapshot(tx, started.row),
              };
            }
            return {
              action: "replaced",
              run: await this.buildRunSnapshot(tx, started.row),
              // Preserve pre-cancellation attempt statuses so callers cancel any in-flight
              // agent executions and revoke their leases.
              cancelledRun: { ...cancelledRun, attempts: existingSnapshot.attempts },
            };
          }
        }
      }

      const inserted = await this.insertTriggerRunOnClient(tx, input, scope, "running");
      if (!inserted.inserted) {
        return {
          action: "ignored",
          existingRun: await this.buildRunSnapshot(tx, inserted.row),
        };
      }
      return { action: "started", run: await this.buildRunSnapshot(tx, inserted.row) };
    });
  }

  async loadRun(runId: string): Promise<WorkflowRunSnapshot | undefined> {
    const params: unknown[] = [runId];
    const scopeClauses = this.runScopeClauses(params);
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
    if (filter?.subjectKey !== undefined) {
      clauses.push(`subject_key = ${addParam(filter.subjectKey)}`);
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

  async dequeueNextRun(
    workflowId: string,
    subjectKey: string,
    now: Date,
  ): Promise<WorkflowRunSnapshot | undefined> {
    const projectScope = this.scope.projectId;
    if (projectScope === undefined) {
      throw new Error("HubWorkflowStore requires projectId scope to dequeue queued runs");
    }
    return this.runtime.transaction(async (tx) => {
      await this.locks.withTxLock(
        tx,
        `workflow-subject:${projectScope}:${workflowId}:${subjectKey}`,
      );
      const active = await this.findActiveRunForSubjectOnClient(
        tx,
        projectScope,
        workflowId,
        subjectKey,
      );
      if (active !== undefined) return undefined;

      const params: unknown[] = [projectScope, workflowId, subjectKey];
      const orgClause =
        this.scope.organizationId === undefined
          ? ""
          : (() => {
              params.push(this.scope.organizationId);
              return ` and organization_id = $${String(params.length)}`;
            })();
      const queuedRows = await tx.query<TriggerRunRow>(
        `select * from trigger_runs
         where project_id = $1
           and configured_trigger_name = $2
           and subject_key = $3
           and workflow_version = 2
           and outcome = 'accepted'
           and status = 'queued'${orgClause}
         order by created_at asc, id asc
         limit 1
         for update skip locked`,
        params,
      );
      const queued = queuedRows.rows[0];
      if (queued === undefined) return undefined;

      const nextData = updateStateData(queued.state_data, { updatedAt: now.toISOString() });
      const nextDeadlineAt = runDeadlineAt(readStateData(queued.state_data), now);
      const updated = await tx.query<TriggerRunRow>(
        `update trigger_runs
         set status = 'running', state_data = $2, deadline_at = $3
         where id = $1 and status = 'queued'
         returning *`,
        [queued.id, nextData, nextDeadlineAt],
      );
      if (updated.rows[0] === undefined) return undefined;
      return this.buildRunSnapshot(tx, updated.rows[0]);
    });
  }

  readonly enforcesStepLimits = true as const;
  readonly supportsStepRetry = true as const;

  async beginStepAttempt(input: BeginStepAttemptInput): Promise<StepAttemptRecord> {
    return this.runtime.transaction(async (tx) => {
      const managed = input.limits !== undefined || input.park !== undefined;
      if (input.limits !== undefined && input.park === undefined) {
        await this.lockStepLimits(tx, input.runId, input.stepId);
      }
      const run = await this.lockScopedRunOnClient(tx, input.runId);
      // With limits or park, admission records an attempt on a paused or ended run as cancelled.
      if (!managed && run.status !== "running") {
        throw new Error(
          `cannot begin step attempt on run "${input.runId}" in status "${run.status}"`,
        );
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
      if (input.incrementLoop) {
        loopCounts[input.stepId] = (loopCounts[input.stepId] ?? 0) + 1;
      }
      const visit = loopCounts[input.stepId] ?? 0;
      const { row: step, dbAttempt } = await this.insertWaitingAttempt(tx, run, input.stepId);
      const runState = readStateData(run.state_data);
      const refusal = managed
        ? refusalForAdmission(
            {
              status: fromDbRunStatus(run.status),
              terminalReason: runState.terminalReason,
              failureReason: run.failure_reason,
            },
            input.now,
          )
        : undefined;
      if (refusal !== undefined) {
        return this.refuseAttempt(tx, run, step, refusal.reason, refusal.at, visit);
      }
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
        { ...run, state_data: { ...nextData } },
        step,
        { limits: input.limits, park: input.park },
        input.now,
      );
    });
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

  async setAttemptLeases(attemptId: string, leases: readonly ActiveAuthLease[]): Promise<void> {
    const params: unknown[] = [attemptId, JSON.stringify(leases)];
    const existsClause = this.stepRunExistsScopeClause(params);
    await this.runtime.query(
      `update workflow_step_runs set active_leases = $2 where id = $1${existsClause}`,
      params,
    );
  }

  async setAttemptExecutionId(attemptId: string, executionId: string): Promise<void> {
    const params: unknown[] = [attemptId, executionId];
    const existsClause = this.stepRunExistsScopeClause(params);
    await this.runtime.query(
      `update workflow_step_runs set execution_id = $2 where id = $1${existsClause}`,
      params,
    );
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
      return this.admitAttempt(tx, locked.run, locked.step, { limits }, now);
    });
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

  /**
   * Serializes the admissions of one limited step across workers. Take it before locking any run,
   * so two admissions cannot each hold a lock the other needs.
   */
  private async lockStepLimits(tx: TransactionHandle, runId: string, stepId: string) {
    const params: unknown[] = [runId];
    const scopeClauses = this.runScopeClauses(params);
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
   * The one way an attempt starts, new or resumed. One whose run has paused or ended is refused,
   * even without `limits`. An explicit `park` holds the attempt without starting it. With
   * `limits`, one that is over a limit is parked.
   */
  private async admitAttempt(
    tx: QueryHandle,
    run: TriggerRunRow,
    step: WorkflowStepRunRow,
    options: {
      readonly limits?: StepLimitsIR | undefined;
      readonly park?: StepWaitSpec | undefined;
    },
    now: Date | undefined,
  ): Promise<StepAttemptRecord> {
    const { limits, park } = options;
    const visit = attemptVisit(run.state_data, step.id, step.attempt);
    const runState = readStateData(run.state_data);
    const at = now ?? new Date();
    const refusal = refusalForAdmission(
      {
        status: fromDbRunStatus(run.status),
        terminalReason: runState.terminalReason,
        failureReason: run.failure_reason,
      },
      at,
    );
    if (refusal !== undefined) {
      return this.refuseAttempt(tx, run, step, refusal.reason, refusal.at, visit);
    }
    if (park !== undefined) {
      if (now === undefined) {
        throw new Error("cannot park step attempt without a timestamp");
      }
      return this.parkAttempt(tx, run, step, park, now);
    }
    const admission =
      limits === undefined || now === undefined
        ? UNLIMITED_ADMISSION
        : decideAdmission({
            run: {
              status: fromDbRunStatus(run.status),
              terminalReason: runState.terminalReason,
              failureReason: run.failure_reason,
            },
            limits,
            usage: await this.readStepUsage(tx, run, step, limits, now),
            now,
          });
    if (admission.kind === "refuse") {
      return this.refuseAttempt(tx, run, step, admission.reason, admission.at, visit);
    }
    if (admission.kind === "park") {
      return this.parkAttempt(tx, run, step, admission.wait, admission.at);
    }
    const updatedRun = await tx.query<TriggerRunRow>(
      `update trigger_runs
       set status = 'running', current_state = $2, state_data = $3
       where id = $1 and status in ('running', 'waiting')
       returning *`,
      [
        run.id,
        step.step_id,
        now === undefined
          ? run.state_data
          : updateStateData(run.state_data, { updatedAt: now.toISOString() }),
      ],
    );
    if (updatedRun.rows[0] === undefined) {
      const currentRun = (
        await tx.query<TriggerRunRow>(`select * from trigger_runs where id = $1`, [run.id])
      ).rows[0];
      if (currentRun === undefined) {
        throw new Error(`run "${run.id}" not found`);
      }
      const currentRefusal = refusalForAdmission(
        {
          status: fromDbRunStatus(currentRun.status),
          terminalReason: readStateData(currentRun.state_data).terminalReason,
          failureReason: currentRun.failure_reason,
        },
        at,
      );
      if (currentRefusal === undefined) {
        throw new Error(
          `cannot admit step attempt "${step.id}" on run "${run.id}" in status "${currentRun.status}"`,
        );
      }
      return this.refuseAttempt(
        tx,
        currentRun,
        step,
        currentRefusal.reason,
        currentRefusal.at,
        visit,
      );
    }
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

  private async refuseAttempt(
    tx: QueryHandle,
    run: TriggerRunRow,
    step: WorkflowStepRunRow,
    reason: string,
    now: Date,
    visit: number,
  ): Promise<StepAttemptRecord> {
    if (attemptVisit(run.state_data, step.id, step.attempt) !== visit) {
      const runState = readStateData(run.state_data);
      const nextVisits = withAttemptVisit(runState.attemptVisits, step.id, visit, step.attempt);
      if (nextVisits !== undefined) {
        const nextData = updateStateData(run.state_data, { attemptVisits: nextVisits });
        await tx.query(`update trigger_runs set state_data = $2 where id = $1`, [run.id, nextData]);
      }
    }
    await tx.query(`delete from workflow_waits where step_attempt_id = $1`, [step.id]);
    const refused = await tx.query<WorkflowStepRunRow>(
      `update workflow_step_runs
       set status = 'cancelled', failure_reason = $2, completed_at = $3
       where id = $1
       returning *`,
      [step.id, reason, now],
    );
    return toStepAttemptRecord(refused.rows[0]!, visit);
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
    const fields = waitSpecColumns(wait);
    // Updating in place keeps `created_at`, which is the attempt's place in line.
    await tx.query(
      `insert into workflow_waits
         (trigger_run_id, step_attempt_id, step_id, kind, integration_id, step_name, wait_key, target_workflow_id, gate_id, wait_input, wake_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       on conflict (step_attempt_id) do update
       set kind = excluded.kind,
           integration_id = excluded.integration_id,
           step_name = excluded.step_name,
           wait_key = excluded.wait_key,
           target_workflow_id = excluded.target_workflow_id,
           gate_id = excluded.gate_id,
           wait_input = excluded.wait_input,
           wake_at = excluded.wake_at`,
      [
        run.id,
        step.id,
        step.step_id,
        wait.kind,
        fields.integrationId,
        fields.stepName,
        fields.waitKey,
        fields.targetWorkflowId,
        fields.gateId,
        fields.waitInput,
        fields.wakeAt,
      ],
    );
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
    // A start stamped after `now` still counts: its worker read the clock later and got here first.
    const counted = await tx.query<StepUsageRow>(
      `select
         count(*) filter (where steps.status = 'running')::int as running,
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

  async completeStepAttempt(input: CompleteStepAttemptInput): Promise<WorkflowRunSnapshot> {
    return this.runtime.transaction(async (tx) => {
      const run = await this.lockScopedRunOnClient(tx, input.runId);
      if (isTerminalTriggerRunStatus(run.status)) {
        return this.buildRunSnapshot(tx, run);
      }
      const found = await tx.query<WorkflowStepRunRow>(
        `select * from workflow_step_runs where id = $1 and trigger_run_id = $2 for update`,
        [input.attemptId, input.runId],
      );
      const step = found.rows[0];
      if (step === undefined) {
        throw new Error(`step attempt "${input.attemptId}" not found on run "${input.runId}"`);
      }
      if (step.status !== "running" && step.status !== "waiting") {
        return this.buildRunSnapshot(tx, run);
      }
      const dbStatus = toDbStepStatus(input.status);
      await tx.query(
        `update workflow_step_runs
         set status = $3,
             outcome = $4,
             output = $5,
             failure_reason = $6,
             completed_at = $7
         where id = $1
           and trigger_run_id = $2`,
        [
          input.attemptId,
          input.runId,
          dbStatus,
          input.outcome ?? null,
          input.output === undefined ? null : JSON.stringify(input.output),
          input.error ?? null,
          input.now,
        ],
      );
      await tx.query(`delete from workflow_waits where step_attempt_id = $1`, [input.attemptId]);
      if (step.status === "running") {
        await this.wakeNextInLine(tx, run, step.step_id, placesFreed(), input.now);
      }

      const nextData = updateStateData(run.state_data, {
        updatedAt: input.now.toISOString(),
      });
      const refreshed = await tx.query<TriggerRunRow>(
        `update trigger_runs
         set state_data = $2
         where id = $1 and status in ('queued', 'running', 'waiting', 'paused')
         returning *`,
        [input.runId, nextData],
      );
      return this.buildRunSnapshot(tx, refreshed.rows[0] ?? run);
    });
  }

  async transitionRun(input: TransitionRunInput): Promise<WorkflowRunSnapshot> {
    return this.runtime.transaction(async (tx) => {
      const run = await this.lockScopedRunOnClient(tx, input.runId);
      if (isTerminalTriggerRunStatus(run.status)) {
        return this.buildRunSnapshot(tx, run);
      }

      const dbStatus = toDbRunStatus(input.status);
      const terminal = isTerminalTriggerRunStatus(dbStatus);
      const notifyTerminal =
        terminal && (dbStatus !== "cancelled" || input.terminalReason === "whole_run_timeout");
      const prevData = readStateData(run.state_data);
      const nextData: StoredStateData = {
        ...prevData,
        updatedAt: input.now.toISOString(),
        ...(input.status === "paused" && input.pausedFromStatus !== undefined
          ? { pausedFromStatus: input.pausedFromStatus }
          : {}),
        ...(input.lastGate !== undefined ? { lastGate: input.lastGate } : {}),
        ...(input.terminalReason !== undefined ? { terminalReason: input.terminalReason } : {}),
        ...(input.terminalOutputs !== undefined ? { terminalOutputs: input.terminalOutputs } : {}),
      };
      if (input.status !== "paused") {
        delete nextData.pausedFromStatus;
      }
      if (terminal) {
        delete nextData.pendingSignals;
        delete nextData.lastWaitPollAt;
      }

      const updated = await tx.query<TriggerRunRow>(
        `update trigger_runs
         set status = $2,
             current_state = coalesce($3, current_state),
             state_data = $4,
             failure_reason = case when $5::text is not null then $5 else failure_reason end,
             values = case when $6::jsonb is not null then $6 else values end,
             completed_at = case when $7::boolean then $8::timestamptz else null end,
             terminal_notification_pending_at = case
               when $9::boolean then coalesce(terminal_notification_pending_at, $8::timestamptz)
               else terminal_notification_pending_at
             end,
             terminal_notification_lease_expires_at = case
               when $9::boolean then null::timestamptz
               else terminal_notification_lease_expires_at
             end
         where id = $1
           and status in ('queued', 'running', 'waiting', 'paused')
         returning *`,
        [
          input.runId,
          dbStatus,
          input.currentState ?? null,
          nextData,
          input.terminalReason ?? null,
          input.terminalOutputs === undefined ? null : JSON.stringify(input.terminalOutputs),
          terminal,
          input.now,
          notifyTerminal,
        ],
      );
      if (updated.rows[0] === undefined) {
        return this.buildRunSnapshot(tx, run);
      }

      if (terminal) {
        await tx.query(`delete from workflow_wakeups where trigger_run_id = $1`, [input.runId]);
        await tx.query(`delete from workflow_waits where trigger_run_id = $1`, [input.runId]);
      }

      return this.buildRunSnapshot(tx, updated.rows[0]);
    });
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

  async publishWorkflowOutput(
    input: PublishedWorkflowOutput,
  ): Promise<readonly SuspendedWaitRecord[]> {
    return this.runtime.transaction(async (tx) => {
      const scopeId = this.outputScopeId();
      await tx.query(
        `insert into workflow_outputs (scope_id, workflow_id, output_key, payload, published_at)
         values ($1, $2, $3, $4, $5)
         on conflict (scope_id, workflow_id, output_key) do update
         set payload = excluded.payload,
             published_at = excluded.published_at`,
        [
          scopeId,
          input.workflowId,
          input.outputKey,
          JSON.stringify(input.payload),
          input.publishedAt,
        ],
      );

      const params: unknown[] = [input.workflowId, input.outputKey];
      const orgId = this.scope.organizationId ?? this.scope.outputScopeId;
      const orgClause =
        orgId === undefined
          ? ""
          : (() => {
              params.push(orgId);
              return ` and runs.organization_id = $${String(params.length)}`;
            })();
      const waitRows = await tx.query<WorkflowWaitRow>(
        `select waits.*
         from workflow_waits waits
         join workflow_step_runs steps on steps.id = waits.step_attempt_id
         join trigger_runs runs on runs.id = waits.trigger_run_id
         where waits.kind = 'wait_workflow'
           and waits.target_workflow_id = $1
           and waits.wait_key = $2
           and steps.status = 'waiting'
           and runs.status = 'waiting'
           and runs.workflow_version = 2${orgClause}
         order by waits.created_at asc`,
        params,
      );
      return waitRows.rows.map(toSuspendedWaitRecord);
    });
  }

  async findWorkflowOutput(
    workflowId: string,
    outputKey: string,
  ): Promise<PublishedWorkflowOutput | undefined> {
    const rows = await this.runtime.query<WorkflowOutputRow>(
      `select * from workflow_outputs where scope_id = $1 and workflow_id = $2 and output_key = $3`,
      [this.outputScopeId(), workflowId, outputKey],
    );
    const row = rows.rows[0];
    if (row === undefined) return undefined;
    return {
      workflowId: row.workflow_id,
      outputKey: row.output_key,
      payload: row.payload,
      publishedAt: row.published_at,
    };
  }

  async openGate(input: OpenGateInput): Promise<WorkflowGateRecord> {
    return this.runtime.transaction(async (tx) => {
      await this.lockScopedRunOnClient(tx, input.runId);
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
      return toGateRecord(rows.rows[0]!);
    });
  }

  async getGate(gateId: string): Promise<WorkflowGateRecord | undefined> {
    const params: unknown[] = [gateId];
    const scopeClauses = this.runScopeClauses(params, "runs");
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

  async resolveGate(
    gateId: string,
    resolution: GateResolution,
  ): Promise<WorkflowGateRecord | undefined> {
    const params: unknown[] = [
      gateId,
      resolution.choice,
      resolution.note ?? null,
      resolution.actor ?? null,
      resolution.resolvedAt,
    ];
    const existsClause = this.gateExistsScopeClause(params);
    const rows = await this.runtime.query<WorkflowGateRow>(
      `update workflow_gates
       set status = 'resolved',
           resolved_choice = $2,
           resolved_note = $3,
           resolved_actor = $4,
           resolved_at = $5
       where id = $1 and status = 'open'${existsClause}
       returning *`,
      params,
    );
    return rows.rows[0] === undefined ? undefined : toGateRecord(rows.rows[0]);
  }

  async expireGate(gateId: string): Promise<WorkflowGateRecord | undefined> {
    const params: unknown[] = [gateId];
    const existsClause = this.gateExistsScopeClause(params);
    const rows = await this.runtime.query<WorkflowGateRow>(
      `update workflow_gates
       set status = 'expired'
       where id = $1 and status = 'open'${existsClause}
       returning *`,
      params,
    );
    return rows.rows[0] === undefined ? undefined : toGateRecord(rows.rows[0]);
  }

  async cancelRunGates(runId: string): Promise<readonly WorkflowGateRecord[]> {
    const params: unknown[] = [runId];
    const existsClause = this.gateExistsScopeClause(params);
    const rows = await this.runtime.query<WorkflowGateRow>(
      `update workflow_gates
       set status = 'cancelled'
       where trigger_run_id = $1 and status = 'open'${existsClause}
       returning *`,
      params,
    );
    return rows.rows.map(toGateRecord);
  }

  async cancelGate(gateId: string): Promise<WorkflowGateRecord | undefined> {
    const params: unknown[] = [gateId];
    const existsClause = this.gateExistsScopeClause(params);
    const rows = await this.runtime.query<WorkflowGateRow>(
      `update workflow_gates
       set status = 'cancelled'
       where id = $1 and status = 'open'${existsClause}
       returning *`,
      params,
    );
    return rows.rows[0] === undefined ? undefined : toGateRecord(rows.rows[0]);
  }

  async revertUnstartedAttempt(
    runId: string,
    attemptId: string,
    decrementLoopStepId?: string,
  ): Promise<void> {
    await this.runtime.transaction(async (tx) => {
      const run = await this.lockScopedRunOnClient(tx, runId);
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

  private outputScopeId(): string {
    const scopeId = this.scope.outputScopeId ?? this.scope.organizationId;
    if (scopeId === undefined) {
      throw new Error(
        "HubWorkflowStore requires organizationId or outputScopeId scope for workflow outputs",
      );
    }
    return scopeId;
  }

  private runScopeClauses(params: unknown[], alias?: string): string[] {
    const prefix = alias === undefined ? "" : `${alias}.`;
    const clauses: string[] = [`${prefix}workflow_version = 2`];
    if (this.scope.organizationId !== undefined) {
      params.push(this.scope.organizationId);
      clauses.push(`${prefix}organization_id = $${String(params.length)}`);
    }
    if (this.scope.projectId !== undefined) {
      params.push(this.scope.projectId);
      clauses.push(`${prefix}project_id = $${String(params.length)}`);
    }
    return clauses;
  }

  private stepRunExistsScopeClause(params: unknown[]): string {
    const clauses = this.runScopeClauses(params, "runs");
    return ` and exists (select 1 from trigger_runs runs where runs.id = workflow_step_runs.trigger_run_id and ${clauses.join(" and ")})`;
  }

  private gateExistsScopeClause(params: unknown[]): string {
    const clauses = this.runScopeClauses(params, "runs");
    return ` and exists (select 1 from trigger_runs runs where runs.id = workflow_gates.trigger_run_id and ${clauses.join(" and ")})`;
  }

  private async lockScopedRunOnClient(tx: QueryHandle, runId: string): Promise<TriggerRunRow> {
    const params: unknown[] = [runId];
    const scopeClauses = this.runScopeClauses(params);
    const runRows = await tx.query<TriggerRunRow>(
      `select * from trigger_runs where id = $1 and ${scopeClauses.join(" and ")} for update`,
      params,
    );
    const run = runRows.rows[0];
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
    const scopeClauses = this.runScopeClauses(params);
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

  private async resolveAcceptanceScope(
    tx: TransactionHandle,
    input: AcceptWorkflowRunInput,
  ): Promise<
    | {
        organizationId: string;
        projectId: string;
        configurationRevisionId: string;
        providerEventReceiptId: string;
      }
    | { existingRun: WorkflowRunSnapshot }
  > {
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
    };
  }

  private async ensureSyntheticReceipt(
    tx: QueryHandle,
    organizationId: string,
    projectId: string,
    input: AcceptWorkflowRunInput,
  ): Promise<string> {
    const syntheticId = randomUUID();
    const source = input.event?.type ?? "manual.workflow";
    const rawProvider = source.split(".", 1)[0] ?? "manual";
    const provider = VALID_RECEIPT_PROVIDERS.has(rawProvider) ? rawProvider : "manual";
    const baseDeliveryId = input.event?.id ?? syntheticId;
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
        JSON.stringify(input.event?.payload ?? {}),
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
        JSON.stringify(input.event?.payload ?? {}),
        input.now,
      ],
    );
    return uniqueId;
  }

  private async findActiveRunForSubjectOnClient(
    tx: QueryHandle,
    projectId: string,
    workflowId: string,
    subjectKey: string,
  ): Promise<TriggerRunRow | undefined> {
    const rows = await tx.query<TriggerRunRow>(
      `select * from trigger_runs
       where project_id = $1
         and configured_trigger_name = $2
         and subject_key = $3
         and workflow_version = 2
         and outcome = 'accepted'
         and status in ('running', 'waiting', 'paused')
       order by created_at desc, id desc
       limit 1
       for update`,
      [projectId, workflowId, subjectKey],
    );
    return rows.rows[0];
  }

  private async cancelRunOnClient(
    tx: QueryHandle,
    run: TriggerRunRow,
    reason: string,
    now: Date,
  ): Promise<WorkflowRunSnapshot> {
    const running = await tx.query<{ step_id: string }>(
      `select step_id from workflow_step_runs where trigger_run_id = $1 and status = 'running'`,
      [run.id],
    );
    await tx.query(
      `update workflow_step_runs
       set status = 'cancelled', failure_reason = $2, completed_at = $3
       where trigger_run_id = $1 and status in ('pending', 'running', 'waiting')`,
      [run.id, reason, now],
    );
    await tx.query(`delete from workflow_waits where trigger_run_id = $1`, [run.id]);
    await tx.query(
      `update workflow_gates set status = 'cancelled' where trigger_run_id = $1 and status = 'open'`,
      [run.id],
    );
    await tx.query(`delete from workflow_wakeups where trigger_run_id = $1`, [run.id]);
    const nextData: Record<string, unknown> = {
      ...updateStateData(run.state_data, {
        terminalReason: reason,
        updatedAt: now.toISOString(),
      }),
    };
    delete nextData["pendingSignals"];
    delete nextData["lastWaitPollAt"];
    const updated = await tx.query<TriggerRunRow>(
      `update trigger_runs
       set status = 'cancelled',
           failure_reason = $2,
           state_data = $3,
           completed_at = $4::timestamptz
       where id = $1
         and status in ('queued', 'running', 'waiting', 'paused')
       returning *`,
      [run.id, reason, nextData, now],
    );
    for (const { step_id: stepId } of running.rows) {
      await this.wakeNextInLine(tx, run, stepId, placesFreed(), now);
    }
    return this.buildRunSnapshot(tx, updated.rows[0] ?? run);
  }

  private async insertTriggerRunOnClient(
    tx: QueryHandle,
    input: AcceptWorkflowRunInput,
    scope: {
      organizationId: string;
      projectId: string;
      configurationRevisionId: string;
      providerEventReceiptId: string;
    },
    status: "running" | "queued",
  ): Promise<{ row: TriggerRunRow; inserted: boolean }> {
    const runtime = this.scope.runtime ?? {};
    const deadlineAt = runDeadlineAt(runtime, input.now);
    const stateData = buildInitialStateData(input, runtime);
    const triggerContext = this.scope.triggerContext ?? input.event?.payload ?? {};
    const outputContext = this.scope.outputContext ?? {};
    const conversation = this.scope.conversation ?? null;
    const inserted = await tx.query<TriggerRunRow>(
      `insert into trigger_runs
         (organization_id, project_id, configuration_revision_id, provider_event_receipt_id,
          configured_trigger_name, workflow_version, subject_key, current_state, loop_counts, state_data,
          conversation, outcome, status, prompt, inputs, values, trigger_context, output_context,
          deadline_at, created_at)
       values ($1, $2, $3, $4, $5, 2, $6, $7, '{}'::jsonb, $8, $9, 'accepted', $10, $11, $12, $13, $14, $15, $16, $17)
       on conflict (provider_event_receipt_id, project_id, configured_trigger_name) do nothing
       returning *`,
      [
        scope.organizationId,
        scope.projectId,
        scope.configurationRevisionId,
        scope.providerEventReceiptId,
        input.workflowId,
        input.subjectKey ?? null,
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
      ...(data.pausedFromStatus === undefined ? {} : { pausedFromStatus: data.pausedFromStatus }),
      ...(row.subject_key === null ? {} : { subjectKey: row.subject_key }),
      subjectData: data.subjectData ?? {},
      inputs: data.event === undefined ? inputContext(row.inputs) : (row.inputs ?? {}),
      ...(event === undefined ? {} : { event }),
      currentState: row.current_state ?? "",
      loopCounts: row.loop_counts ?? {},
      attempts,
      ...(data.lastGate === undefined ? {} : { lastGate: data.lastGate }),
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
    subjectData: input.subjectData,
    ...(input.event === undefined ? {} : { event: serializeEvent(input.event) }),
    updatedAt: input.now.toISOString(),
  };
}

function mapStatusFilterToDb(status: WorkflowRunStatus): readonly string[] {
  if (status === "done") return ["succeeded"];
  if (status === "failed") return ["failed", "timed_out"];
  return [status];
}

function toDbRunStatus(status: WorkflowRunStatus): TriggerRunRow["status"] {
  return status === "done" ? "succeeded" : status;
}

function fromDbRunStatus(status: TriggerRunRow["status"]): WorkflowRunStatus {
  if (status === "succeeded") return "done";
  if (status === "timed_out") return "failed";
  if (status === "rejected") return "failed";
  return status;
}

function toDbStepStatus(status: CompleteStepAttemptInput["status"]): WorkflowStepRunRow["status"] {
  return status === "completed" ? "succeeded" : status;
}

function fromDbStepStatus(status: WorkflowStepRunRow["status"]): StepAttemptStatus {
  if (status === "succeeded") return "completed";
  if (status === "pending") return "running";
  return status;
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
    executionId: row.execution_id ?? row.agent_execution_id ?? row.id,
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
        gateId: null,
        waitInput: wait.input,
        wakeAt: wait.wakeAt ?? null,
      };
    case "wait_workflow":
      return {
        integrationId: null,
        stepName: null,
        waitKey: wait.outputKey,
        targetWorkflowId: wait.workflowId,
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
    case "wait_workflow":
      return {
        kind: "wait_workflow",
        workflowId: row.target_workflow_id ?? "",
        outputKey: row.wait_key ?? "",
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
    ...(event.subject === undefined ? {} : { subject: event.subject }),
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
    ...(event.subject === undefined ? {} : { subject: event.subject }),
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
