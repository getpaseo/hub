import { createFileRoute } from "@tanstack/react-router";
import { handleProviderRequest } from "../../../../server/runtime.js";

export const Route = createFileRoute("/api/integrations/kaneo/events")({
  server: {
    handlers: { POST: ({ request }) => handleProviderRequest("kaneo.events", request) },
  },
});
