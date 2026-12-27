import { createFileRoute } from "@tanstack/react-router";
import { handleBillingPlans } from "../../../server/runtime.js";

// Public, unauthenticated, read-only — the contract the marketing site consumes. Registered in
// the route tree but only answers on a billing-configured (hosted) instance; a self-hosted
// instance has no billing surface, so the endpoint 404s as if it were never registered. The
// response never includes the entitlement document. See docs/entitlements.md.
export const Route = createFileRoute("/api/billing/plans")({
  server: {
    handlers: {
      GET: async () => {
        const plans = await handleBillingPlans();
        if (plans === null) return new Response("Not Found", { status: 404 });
        return Response.json({ plans });
      },
    },
  },
});
