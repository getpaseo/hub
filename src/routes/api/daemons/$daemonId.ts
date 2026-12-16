import { splitRequestPath } from "../../../base-path.js";
import { createFileRoute } from "@tanstack/react-router";
import { getApplication } from "../../../server/runtime.js";

export const Route = createFileRoute("/api/daemons/$daemonId")({
  server: {
    handlers: {
      PATCH: async ({ request }) =>
        (await getApplication()).operations.handleDaemonPermissionUpdate(
          request,
          splitRequestPath(new URL(request.url).pathname)[3] ?? "",
        ),
      DELETE: async ({ request }) =>
        (await getApplication()).operations.handleDaemonRevocation(
          request,
          splitRequestPath(new URL(request.url).pathname)[3] ?? "",
        ),
    },
  },
});
