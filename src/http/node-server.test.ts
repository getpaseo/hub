import { IncomingMessage, request as httpRequest, ServerResponse } from "node:http";
import { Socket } from "node:net";
import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { isCsrfRequestAllowed } from "@tanstack/react-start";
import { describe, it } from "vitest";
import { z } from "zod";
import { createMemoryDatabase } from "../db/memory.js";
import { CliAuthorizations } from "../cli-authorizations/index.js";
import { createLogger } from "../logger.js";
import { createPublicApi } from "../public-api/index.js";
import type { PublicOperations } from "../public-operations/index.js";
import { FailureLogStream } from "../test-utils/failure-logs.js";
import { createSlackWebhookSource } from "../triggers/slack/webhook.js";
import { INTERNAL_CLIENT_ADDRESS_HEADER } from "./client-address.js";
import { readBoundedRequestBody } from "./request-body.js";
import {
  createFetchRequestListener,
  createFetchServer,
  type FetchRequestOptions,
} from "./node-server.js";
import { registerResponseFinishCleanup } from "./response-lifecycle.js";
import { TRUSTED_REQUEST_ORIGIN_HEADER } from "./request-origin.js";

it.each(["declared", "streamed"] as const)(
  "returns 413 over HTTP for oversized %s bodies",
  async (kind) => {
    const server = createFetchServer(async (request) => {
      const body = await readBoundedRequestBody(request, 8);
      return body instanceof Response ? body : new Response("accepted");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address !== null && typeof address !== "string");
    try {
      const init: RequestInit & { duplex: "half" } = {
        method: "POST",
        duplex: "half",
        body: kind === "declared" ? "0123456789" : new Blob(["0123456789"]).stream(),
      };
      const response = await fetch(`http://127.0.0.1:${address.port}/`, init);
      assert.equal(response.status, 413);
      assert.equal(response.headers.get("connection"), "close");
      assert.equal(await response.text(), "Payload Too Large");
    } finally {
      await closeServer(server);
    }
  },
);

describe("trusted request origin metadata", () => {
  it("overwrites a caller-supplied internal header with direct HTTP metadata", async () => {
    assert.equal(
      await observedOrigin(
        {},
        { host: "hub.example.test:4317", [TRUSTED_REQUEST_ORIGIN_HEADER]: "https://attacker.test" },
      ),
      "http://hub.example.test:4317",
    );
  });

  it("uses forwarded protocol and host only when proxy metadata is explicitly trusted", async () => {
    const headers = {
      host: "internal:3000",
      "x-forwarded-host": "hub.example.test",
      "x-forwarded-proto": "https",
    };
    assert.equal(await observedOrigin({}, headers), "http://internal:3000");
    assert.equal(
      await observedOrigin({ trustedClientIpHeader: "fly-client-ip" }, headers),
      "https://hub.example.test",
    );
  });

  it("uses the configured public origin instead of caller-controlled proxy metadata", async () => {
    assert.equal(
      await observedOrigin(
        {
          trustedClientIpHeader: "fly-client-ip",
          canonicalRequestOrigin: "https://hub.example.test/path",
        },
        {
          host: "internal:3000",
          "x-forwarded-host": "attacker.example.test",
          "x-forwarded-proto": "https",
        },
      ),
      "https://hub.example.test",
    );
    assert.equal(
      await observedOrigin(
        { canonicalRequestOrigin: "https://hub.example.test" },
        { host: "internal:3000", "x-forwarded-proto": "https" },
      ),
      "https://hub.example.test",
    );
  });

  it("rejects a non-HTTP or credential-bearing configured public URL at startup", () => {
    const handler = () => new Response("ok");
    assert.throws(
      () => createFetchServer(handler, { canonicalRequestOrigin: "ftp://hub.example.test" }),
      /invalid origin/u,
    );
    assert.throws(
      () =>
        createFetchServer(handler, {
          canonicalRequestOrigin: "https://operator:secret@hub.example.test",
        }),
      /invalid origin/u,
    );
  });

  it.each([
    { name: "Host containing whitespace", options: {}, headers: { host: "bad host" } },
    { name: "Host containing a path", options: {}, headers: { host: "hub.example.test/path" } },
    {
      name: "Host containing credentials",
      options: {},
      headers: { host: "user@hub.example.test" },
    },
    { name: "Host containing a query", options: {}, headers: { host: "hub.example.test?a=1" } },
    { name: "Host with an out-of-range port", options: {}, headers: { host: "hub.test:99999" } },
    {
      name: "X-Forwarded-Host",
      options: { trustProxy: true },
      headers: { host: "hub.example.test", "x-forwarded-host": "bad host" },
    },
    {
      name: "X-Forwarded-Proto",
      options: { trustProxy: true },
      headers: { host: "hub.example.test", "x-forwarded-proto": "ftp" },
    },
  ])(
    "answers 400 without reporting a failure for a malformed $name",
    async ({ options, headers }) => {
      const stream = new FailureLogStream();
      let handled = 0;
      await withOriginServer(
        () => {
          handled += 1;
          return new Response("ok");
        },
        { ...options, logger: createLogger(stream) },
        async (send) => {
          for (const path of ["/", "/api/v1/projects"]) {
            assert.deepEqual(await send(path, headers), {
              status: 400,
              contentType: "text/plain; charset=utf-8",
              body: "Bad Request",
            });
          }
        },
      );
      assert.equal(handled, 0);
      assert.deepEqual(stream.records(), []);
    },
  );

  it("constructs request.url with the trusted origin for CSRF checks behind TLS termination", async () => {
    await withOriginServer(
      csrfStatus,
      {
        canonicalRequestOrigin: "https://hub.paseo.sh",
        trustedClientIpHeader: "fly-client-ip",
      },
      async (send) => {
        const request = async (headers: Record<string, string>) =>
          (
            await send("/_serverFn/accountState", {
              host: "hub.paseo.sh",
              "x-forwarded-proto": "http",
              "x-forwarded-host": "evil.example",
              ...headers,
            })
          ).status;

        assert.equal(await request({ origin: "https://hub.paseo.sh" }), 200);
        assert.equal(await request({ referer: "https://hub.paseo.sh/dashboard" }), 200);
        assert.equal(await request({ origin: "https://evil.example" }), 403);
        assert.equal(await request({ origin: "https://paseo.sh" }), 403);
        assert.equal(await request({ origin: "http://hub.paseo.sh" }), 403);
        assert.equal(await request({ referer: "http://hub.paseo.sh/dashboard" }), 403);
        assert.equal(await request({ referer: "https://evil.example/" }), 403);
        assert.equal(await request({}), 403);
      },
    );
  });

  it("keeps request.url on HTTP for untrusted direct localhost requests even with spoofed proxy headers", async () => {
    await withOriginServer(csrfStatus, {}, async (send, port) => {
      assert.equal(
        (
          await send("/_serverFn/accountState", {
            host: `localhost:${port}`,
            origin: `http://localhost:${port}`,
            "x-forwarded-proto": "https",
            "x-forwarded-host": "hub.paseo.sh",
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await send("/_serverFn/accountState", {
            host: `localhost:${port}`,
            origin: "https://hub.paseo.sh",
            "x-forwarded-proto": "https",
            "x-forwarded-host": "hub.paseo.sh",
          })
        ).status,
        403,
      );
    });
  });

  it("uses trusted forwarded protocol and host for request.url when no canonical origin is set", async () => {
    const observed = await observedRequest(
      { trustedClientIpHeader: "fly-client-ip" },
      {
        host: "internal:3000",
        "x-forwarded-host": "hub.example.test",
        "x-forwarded-proto": "https",
      },
      "/_serverFn/accountState",
      (request) => request.url,
    );
    assert.equal(observed, "https://hub.example.test/_serverFn/accountState");
  });

  it("resolves forwarded protocol with Host when X-Forwarded-Host is omitted only when proxy trust is enabled", async () => {
    const headers = {
      host: "hub.example.test",
      "x-forwarded-proto": "https",
    };

    assert.equal(await observedOrigin({}, headers), "http://hub.example.test");
    assert.equal(await observedOrigin({ trustProxy: true }, headers), "https://hub.example.test");
    assert.equal(
      await observedOrigin({ trustedClientIpHeader: "fly-client-ip" }, headers),
      "https://hub.example.test",
    );
    const disabledOrigin = await observedRequest(
      { trustProxy: false, trustedClientIpHeader: "fly-client-ip" },
      { ...headers, "fly-client-ip": "198.51.100.20" },
      "/",
      (request) =>
        `${request.headers.get(TRUSTED_REQUEST_ORIGIN_HEADER)} ${request.headers.get(INTERNAL_CLIENT_ADDRESS_HEADER)}`,
    );
    assert.equal(disabledOrigin, "http://hub.example.test 198.51.100.20");

    await withOriginServer(csrfStatus, { trustProxy: true }, async (send) => {
      assert.equal(
        (await send("/_serverFn/accountState", { ...headers, origin: "https://hub.example.test" }))
          .status,
        200,
      );
      assert.equal(
        (await send("/_serverFn/accountState", { ...headers, origin: "http://hub.example.test" }))
          .status,
        403,
      );
    });

    await withOriginServer(csrfStatus, {}, async (send) => {
      assert.equal(
        (await send("/_serverFn/accountState", { ...headers, origin: "https://hub.example.test" }))
          .status,
        403,
      );
      assert.equal(
        (await send("/_serverFn/accountState", { ...headers, origin: "http://hub.example.test" }))
          .status,
        200,
      );
    });
  });

  it("enforces Sec-Fetch-Site alongside Origin and Referer fallback", async () => {
    await withOriginServer(
      csrfStatus,
      { canonicalRequestOrigin: "https://hub.paseo.sh" },
      async (send) => {
        const request = async (headers: Record<string, string>) =>
          (await send("/_serverFn/accountState", { host: "hub.paseo.sh", ...headers })).status;

        assert.equal(await request({ "sec-fetch-site": "same-origin" }), 200);
        assert.equal(
          await request({
            "sec-fetch-site": "cross-site",
            origin: "https://hub.paseo.sh",
          }),
          403,
        );
        assert.equal(await request({ origin: "https://hub.paseo.sh" }), 200);
      },
    );
  });

  it("pins request.url origin against protocol-relative, backslash, mismatched, and credentialed targets while allowing matching absolute-form targets", async () => {
    const stream = new FailureLogStream();
    const observed: string[] = [];
    await withOriginServer(
      async (request) => {
        observed.push(request.url);
        return csrfStatus(request);
      },
      {
        canonicalRequestOrigin: "https://hub.paseo.sh",
        logger: createLogger(stream),
      },
      async (send) => {
        const protocolRelative = await send("//evil.example/_serverFn/accountState", {
          host: "hub.paseo.sh",
          origin: "https://evil.example",
        });
        assert.equal(protocolRelative.status, 403);

        const backslash = await send("/\\evil.example/_serverFn/accountState", {
          host: "hub.paseo.sh",
          origin: "https://evil.example",
        });
        assert.equal(backslash.status, 403);

        assert.deepEqual(observed, [
          "https://hub.paseo.sh//evil.example/_serverFn/accountState",
          "https://hub.paseo.sh//evil.example/_serverFn/accountState",
        ]);

        const matchingAbsolute = await send("https://hub.paseo.sh/_serverFn/accountState", {
          host: "hub.paseo.sh",
          origin: "https://hub.paseo.sh",
        });
        assert.equal(matchingAbsolute.status, 200);

        const recordsBeforeInvalid = stream.records().length;
        const absolute = await send("https://evil.example/_serverFn/accountState", {
          host: "hub.paseo.sh",
          origin: "https://evil.example",
        });
        assert.equal(absolute.status, 400);
        const credentialed = await send("https://user:pass@hub.paseo.sh/_serverFn/accountState", {
          host: "hub.paseo.sh",
          origin: "https://hub.paseo.sh",
        });
        assert.equal(credentialed.status, 400);
        assert.equal(observed.length, 3);
        assert.equal(stream.records().length, recordsBeforeInvalid);
      },
    );
  });
});

describe("CLI authorization client address", () => {
  it("uses the socket peer regardless of caller-supplied proxy headers or user agents", async () => {
    const hub = await CliAuthorizationServer.start();

    try {
      const statuses = [];
      for (let index = 0; index < 6; index += 1) {
        statuses.push(
          await hub.request({
            "cf-connecting-ip": `198.51.100.${index + 1}`,
            "x-forwarded-for": `203.0.113.${index + 1}`,
            "x-paseo-client-address": `192.0.2.${index + 1}`,
            "x-real-ip": `192.0.2.${index + 10}`,
            "user-agent": `rotating-agent-${index}`,
          }),
        );
      }

      assert.deepEqual(statuses, [201, 201, 201, 201, 201, 429]);
    } finally {
      await hub.close();
    }
  });

  const proxies = [
    {
      name: "Fly's client address header",
      configured: "fly-client-ip",
      visitor: { "fly-client-ip": "198.51.100.20" },
      otherVisitor: { "fly-client-ip": "198.51.100.21" },
      noise: (n: number) => ({
        "x-forwarded-for": `203.0.113.${n + 1}`,
        "x-paseo-client-address": `192.0.2.${n + 1}`,
        "user-agent": `rotating-agent-${n}`,
      }),
    },
    {
      name: "Cloudflare's connecting IP, however the header name is configured",
      configured: "CF-Connecting-IP",
      visitor: { "cf-connecting-ip": "198.51.100.30" },
      otherVisitor: { "cf-connecting-ip": "2001:db8::31" },
      noise: (n: number) => ({ "fly-client-ip": `104.16.0.${n + 1}` }),
    },
  ];

  for (const proxy of proxies) {
    it(`keys each visitor by ${proxy.name}`, async () => {
      const hub = await CliAuthorizationServer.start(proxy.configured);

      try {
        const statuses = [];
        for (let index = 0; index < 6; index += 1) {
          statuses.push(await hub.request({ ...proxy.visitor, ...proxy.noise(index) }));
        }
        statuses.push(await hub.request(proxy.otherVisitor));

        assert.deepEqual(statuses, [201, 201, 201, 201, 201, 429, 201]);
      } finally {
        await hub.close();
      }
    });
  }

  it("falls back to the socket peer when the configured header is missing or invalid", async () => {
    const hub = await CliAuthorizationServer.start("fly-client-ip");
    const headers = [
      {},
      { "fly-client-ip": "not-an-ip" },
      { "fly-client-ip": "198.51.100.1, 198.51.100.2" },
      { "fly-client-ip": "198.51.100.999" },
      { "fly-client-ip": "[2001:db8::1]" },
      { "x-paseo-client-address": "203.0.113.50" },
    ];

    try {
      const statuses = [];
      for (const requestHeaders of headers) statuses.push(await hub.request(requestHeaders));

      assert.deepEqual(statuses, [201, 201, 201, 201, 201, 429]);
    } finally {
      await hub.close();
    }
  });
});

describe("fetch response lifecycle", () => {
  it("runs completion cleanup only after the Node response finishes", async () => {
    let responseFinished = false;
    let cleanupRanAfterFinish = false;
    let resolveCleanup: (() => void) | undefined;
    const cleanup = new Promise<void>((resolve) => {
      resolveCleanup = resolve;
    });
    const cleanupResponse = new Response("ok");
    const onCleanup = () => {
      cleanupRanAfterFinish = responseFinished;
      resolveCleanup?.();
    };
    const server = createFetchServer(() =>
      registerResponseFinishCleanup(cleanupResponse, onCleanup),
    );
    const onResponseFinish = () => {
      responseFinished = true;
    };
    const observeResponse = (_incoming: IncomingMessage, response: ServerResponse) => {
      response.once("finish", onResponseFinish);
    };
    server.on("request", observeResponse);

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("server did not bind");
    try {
      await new Promise<void>((resolve, reject) => {
        const response = httpRequest(
          { host: "127.0.0.1", port: address.port, path: "/", method: "GET" },
          (incoming) => drainIncomingResponse(incoming, resolve),
        );
        response.once("error", reject);
        response.end();
      });
      await cleanup;
      assert.equal(responseFinished, true);
      assert.equal(cleanupRanAfterFinish, true);
    } finally {
      await closeServer(server);
    }
  });
});

describe("streamed responses", () => {
  // A stateless 2025-era MCP tool call answers over SSE and holds its server
  // open until the stream ends or is cancelled. A client that disconnects
  // before the first event must release it, not leave it waiting on a socket
  // that will never read again.
  it("cancels the response body when the client disconnects before the first chunk", async () => {
    let readStarted!: () => void;
    const bodyRead = new Promise<void>((resolve) => {
      readStarted = resolve;
    });
    let bodyCancelled!: () => void;
    const cancelled = new Promise<void>((resolve) => {
      bodyCancelled = resolve;
    });
    const server = createFetchServer(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull: () => {
              readStarted();
              return new Promise<void>(() => {});
            },
            cancel: () => bodyCancelled(),
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address !== null && typeof address !== "string");
    try {
      const request = httpRequest({
        host: "127.0.0.1",
        port: address.port,
        path: "/",
        method: "POST",
      });
      request.once("error", () => {});
      request.end("{}");
      await bodyRead;
      request.destroy();
      await cancelled;
    } finally {
      await closeServer(server);
    }
  });
});

describe("HTTP failure ownership", () => {
  it("emits exactly one record for a reported expected 4xx response", async () => {
    const stream = new CaptureStream();
    const endpoint = createSlackWebhookSource({
      appId: "A_FAKE",
      signingSecret: "formatless-fake-signing-value-8d71",
      accept: () => Promise.reject(new Error("must not accept an unsigned request")),
    });
    const server = createFetchServer((request) => endpoint.handle(request), {
      logger: createLogger(stream),
    });

    await requestOnce(server, { method: "POST", body: "{}" });
    const records = stream.records();
    assert.equal(records.length, 1);
    assert.equal(records[0]?.["operation"], "slack.webhook.verify");
    assert.equal(records[0]?.["failureKind"], "authentication");
  });

  it("emits exactly one top-level record for a genuinely unreported 5xx response", async () => {
    const stream = new CaptureStream();
    const server = createFetchServer(() => new Response("failed", { status: 503 }), {
      logger: createLogger(stream),
    });

    await requestOnce(server);
    const records = stream.records();
    assert.equal(records.length, 1);
    assert.equal(records[0]?.["operation"], "http.response");
    assert.equal(records[0]?.["status"], 503);
  });

  it.each(["TRACE", "trace"])(
    "answers 501 over HTTP for Fetch-unsupported method %s without reporting a failure",
    async (method) => {
      const stream = new CaptureStream();
      let handled = 0;
      const server = createFetchServer(
        () => {
          handled += 1;
          return new Response("ok");
        },
        { logger: createLogger(stream) },
      );
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      assert.ok(address !== null && typeof address !== "string");
      try {
        const response = await sendHttpMethod(address.port, method, "/health");
        assert.deepEqual(response, {
          status: 501,
          contentType: "text/plain; charset=utf-8",
          body: "Not Implemented",
        });
      } finally {
        await closeServer(server);
      }
      assert.equal(handled, 0);
      assert.deepEqual(stream.records(), []);
    },
  );

  // Node's HTTP/1.1 parser routes CONNECT to the 'connect' event and rejects TRACK with 400
  // before reaching the request listener, so exercise both directly through the listener.
  it.each(["CONNECT", "TRACK"])(
    "answers 501 in the request listener for %s without reporting a failure",
    async (method) => {
      const stream = new CaptureStream();
      let handled = 0;
      const listener = createFetchRequestListener(
        () => {
          handled += 1;
          return new Response("ok");
        },
        { logger: createLogger(stream) },
      );
      const response = await invokeListener(listener, method, "/health");
      assert.deepEqual(response, {
        status: 501,
        contentType: "text/plain; charset=utf-8",
        body: "Not Implemented",
      });
      assert.equal(handled, 0);
      assert.deepEqual(stream.records(), []);
    },
  );

  it("does not duplicate a public API owner record with the HTTP fallback", async () => {
    const stream = new CaptureStream();
    const failure = new Error("storage exploded with formatless-secret-f09e");
    const failOperation = () => Promise.reject(failure);
    const operations: PublicOperations = {
      rotateWebhookSecret: failOperation,
      listTriggers: failOperation,
      validateTrigger: failOperation,
      installTrigger: failOperation,
      listProjects: failOperation,
      listConfigurationResources: failOperation,
      listSetupResources: failOperation,
      validateConfiguration: failOperation,
      installConfiguration: failOperation,
      dispatchManualRun: failOperation,
      issueEnrollmentToken: failOperation,
    };
    const api = createPublicApi(
      {
        status: "enabled",
        authenticator: {
          authorize: () =>
            Promise.resolve({
              status: "authorized" as const,
              access: {
                kind: "apiKey" as const,
                credentialId: "credential-fake",
                organizationId: "organization-fake",
                scopes: ["projects:read" as const],
              },
            }),
        },
      },
      operations,
    );
    const server = createFetchServer((request) => api.handle(request), {
      logger: createLogger(stream),
    });

    await requestOnce(
      server,
      { headers: { authorization: "Bearer fake-not-logged" } },
      "/api/v1/projects",
    );
    const records = stream.records();
    assert.equal(records.length, 1);
    assert.equal(records[0]?.["operation"], "public-api.listProjects");
    assert.equal(records[0]?.["status"], 500);
    assert.equal(stream.text().includes("formatless-secret-f09e"), false);
    assert.equal(stream.text().includes("fake-not-logged"), false);
  });
});

class CaptureStream extends Writable {
  private readonly chunks: string[] = [];

  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.chunks.push(chunk.toString());
    callback();
  }

  records(): Record<string, unknown>[] {
    return this.text()
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => logRecordSchema.parse(JSON.parse(line)));
  }

  text(): string {
    return this.chunks.join("");
  }
}

const logRecordSchema = z.record(z.string(), z.unknown());

async function requestOnce(
  server: ReturnType<typeof createFetchServer>,
  init?: RequestInit,
  path = "/failure",
): Promise<void> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("server did not bind");
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, init);
    await response.body?.cancel();
  } finally {
    await closeServer(server);
  }
}

function drainIncomingResponse(incoming: IncomingMessage, resolve: () => void): void {
  incoming.resume();
  incoming.once("end", resolve);
}

function closeServer(server: ReturnType<typeof createFetchServer>): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) resolve();
      else reject(error);
    });
  });
}

function sendHttpMethod(port: number, method: string, path: string): Promise<ObservedResponse> {
  return new Promise<ObservedResponse>((resolve, reject) => {
    const outgoing = httpRequest({ host: "127.0.0.1", port, path, method }, (incoming) => {
      const chunks: Buffer[] = [];
      incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
      incoming.once("end", () =>
        resolve({
          status: incoming.statusCode ?? 0,
          contentType: incoming.headers["content-type"],
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    });
    outgoing.once("error", reject);
    outgoing.end();
  });
}

async function invokeListener(
  listener: ReturnType<typeof createFetchRequestListener>,
  method: string,
  path: string,
): Promise<ObservedResponse> {
  const socket = new Socket();
  const incoming = new IncomingMessage(socket);
  incoming.method = method;
  incoming.url = path;
  incoming.headers = { host: "hub.example.test" };
  const outgoing = new ServerResponse(incoming);
  const chunks: Buffer[] = [];
  let finished!: () => void;
  const done = new Promise<void>((resolve) => {
    finished = resolve;
  });
  const originalWrite = outgoing.write.bind(outgoing);
  const originalEnd = outgoing.end.bind(outgoing);
  outgoing.write = (chunk: string | Uint8Array) => {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return true;
  };
  outgoing.end = (chunk?: unknown) => {
    if (typeof chunk === "string" || Buffer.isBuffer(chunk)) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    outgoing.write = originalWrite;
    outgoing.end = originalEnd;
    socket.destroy();
    finished();
    return outgoing;
  };
  listener(incoming, outgoing);
  await done;
  const contentType = outgoing.getHeader("content-type");
  return {
    status: outgoing.statusCode,
    contentType: typeof contentType === "string" ? contentType : undefined,
    body: Buffer.concat(chunks).toString("utf8"),
  };
}

function observedOrigin(
  options: FetchRequestOptions,
  headers: Record<string, string>,
): Promise<string> {
  return observedRequest(options, headers, "/", (request) =>
    request.headers.get(TRUSTED_REQUEST_ORIGIN_HEADER),
  );
}

async function observedRequest(
  options: FetchRequestOptions,
  headers: Record<string, string>,
  path: string,
  select: (request: Request) => string | null,
): Promise<string> {
  return withOriginServer(
    (request) => new Response(select(request)),
    options,
    async (send) => (await send(path, headers)).body,
  );
}

interface ObservedResponse {
  status: number;
  contentType: string | undefined;
  body: string;
}

async function withOriginServer<T>(
  handler: (request: Request) => Response | Promise<Response>,
  options: FetchRequestOptions,
  run: (
    send: (path: string, headers: Record<string, string>) => Promise<ObservedResponse>,
    port: number,
  ) => Promise<T>,
): Promise<T> {
  const server = createFetchServer(handler, options);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("server did not bind");
  try {
    const send = (path: string, headers: Record<string, string>) =>
      new Promise<ObservedResponse>((resolve, reject) => {
        const outgoing = httpRequest(
          { host: "127.0.0.1", port: address.port, path, headers },
          (incoming) => {
            const chunks: Buffer[] = [];
            incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
            incoming.once("end", () =>
              resolve({
                status: incoming.statusCode ?? 0,
                contentType: incoming.headers["content-type"],
                body: Buffer.concat(chunks).toString("utf8"),
              }),
            );
          },
        );
        outgoing.once("error", reject);
        outgoing.end();
      });
    return await run(send, address.port);
  } finally {
    await closeServer(server);
  }
}

async function csrfStatus(request: Request): Promise<Response> {
  const ctx: Parameters<typeof isCsrfRequestAllowed>[1] = {
    request,
    pathname: new URL(request.url).pathname,
    handlerType: "serverFn",
    context: undefined,
    next: () => Promise.reject(new Error("unexpected next call")),
  };
  const allowed = await isCsrfRequestAllowed({}, ctx);
  return new Response(allowed ? "ok" : "Forbidden", { status: allowed ? 200 : 403 });
}

class CliAuthorizationServer {
  private constructor(
    private readonly origin: string,
    private readonly server: ReturnType<typeof createFetchServer>,
  ) {}

  static async start(trustedClientIpHeader?: string): Promise<CliAuthorizationServer> {
    const database = createMemoryDatabase({ organizationIds: ["acme"] });
    const authorizations = new CliAuthorizations(database, undefined, "https://hub.paseo.test");
    const server = createFetchServer(
      (request) => authorizations.start(request),
      trustedClientIpHeader === undefined ? {} : { trustedClientIpHeader },
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("CLI authorization server did not bind a TCP address");
    }
    return new CliAuthorizationServer(`http://127.0.0.1:${address.port}`, server);
  }

  async request(headers: Record<string, string>): Promise<number> {
    const response = await fetch(`${this.origin}/api/v1/cli-authorizations`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({}),
    });
    await response.body?.cancel();
    return response.status;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.close((error) => {
        if (error !== undefined) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  }
}
