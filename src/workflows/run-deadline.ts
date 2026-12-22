const DEFAULT_RUN_DEADLINE_MS = 24 * 60 * 60_000;

/**
 * What a run keeps of its workflow's `max_runtime`, stored with the run. A run is bounded by the
 * limit it was accepted under, so promoting it from the queue never consults another revision.
 */
export interface RecordedRuntime {
  readonly maxRuntimeMs?: number;
}

/** The runtime to store on a run accepted under a workflow with this `max_runtime`, if any. */
export function recordRuntime(maxRuntimeMs: number | undefined): RecordedRuntime {
  return maxRuntimeMs === undefined ? {} : { maxRuntimeMs };
}

/** When a run starting at `now` must finish: its recorded limit, else 24 hours. */
export function runDeadlineAt(runtime: RecordedRuntime, now: Date): Date {
  return new Date(now.getTime() + (runtime.maxRuntimeMs ?? DEFAULT_RUN_DEADLINE_MS));
}
