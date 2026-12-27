import type { QueryHandle } from "./runtime/index.js";
import type { WorkflowWakeupRecord } from "./types.js";

/** Queues a run for processing inside the caller's transaction, keeping an earlier due time. */
export async function wakeWorkflowRun(
  client: QueryHandle,
  triggerRunId: string,
  availableAt: Date,
): Promise<void> {
  await client.query(
    `insert into workflow_wakeups (trigger_run_id, available_at, lease_expires_at)
     values ($1, $2, null)
     on conflict (trigger_run_id) do update
     set available_at = least(workflow_wakeups.available_at, excluded.available_at),
         lease_expires_at = null, waiting_for_daemon_id = null`,
    [triggerRunId, availableAt],
  );
}

/** `wakeWorkflowRun` for the in-memory database. */
export function wakeMemoryWorkflowRun(
  wakeups: Map<string, WorkflowWakeupRecord>,
  triggerRunId: string,
  availableAt: Date,
): void {
  const current = wakeups.get(triggerRunId);
  wakeups.set(triggerRunId, {
    triggerRunId,
    availableAt:
      current === undefined || current.availableAt > availableAt
        ? availableAt
        : current.availableAt,
    leaseExpiresAt: null,
    leasedBeforeClaim: false,
    waitingForDaemonId: null,
  });
}
