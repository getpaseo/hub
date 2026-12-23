import type { Logger } from "pino";

const WINDOW_MS = 60_000;
/** Callers choose method and path, so both the tracked keys and each path are bounded. */
const MAX_KEYS = 100;
const MAX_PATH_LENGTH = 256;

export interface OriginRejection {
  method: string;
  /** Without its query string, which can carry credentials. */
  path: string;
  upgrade: boolean;
}

interface Window {
  openedAt: number;
  suppressed: number;
}

/**
 * Logs refused requests at most once a minute per method, path, and upgrade, so a flood cannot
 * amplify into the logs while a misconfigured caller still shows up at once. Once too many keys are
 * tracked, new ones share a single `overflow` window; a key that later gets its own window can log
 * once more within the minute. `suppressed` counts the refusals left out since that window's
 * previous entry.
 */
export function createOriginRejectionLog(
  logger: Pick<Logger, "warn">,
  now: () => number = () => performance.now(),
): (rejection: OriginRejection) => void {
  const windows = new Map<string, Window>();
  let overflow: Window | undefined;

  return (rejection) => {
    const time = now();
    const path = rejection.path.slice(0, MAX_PATH_LENGTH);
    const key = `${rejection.upgrade} ${rejection.method} ${path}`;
    if (!windows.has(key) && windows.size >= MAX_KEYS) dropExpired(windows, time);
    const tracked = windows.has(key) || windows.size < MAX_KEYS;
    const previous = tracked ? windows.get(key) : overflow;
    if (previous !== undefined && time - previous.openedAt < WINDOW_MS) {
      previous.suppressed += 1;
      return;
    }
    const opened = { openedAt: time, suppressed: 0 };
    if (tracked) windows.set(key, opened);
    else overflow = opened;
    logger.warn(
      {
        operation: "http.origin_gate",
        component: "http",
        status: 403,
        ...rejection,
        path,
        ...(previous !== undefined && previous.suppressed > 0
          ? { suppressed: previous.suppressed }
          : {}),
        ...(tracked ? {} : { overflow: true }),
      },
      "request refused by the origin gate",
    );
  };
}

function dropExpired(windows: Map<string, Window>, time: number): void {
  for (const [key, window] of windows) {
    if (time - window.openedAt >= WINDOW_MS) windows.delete(key);
  }
}
