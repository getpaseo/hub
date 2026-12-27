/**
 * Step `concurrency` and `pace` as Hub's stores enforce them. A limit is shared by every revision
 * of one workflow step in one project, so redeploying a workflow does not open new places.
 */
import type {
  ResumeStepAttemptOptions,
  StepLimitsIR,
  StepLimitWaitReason,
  StepWaitSpec,
  WorkflowRunStatus,
} from "@getpaseo/workflows";

/** How long a run held by `concurrency` waits before trying again, should its wakeup be lost. */
const CONCURRENCY_RETRY_MS = 60_000;

export const STEP_LIMIT_REASONS: readonly StepLimitWaitReason[] = [
  "step_concurrency_limit",
  "step_pace_limit",
];

/** What the other attempts of a limited step are using. */
export interface StepUsage {
  /** Attempts that are running. */
  readonly running: number;
  /** Starts inside the pace window. */
  readonly starts: number;
  readonly oldestStart: Date | null;
}

/** Why a run that has paused or ended may not start a limited step; `undefined` when it may. */
export function startRefusal(run: {
  readonly status: WorkflowRunStatus;
  readonly terminalReason: string | undefined;
  readonly failureReason: string | null;
}): string | undefined {
  if (run.status === "running" || run.status === "waiting") return undefined;
  return run.terminalReason ?? run.failureReason ?? run.status;
}

/**
 * When a resumed attempt starts. `undefined` for an unlimited resume with no time of its own,
 * which keeps the start the attempt had.
 */
export function resumeTime({ limits, now }: ResumeStepAttemptOptions): Date | undefined {
  return now ?? (limits === undefined ? undefined : new Date());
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

/** Whether another attempt could start right after the one `usage` made way for. */
export function hasRoomAfterStart(limits: StepLimitsIR, usage: StepUsage): boolean {
  const { concurrency, pace } = limits;
  if (concurrency !== undefined && usage.running + 1 >= concurrency) return false;
  return pace === undefined || usage.starts + 1 < pace.max;
}

export function isStepLimitWait(wait: StepWaitSpec): boolean {
  return wait.kind === "pending" && STEP_LIMIT_REASONS.some((reason) => reason === wait.reason);
}

/**
 * Which waiters a running attempt makes room for when it leaves `running`. One that parks on a
 * `pending` wait never started, so it gives back its `pace` start as well as its place.
 */
export function placesFreed(parkedOn?: StepWaitSpec): readonly StepLimitWaitReason[] {
  return parkedOn?.kind === "pending" ? STEP_LIMIT_REASONS : ["step_concurrency_limit"];
}
