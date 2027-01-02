import type { Logger } from "pino";

const WINDOW_MS = 60_000;
/** Callers choose method and path, so both the tracked keys and each path are bounded. */
const MAX_KEYS = 100;
const MAX_PATH_LENGTH = 256;
const MAX_HOST_LENGTH = 128;
const MAX_CLIENT_IP_LENGTH = 64;

export type OriginSecretState = "missing" | "mismatch";

export interface OriginRejection {
  method: string;
  /** Without its query string, which can carry credentials. */
  path: string;
  upgrade: boolean;
  secretState: OriginSecretState;
  /** Request `Host` header, sanitized and bounded; omitted when absent or blank. */
  host?: string;
  /** Presence of `cf-ray` header; the value itself is never logged. */
  hasCfRay: boolean;
  /** Request `fly-client-ip` header, trimmed and bounded; omitted when absent or blank. */
  flyClientIp?: string;
}

interface Window {
  openedAt: number;
  suppressed: number;
}

/**
 * Logs refused requests at most once a minute per method, path, upgrade, and secret state, so a
 * flood cannot amplify into the logs while a misconfigured caller still shows up at once (and a
 * missing-secret scan cannot mask a secret-mismatch outage). Attacker-controlled `Host` and IP
 * headers are never part of the rate-limit key. Once too many keys are tracked, new ones share a
 * single `overflow` window; a key that later gets its own window can log once more within the
 * minute. `suppressed` counts the refusals left out since that window's previous entry.
 */
export function createOriginRejectionLog(
  logger: Pick<Logger, "warn">,
  now: () => number = () => performance.now(),
): (rejection: OriginRejection) => void {
  const windows = new Map<string, Window>();
  // Keep one overflow window per secret state so a missing-secret flood cannot hide a mismatch.
  const overflows = new Map<OriginSecretState, Window>();

  return (rejection) => {
    const time = now();
    const path = rejection.path.slice(0, MAX_PATH_LENGTH);
    const key = `${rejection.upgrade} ${rejection.method} ${rejection.secretState} ${path}`;
    if (!windows.has(key) && windows.size >= MAX_KEYS) dropExpired(windows, time);
    const tracked = windows.has(key) || windows.size < MAX_KEYS;
    const previous = tracked ? windows.get(key) : overflows.get(rejection.secretState);
    if (previous !== undefined && time - previous.openedAt < WINDOW_MS) {
      previous.suppressed += 1;
      return;
    }
    const opened = { openedAt: time, suppressed: 0 };
    if (tracked) windows.set(key, opened);
    else overflows.set(rejection.secretState, opened);
    const host = sanitizeHeaderValue(rejection.host, MAX_HOST_LENGTH);
    const flyClientIp = sanitizeHeaderValue(rejection.flyClientIp, MAX_CLIENT_IP_LENGTH);
    logger.warn(
      {
        operation: "http.origin_gate",
        component: "http",
        status: 403,
        method: rejection.method,
        path,
        upgrade: rejection.upgrade,
        secretState: rejection.secretState,
        ...(host === undefined ? {} : { host }),
        hasCfRay: rejection.hasCfRay,
        ...(flyClientIp === undefined ? {} : { flyClientIp }),
        ...(previous !== undefined && previous.suppressed > 0
          ? { suppressed: previous.suppressed }
          : {}),
        ...(tracked ? {} : { overflow: true }),
      },
      "request refused by the origin gate",
    );
  };
}

function sanitizeHeaderValue(value: string | undefined, maxLength: number): string | undefined {
  if (value === undefined) return undefined;
  let cleaned = "";
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code >= 0x20 && code !== 0x7f) cleaned += char;
  }
  const trimmed = cleaned.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.slice(0, maxLength);
}

function dropExpired(windows: Map<string, Window>, time: number): void {
  for (const [key, window] of windows) {
    if (time - window.openedAt >= WINDOW_MS) windows.delete(key);
  }
}
