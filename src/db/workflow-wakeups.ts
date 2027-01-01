import type { QueryHandle } from "./runtime/index.js";
import type { WorkflowWakeupRecord } from "./types.js";

/**
 * What queuing a run does to an existing wakeup row:
 * - `"wake"`: release any worker lease and coalesce earlier via `least()`.
 * - `"nudge"`: keep an active worker lease and coalesce earlier via `least()`.
 * - `"reschedule"`: keep an active worker lease and replace its due time when leased, while
 *   coalescing earlier via `least()` when unleased so immediate unleased wakeups are not delayed.
 */
type WakeupMode = "wake" | "nudge" | "reschedule";

/** Queues a run for processing inside the caller's transaction, keeping an earlier due time. */
export async function wakeWorkflowRun(
  client: QueryHandle,
  triggerRunId: string,
  availableAt: Date,
): Promise<void> {
  await queueWorkflowRun(client, triggerRunId, availableAt, "wake");
}

/**
 * `wakeWorkflowRun` that leaves the run with a worker already holding it. Use it where an extra
 * wakeup is expected, so two workers never process one run.
 */
export async function nudgeWorkflowRun(
  client: QueryHandle,
  triggerRunId: string,
  availableAt: Date,
): Promise<void> {
  await queueWorkflowRun(client, triggerRunId, availableAt, "nudge");
}

/**
 * `nudgeWorkflowRun` that advances a leased row's due time to `availableAt`, for parking a run on
 * a future backoff or wait without delaying an unleased wakeup.
 */
export async function rescheduleWorkflowRun(
  client: QueryHandle,
  triggerRunId: string,
  availableAt: Date,
): Promise<void> {
  await queueWorkflowRun(client, triggerRunId, availableAt, "reschedule");
}

/** `wakeWorkflowRun` for the in-memory database. */
export function wakeMemoryWorkflowRun(
  wakeups: Map<string, WorkflowWakeupRecord>,
  triggerRunId: string,
  availableAt: Date,
): void {
  queueMemoryWorkflowRun(wakeups, triggerRunId, availableAt, "wake");
}

/** `nudgeWorkflowRun` for the in-memory database. */
export function nudgeMemoryWorkflowRun(
  wakeups: Map<string, WorkflowWakeupRecord>,
  triggerRunId: string,
  availableAt: Date,
): void {
  queueMemoryWorkflowRun(wakeups, triggerRunId, availableAt, "nudge");
}

/** `rescheduleWorkflowRun` for the in-memory database. */
export function rescheduleMemoryWorkflowRun(
  wakeups: Map<string, WorkflowWakeupRecord>,
  triggerRunId: string,
  availableAt: Date,
): void {
  queueMemoryWorkflowRun(wakeups, triggerRunId, availableAt, "reschedule");
}

async function queueWorkflowRun(
  client: QueryHandle,
  triggerRunId: string,
  availableAt: Date,
  mode: WakeupMode,
): Promise<void> {
  await client.query(
    `insert into workflow_wakeups (trigger_run_id, available_at, lease_expires_at)
     values ($1, $2, null)
     on conflict (trigger_run_id) do update
     set available_at = case
           when $3 = 'reschedule' and workflow_wakeups.lease_expires_at is not null
             then excluded.available_at
           else least(workflow_wakeups.available_at, excluded.available_at)
         end,
         lease_expires_at = case
           when $3 = 'wake' then null
           else workflow_wakeups.lease_expires_at
         end,
         waiting_for_daemon_id = null`,
    [triggerRunId, availableAt, mode],
  );
}

function queueMemoryWorkflowRun(
  wakeups: Map<string, WorkflowWakeupRecord>,
  triggerRunId: string,
  availableAt: Date,
  mode: WakeupMode,
): void {
  const current = wakeups.get(triggerRunId);
  const held = mode === "wake" ? undefined : current;
  const nextAvailableAt =
    current === undefined ||
    (mode === "reschedule" && current.leaseExpiresAt !== null) ||
    current.availableAt > availableAt
      ? availableAt
      : current.availableAt;
  wakeups.set(triggerRunId, {
    triggerRunId,
    availableAt: nextAvailableAt,
    leaseExpiresAt: held?.leaseExpiresAt ?? null,
    leasedBeforeClaim: held?.leasedBeforeClaim ?? false,
    waitingForDaemonId: null,
  });
}
