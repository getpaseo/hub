import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Logger } from "pino";
import { createOriginRejectionLog } from "./origin-rejection-log.js";

/** The header a CDN or proxy in front of Hub adds to every request it forwards. */
export const ORIGIN_SECRET_HEADER = "x-paseo-origin-secret";

/** The platform's own health probe never passes through the proxy, so it carries no secret. */
const HEALTH_PATH = "/health";

/**
 * Decides which requests may reach Hub when it is only meant to be reached through a proxy that
 * adds a shared secret. With no secret configured every request is admitted, so deployments that
 * do not use a proxy behave exactly as before. Refusals are logged, so a proxy that forgets the
 * header is visible to the operator.
 */
export function createOriginGate(
  secret: string | undefined,
  logger: Pick<Logger, "warn">,
): (request: IncomingMessage, options: { upgrade: boolean }) => boolean {
  if (secret === undefined || secret.length === 0) return () => true;
  const expected = digest(secret);
  const logRejection = createOriginRejectionLog(logger);
  return (request, { upgrade }) => {
    const path = requestPath(request);
    if (path === HEALTH_PATH) return true;
    const presented = request.headers[ORIGIN_SECRET_HEADER];
    const admitted = typeof presented === "string" && timingSafeEqual(digest(presented), expected);
    if (!admitted) logRejection({ method: request.method ?? "GET", path, upgrade });
    return admitted;
  };
}

// Comparing fixed-length digests keeps the comparison constant-time whatever length is presented.
function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function requestPath(request: IncomingMessage): string {
  return (request.url ?? "").split("?", 1)[0] ?? "";
}
