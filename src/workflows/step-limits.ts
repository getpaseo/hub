/**
 * Step `concurrency` and `pace` as Hub's stores enforce them. A limit is shared by every revision
 * of one workflow step in one project, so redeploying a workflow does not open new places.
 */
import type { StepLimitsIR, StepLimitWaitReason, StepWaitSpec } from "@getpaseo/workflows";

/** How long a run held by `concurrency` waits before trying again, should its wakeup be lost. */
const CONCURRENCY_RETRY_MS = 60_000;

/** What the other attempts of a limited step are using. */
export interface StepUsage {
  /** Attempts that are running. */
  readonly running: number;
  /** Starts inside the pace window. */
  readonly starts: number;
  readonly oldestStart: Date | null;
}

/** The wait that holds an attempt back, or `undefined` when it may start. */
export function stepLimitWait(
  limits: StepLimitsIR,
  usage: StepUsage,
  now: Date,
): StepWaitSpec | undefined {
  const { concurrency, pace } = limits;
  if (concurrency !== undefined && usage.running >= concurrency) {
    const wakeAt = new Date(now.getTime() + CONCURRENCY_RETRY_MS);
    return { kind: "pending", reason: "step_concurrency_limit", wakeAt };
  }
  if (pace === undefined || usage.starts < pace.max || usage.oldestStart === null) return undefined;
  const wakeAt = new Date(usage.oldestStart.getTime() + pace.windowMs);
  return { kind: "pending", reason: "step_pace_limit", wakeAt };
}

/** The earliest start that still counts against `pace` at `now`, exclusive. */
export function paceWindowStart(limits: StepLimitsIR, now: Date): Date {
  return new Date(now.getTime() - (limits.pace?.windowMs ?? 0));
}

export function isStepLimitWait(wait: StepWaitSpec): boolean {
  return (
    wait.kind === "pending" &&
    (wait.reason === "step_concurrency_limit" || wait.reason === "step_pace_limit")
  );
}

/**
 * Which waiters a running attempt makes room for when it leaves `running`. One that parks on a
 * `pending` wait never started, so it gives back its `pace` start as well as its place.
 */
export function placesFreed(parkedOn?: StepWaitSpec): readonly StepLimitWaitReason[] {
  return parkedOn?.kind === "pending"
    ? ["step_concurrency_limit", "step_pace_limit"]
    : ["step_concurrency_limit"];
}
