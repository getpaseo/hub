import assert from "node:assert/strict";
import { describe, it } from "vitest";

import { isStaleDeployResponse, missingServerFunctionId, staleDeployResponse } from "./signal.js";

describe("a server function call from a tab opened before the deploy", () => {
  it("is recognised by the error Start raises for an id this build does not have", () => {
    const failure = new Error("Server function info not found for 3f2a9c");

    assert.equal(missingServerFunctionId(failure), "3f2a9c");
  });

  it("leaves every other failure to the normal error path", () => {
    assert.equal(missingServerFunctionId(new Error("Organization not found")), undefined);
    assert.equal(
      missingServerFunctionId(new Error("Server function module not resolved for 3f2a9c")),
      undefined,
    );
    assert.equal(missingServerFunctionId("Server function info not found for 3f2a9c"), undefined);
    assert.equal(missingServerFunctionId(undefined), undefined);
  });

  it("is answered with a 409 the tab can tell apart from an application conflict", async () => {
    const reply = staleDeployResponse();

    assert.equal(reply.status, 409);
    assert.equal(reply.headers.get("cache-control"), "no-store");
    assert.equal(reply.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(await reply.text(), "Hub was updated. Reload this page to keep working");
    assert.equal(isStaleDeployResponse(reply), true);
  });
});

describe("what the tab reads as a stale deploy", () => {
  it("is only the stale deploy answer, never an ordinary failure or success", () => {
    const conflict = Response.json({ error: "slug_taken" }, { status: 409 });
    const crash = new Response("Internal Server Error", { status: 500 });
    const ok = Response.json({ ok: true });

    assert.equal(isStaleDeployResponse(conflict), false);
    assert.equal(isStaleDeployResponse(crash), false);
    assert.equal(isStaleDeployResponse(ok), false);
  });
});
