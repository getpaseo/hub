import { isRecord } from "./step-context.js";

/** Maps step attempt IDs whose logical loop visit differs from `workflow_step_runs.attempt`. */
export type AttemptVisits = Record<string, number>;

/** Logical loop visit for a step attempt, falling back to the physical row number when unset. */
export function attemptVisit(stateData: unknown, attemptId: string, dbAttempt: number): number {
  if (!isRecord(stateData)) return dbAttempt;
  const raw = stateData["attemptVisits"];
  if (!isRecord(raw)) return dbAttempt;
  const visit = raw[attemptId];
  return typeof visit === "number" ? visit : dbAttempt;
}

/** Returns an updated `attemptVisits` map when `visit` differs from `dbAttempt`, else `undefined`. */
export function withAttemptVisit(
  current: AttemptVisits | undefined,
  attemptId: string,
  visit: number,
  dbAttempt: number,
): AttemptVisits | undefined {
  if (visit === dbAttempt) return undefined;
  return { ...current, [attemptId]: visit };
}

/** Removes an attempt's visit override if present, returning `undefined` when the map becomes empty. */
export function withoutAttemptVisit(
  current: AttemptVisits | undefined,
  attemptId: string,
):
  | { readonly changed: false }
  | { readonly changed: true; readonly attemptVisits: AttemptVisits | undefined } {
  if (current === undefined || !Object.hasOwn(current, attemptId)) {
    return { changed: false };
  }
  const next = { ...current };
  delete next[attemptId];
  return { changed: true, attemptVisits: Object.keys(next).length === 0 ? undefined : next };
}
