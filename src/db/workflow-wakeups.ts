import type { QueryHandle } from "./runtime/index.js";
import type { WorkflowWakeupRecord } from "./types.js";

/** What queuing a run does to the claim of a worker that already holds it. */
type Claim = "release" | "keep";

/** Queues a run for processing inside the caller's transaction, keeping an earlier due time. */
export async function wakeWorkflowRun(
  client: QueryHandle,
  triggerRunId: string,
  availableAt: Date,
): Promise<void> {
  await queueWorkflowRun(client, triggerRunId, availableAt, "release");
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
  await queueWorkflowRun(client, triggerRunId, availableAt, "keep");
}

/** `wakeWorkflowRun` for the in-memory database. */
export function wakeMemoryWorkflowRun(
  wakeups: Map<string, WorkflowWakeupRecord>,
  triggerRunId: string,
  availableAt: Date,
): void {
  queueMemoryWorkflowRun(wakeups, triggerRunId, availableAt, "release");
}

/** `nudgeWorkflowRun` for the in-memory database. */
export function nudgeMemoryWorkflowRun(
  wakeups: Map<string, WorkflowWakeupRecord>,
  triggerRunId: string,
  availableAt: Date,
): void {
  queueMemoryWorkflowRun(wakeups, triggerRunId, availableAt, "keep");
}

async function queueWorkflowRun(
  client: QueryHandle,
  triggerRunId: string,
  availableAt: Date,
  claim: Claim,
): Promise<void> {
  await client.query(
    `insert into workflow_wakeups (trigger_run_id, available_at, lease_expires_at)
     values ($1, $2, null)
     on conflict (trigger_run_id) do update
     set available_at = least(workflow_wakeups.available_at, excluded.available_at),
         lease_expires_at = case when $3 then workflow_wakeups.lease_expires_at end,
         waiting_for_daemon_id = null`,
    [triggerRunId, availableAt, claim === "keep"],
  );
}

function queueMemoryWorkflowRun(
  wakeups: Map<string, WorkflowWakeupRecord>,
  triggerRunId: string,
  availableAt: Date,
  claim: Claim,
): void {
  const current = wakeups.get(triggerRunId);
  const held = claim === "keep" ? current : undefined;
  wakeups.set(triggerRunId, {
    triggerRunId,
    availableAt:
      current === undefined || current.availableAt > availableAt
        ? availableAt
        : current.availableAt,
    leaseExpiresAt: held?.leaseExpiresAt ?? null,
    leasedBeforeClaim: held?.leasedBeforeClaim ?? false,
    waitingForDaemonId: null,
  });
}
