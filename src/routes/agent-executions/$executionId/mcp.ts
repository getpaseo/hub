import { splitRequestPath } from "../../../base-path.js";
import { createFileRoute } from "@tanstack/react-router";
import { methodNotAllowed } from "../../../http/method-not-allowed.js";
import { getApplication } from "../../../server/runtime.js";

export const Route = createFileRoute("/agent-executions/$executionId/mcp")({
  server: {
    handlers: {
      POST: async ({ request }) =>
        (await getApplication()).operations.handleExecutionCapabilities(
          request,
          splitRequestPath(new URL(request.url).pathname)[2] ?? "",
        ),
      // Stateless MCP: no SSE stream to resume (GET) or session to end
      // (DELETE). Unhandled, these fall through to the SPA render and answer
      // 200 or 500; MCP clients treat a 500 as a dead server.
      GET: () => methodNotAllowed("POST"),
      DELETE: () => methodNotAllowed("POST"),
    },
  },
});
