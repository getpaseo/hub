import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { defaultSerovalPlugins } from "@tanstack/router-core";
import { toJSONAsync } from "seroval";
import { guardServerFunctionRequest } from "./server-function-guard.js";

const ORIGIN = "https://hub.test";

async function browserPayload(data: unknown): Promise<string> {
  return JSON.stringify(await toJSONAsync({ data }, { plugins: defaultSerovalPlugins }));
}

function post(path: string, init: { headers?: Record<string, string>; body?: string } = {}) {
  return new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: {
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...init.headers,
    },
    ...(init.body === undefined ? {} : { body: init.body }),
  });
}

/** The refusal, or undefined when the guard hands the request on to Start. */
async function refuseMalformedServerFunctionRequest(
  request: Request,
): Promise<Response | undefined> {
  const guarded = await guardServerFunctionRequest(request);
  return guarded instanceof Response ? guarded : undefined;
}

async function assertOpaqueRejection(response: Response | undefined): Promise<void> {
  assert.ok(response !== undefined, "request should have been refused");
  assert.equal(response.status, 400);
  assert.equal(response.headers.get("content-type"), "application/json");
  const body = await response.text();
  assert.deepEqual(JSON.parse(body), { error: "bad_request" });
  assert.doesNotMatch(body, /\.output|node_modules|\bat \S+:\d+/u);
}

describe("server function request guard", () => {
  it("lets a browser call through untouched, body included", async () => {
    const body = await browserPayload({ organizationSlug: "acme" });
    const request = post("/_serverFn/abc123", { headers: { "x-tsr-serverFn": "true" }, body });

    const guarded = await guardServerFunctionRequest(request);

    assert.ok(guarded instanceof Request, "the call should reach Start");
    assert.equal(guarded.method, "POST");
    assert.equal(guarded.headers.get("x-tsr-serverFn"), "true");
    assert.equal(await guarded.text(), body);
  });

  it("lets a browser GET, a call without input, and an unknown function id through", async () => {
    const payload = encodeURIComponent(await browserPayload({ page: 2 }));
    const headers = { "x-tsr-serverFn": "true" };

    assert.equal(
      await refuseMalformedServerFunctionRequest(
        new Request(`${ORIGIN}/_serverFn/abc123?payload=${payload}`, { headers }),
      ),
      undefined,
    );
    assert.equal(
      await refuseMalformedServerFunctionRequest(
        new Request(`${ORIGIN}/_serverFn/abc123`, { headers }),
      ),
      undefined,
    );
    assert.equal(
      await refuseMalformedServerFunctionRequest(
        post("/_serverFn/removed-in-this-deploy", { headers }),
      ),
      undefined,
    );
  });

  it("ignores every other path", async () => {
    assert.equal(
      await refuseMalformedServerFunctionRequest(post("/api/projects", { body: "garbage" })),
      undefined,
    );
    assert.equal(
      await refuseMalformedServerFunctionRequest(new Request(`${ORIGIN}/_serverFnord`)),
      undefined,
    );
  });

  it("refuses an empty function id", async () => {
    const headers = { "x-tsr-serverFn": "true" };
    await assertOpaqueRejection(
      await refuseMalformedServerFunctionRequest(post("/_serverFn/", { headers })),
    );
    await assertOpaqueRejection(
      await refuseMalformedServerFunctionRequest(post("/_serverFn//abc123", { headers })),
    );
  });

  it("refuses a call that skips the browser client's protocol header", async () => {
    const body = await browserPayload({ organizationSlug: "acme" });

    await assertOpaqueRejection(
      await refuseMalformedServerFunctionRequest(post("/_serverFn/abc123", { body })),
    );
    await assertOpaqueRejection(
      await refuseMalformedServerFunctionRequest(
        post("/_serverFn/abc123", { headers: { "x-tsr-serverFn": "false" }, body }),
      ),
    );
  });

  it("refuses percent-encoded server function paths that skip the protocol header", async () => {
    const body = await browserPayload({ organizationSlug: "acme" });

    await assertOpaqueRejection(
      await refuseMalformedServerFunctionRequest(post("/_%73erverFn/abc123", { body })),
    );
    await assertOpaqueRejection(
      await refuseMalformedServerFunctionRequest(post("/%5fserverFn/abc123", { body })),
    );
    await assertOpaqueRejection(
      await refuseMalformedServerFunctionRequest(post("/_%73erverFn/%E0%A4%A", { body })),
    );
    await assertOpaqueRejection(
      await refuseMalformedServerFunctionRequest(post("/_%73erverFn/%", { body })),
    );
  });

  it("forwards a valid percent-encoded server function call and ignores malformed non-matching paths", async () => {
    const body = await browserPayload({ organizationSlug: "acme" });

    assert.equal(
      await refuseMalformedServerFunctionRequest(
        post("/_%73erverFn/abc123", { headers: { "x-tsr-serverFn": "true" }, body }),
      ),
      undefined,
    );
    assert.equal(
      await refuseMalformedServerFunctionRequest(new Request(`${ORIGIN}/%E0%A4%A`)),
      undefined,
    );
    assert.equal(await refuseMalformedServerFunctionRequest(new Request(`${ORIGIN}/%`)), undefined);
    assert.equal(
      await refuseMalformedServerFunctionRequest(post("/_%2573erverFn/abc123", { body })),
      undefined,
    );
    assert.equal(
      await refuseMalformedServerFunctionRequest(post("//_serverFn/abc123", { body })),
      undefined,
    );
  });

  it("refuses payloads the framework cannot decode", async () => {
    const headers = { "x-tsr-serverFn": "true" };
    for (const body of ["garbage", "", "{", '{"t":{"t":99,"i":0},"f":0,"m":[]}', "1"]) {
      await assertOpaqueRejection(
        await refuseMalformedServerFunctionRequest(post("/_serverFn/abc123", { headers, body })),
      );
    }
    for (const payload of ["garbage", "null", "0"]) {
      await assertOpaqueRejection(
        await refuseMalformedServerFunctionRequest(
          new Request(`${ORIGIN}/_serverFn/abc123?payload=${payload}`, { headers }),
        ),
      );
    }
    await assertOpaqueRejection(
      await refuseMalformedServerFunctionRequest(
        new Request(`${ORIGIN}/_serverFn/abc123?payload=${encodeURIComponent('{"t":{"t":99}}')}`, {
          headers,
        }),
      ),
    );
  });

  it("forwards a payload with an asynchronous value", async () => {
    const body = await browserPayload(Promise.reject(new Error("failed")));
    const request = post("/_serverFn/abc123", { headers: { "x-tsr-serverFn": "true" }, body });

    const guarded = await guardServerFunctionRequest(request);
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.ok(guarded instanceof Request, "the call should reach Start");
  });

  describe("body size limit", () => {
    const overLimit = 2 * 1024 * 1024 + 1;
    const headers = { "x-tsr-serverFn": "true" };

    function streamed(contentType: string, bytes: number): Request {
      return new Request(`${ORIGIN}/_serverFn/abc123`, {
        method: "POST",
        headers: { ...headers, "content-type": contentType },
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(bytes));
            controller.close();
          },
        }),
        duplex: "half",
      } as RequestInit);
    }

    for (const contentType of [
      "application/json",
      "multipart/form-data; boundary=x",
      "application/x-www-form-urlencoded",
    ]) {
      it(`refuses a streamed ${contentType} body before decoding it`, async () => {
        const response = await guardServerFunctionRequest(streamed(contentType, overLimit));

        assert.ok(response instanceof Response);
        assert.equal(response.status, 413);
        assert.equal(await response.text(), "Payload Too Large");
      });
    }

    it("refuses a body whose declared length is over the limit without reading it", async () => {
      const response = await guardServerFunctionRequest(
        new Request(`${ORIGIN}/_serverFn/abc123`, {
          method: "POST",
          headers: {
            ...headers,
            "content-type": "application/json",
            "content-length": String(overLimit),
          },
          body: new ReadableStream({
            pull() {
              throw new Error("the body should not be read");
            },
          }),
          duplex: "half",
        } as RequestInit),
      );

      assert.ok(response instanceof Response);
      assert.equal(response.status, 413);
    });

    it("forwards a form body within the limit with its bytes intact", async () => {
      const form = new FormData();
      form.set("name", "value");
      const request = new Request(`${ORIGIN}/_serverFn/abc123`, {
        method: "POST",
        headers,
        body: form,
      });
      const contentType = request.headers.get("content-type");

      const guarded = await guardServerFunctionRequest(request);

      assert.ok(guarded instanceof Request);
      assert.equal(guarded.headers.get("content-type"), contentType);
      assert.equal((await guarded.formData()).get("name"), "value");
    });
  });
});
