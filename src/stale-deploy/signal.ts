/**
 * The one exchange between the server and an open tab about a deploy that replaced the tab's
 * code. Both bundles import this file, so it stays free of server-only and React imports.
 */

const STALE_DEPLOY_HEADER = "x-hub-stale-deploy";
const STALE_DEPLOY_MESSAGE = "Hub was updated. Reload this page to keep working";

/**
 * Start raises exactly this error when a request names a server function id the running build
 * does not have. Ids hash the function's file and name, so they survive a deploy unless the
 * function was renamed, moved, or removed — and then only a tab holding the old code asks.
 */
const MISSING_SERVER_FUNCTION = "Server function info not found for ";

/** The id an open tab asked for, when the failure is that the running build lacks it. */
export function missingServerFunctionId(error: unknown): string | undefined {
  if (!(error instanceof Error) || !error.message.startsWith(MISSING_SERVER_FUNCTION)) {
    return undefined;
  }
  return error.message.slice(MISSING_SERVER_FUNCTION.length);
}

/**
 * A 409 because the tab's code conflicts with the server's, marked by a header so the tab never
 * mistakes an application conflict for it. The body is what a failure alert shows if the
 * screen that made the call reports its error.
 */
export function staleDeployResponse(): Response {
  return new Response(STALE_DEPLOY_MESSAGE, {
    status: 409,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      [STALE_DEPLOY_HEADER]: "1",
    },
  });
}

export function isStaleDeployResponse(response: Response): boolean {
  return response.status === 409 && response.headers.get(STALE_DEPLOY_HEADER) === "1";
}
