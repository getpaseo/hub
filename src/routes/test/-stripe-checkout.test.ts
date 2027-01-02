import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { createApplicationRuntime } from "../../application-runtime.js";
import { startApplication, stopApplication } from "../../server/runtime.js";
import { Route } from "./stripe-checkout.js";

function startTestRuntime(testTriggerRoutes: boolean) {
  return startApplication(() =>
    createApplicationRuntime({
      database: null,
      auth: null,
      entitlements: null,
      billing: null,
      testTriggerRoutes,
      close: async () => undefined,
    }),
  );
}

type RouteGetHandler = (context: { request: Request }) => Response | Promise<Response>;

function isGetHandler(value: unknown): value is RouteGetHandler {
  return typeof value === "function";
}

async function callGet(request: Request): Promise<Response> {
  const handlers: unknown = Route.options.server?.handlers;
  assert.ok(
    typeof handlers === "object" && handlers !== null && "GET" in handlers,
    "expected GET handler on /test/stripe-checkout",
  );
  const get = handlers.GET;
  assert.ok(isGetHandler(get), "expected GET handler function on /test/stripe-checkout");
  return get({ request });
}

afterEach(async () => {
  await stopApplication();
});

describe("/test/stripe-checkout", () => {
  it("returns 404 when test trigger routes are disabled", async () => {
    await startTestRuntime(false);
    const response = await callGet(
      new Request(
        "https://hub.example.test/test/stripe-checkout?success=https%3A%2F%2Fhub.example.test%2Fdone",
      ),
    );
    assert.equal(response.status, 404);
    assert.equal(await response.text(), "Not Found");
  });

  it("redirects same-origin success URLs when test trigger routes are enabled", async () => {
    await startTestRuntime(true);
    const response = await callGet(
      new Request(
        "https://hub.example.test/test/stripe-checkout?success=https%3A%2F%2Fhub.example.test%2Fdone",
      ),
    );
    assert.equal(response.status, 303);
    assert.equal(response.headers.get("location"), "https://hub.example.test/done");
  });

  it("rejects cross-origin success URLs when test trigger routes are enabled", async () => {
    await startTestRuntime(true);
    const response = await callGet(
      new Request(
        "https://hub.example.test/test/stripe-checkout?success=https%3A%2F%2Fevil.example%2Fdone",
      ),
    );
    assert.equal(response.status, 400);
  });
});
