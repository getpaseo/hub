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

const STEP_LIMIT_REASONS: readonly StepLimitWaitReason[] = [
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

/** What a store does with an attempt that asks to start. */
export type Admission =
  /** Record it cancelled: its run has paused or ended. */
  | { readonly kind: "refuse"; readonly reason: string; readonly at: Date }
  /** Hold it on `wait`: it is over a limit. */
  | { readonly kind: "park"; readonly wait: StepWaitSpec; readonly at: Date }
  /** Start it, then wake the next waiter named by `wake`. */
  | {
      readonly kind: "start";
      readonly wake?: { readonly reasons: readonly StepLimitWaitReason[]; readonly at: Date };
    };

/** What a store does with an attempt whose run is already known to be live (`running` or `waiting`). */
export type LiveAdmission = Exclude<Admission, { readonly kind: "refuse" }>;

export interface AdmissionRunState {
  readonly status: WorkflowRunStatus;
  readonly terminalReason: string | undefined;
  readonly failureReason: string | null;
}

/** A step with no limits to check starts without reading usage. */
export const UNLIMITED_ADMISSION: LiveAdmission = { kind: "start" };

/**
 * Returns a refusal decision when a run cannot start or park a new attempt, or `undefined` when
 * the run is still live (`running` or `waiting`).
 */
export function refusalForAdmission(
  run: AdmissionRunState,
  now: Date,
): Extract<Admission, { readonly kind: "refuse" }> | undefined {
  if (run.status === "running" || run.status === "waiting") return undefined;
  return { kind: "refuse", reason: run.terminalReason ?? run.failureReason ?? run.status, at: now };
}

/** Decides whether a live run starts immediately or parks behind its step limits. */
export function decideLiveAdmission(
  limits: StepLimitsIR,
  usage: StepUsage,
  now: Date,
): LiveAdmission {
  const wait = stepLimitWait(limits, usage, now);
  if (wait !== undefined) return { kind: "park", wait, at: now };
  // Places freed together all wake one waiter, so a start that leaves room wakes the next.
  if (!hasRoomAfterStart(limits, usage)) return { kind: "start" };
  return { kind: "start", wake: { reasons: STEP_LIMIT_REASONS, at: now } };
}

export function decideAdmission(request: {
  readonly run: AdmissionRunState;
  readonly limits: StepLimitsIR;
  readonly usage: StepUsage;
  readonly now: Date;
}): Admission {
  const { run, limits, usage, now: at } = request;
  const refusal = refusalForAdmission(run, at);
  if (refusal !== undefined) return refusal;
  return decideLiveAdmission(limits, usage, at);
}

/**
 * When a resumed attempt starts. `undefined` for an unlimited resume with no time of its own,
 * which keeps the start the attempt had.
 */
export function resumeTime({ limits, now }: ResumeStepAttemptOptions): Date | undefined {
  return now ?? (limits === undefined ? undefined : new Date());
}

/** The wait that holds an attempt back, or `undefined` when it may start. */
function stepLimitWait(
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

/** Whether another attempt could start right after one more joins `usage`. */
function hasRoomAfterStart(limits: StepLimitsIR, usage: StepUsage): boolean {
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
