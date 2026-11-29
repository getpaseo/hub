import assert from "node:assert/strict";
import { describe, it } from "vitest";

import { staleDeployResponse } from "./signal.js";
import { isTabStale, subscribeToStaleDeploy, watchForStaleDeploy } from "./tab-state.js";

function answering(reply: Response): typeof fetch {
  return () => Promise.resolve(reply);
}

describe("a tab watching its server function calls", () => {
  it("stays current through successes and ordinary failures", async () => {
    for (const reply of [
      Response.json({ ok: true }),
      Response.json({ error: "slug_taken" }, { status: 409 }),
      new Response("Internal Server Error", { status: 500 }),
    ]) {
      const received = await watchForStaleDeploy(answering(reply))("/_serverFn/abc");
      assert.equal(received, reply);
    }

    assert.equal(isTabStale(), false);
  });

  it("learns it is stale from the stale deploy answer, and still hands the answer on", async () => {
    let notified = 0;
    const unsubscribe = subscribeToStaleDeploy(() => {
      notified += 1;
    });
    const reply = staleDeployResponse();

    const received = await watchForStaleDeploy(answering(reply))("/_serverFn/abc");
    await watchForStaleDeploy(answering(staleDeployResponse()))("/_serverFn/abc");
    unsubscribe();

    assert.equal(received, reply);
    assert.equal(isTabStale(), true);
    assert.equal(notified, 1);
  });
});
