import assert from "node:assert/strict";
import { Agent, request as httpRequest, type IncomingMessage } from "node:http";
import { connect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { afterEach, describe, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import { createLogger } from "../logger.js";
import { createHubServer, type HubServer, type HubServerOptions } from "./hub-server.js";

/**
 * Stands in for the application runtime at the server boundary: accepts daemon WebSockets on
 * upgrade, and on stop closes them with 1001 the way `ActiveDaemonRegistry.stop()` does.
 */
class FakeRuntime {
  readonly sockets = new WebSocketServer({ noServer: true });
  stopStarted = false;
  stopped = false;
  /** When set, stop waits for it before closing daemon sockets. */
  stopGate: Promise<void> | undefined;

  upgrade = async (request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> => {
    this.sockets.handleUpgrade(request, socket, head, () => undefined);
  };

  stop = async (): Promise<void> => {
    this.stopStarted = true;
    await this.stopGate;
    await Promise.all(
      Array.from(
        this.sockets.clients,
        (socket) =>
          new Promise<void>((resolve) => {
            socket.once("close", () => resolve());
            socket.close(1001, "server shutdown");
          }),
      ),
    );
    this.stopped = true;
  };
}

const agents: Agent[] = [];
const servers: HubServer[] = [];
const sockets: Socket[] = [];

afterEach(async () => {
  for (const agent of agents.splice(0)) agent.destroy();
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.allSettled(servers.splice(0).map((server) => server.close()));
});

async function startHubServer(
  runtime: FakeRuntime,
  fetch: (request: Request) => Promise<Response> = async () => new Response("ok"),
  options: Partial<Pick<HubServerOptions, "drainTimeoutMs" | "originSecret" | "logger">> = {},
) {
  const server = createHubServer({
    fetch,
    upgrade: runtime.upgrade,
    stopRuntime: runtime.stop,
    ...options,
  });
  servers.push(server);
  const address = await server.listen(0, "127.0.0.1");
  return { server, origin: `http://127.0.0.1:${address.port}` };
}

function keepAliveAgent(): Agent {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  agents.push(agent);
  return agent;
}

function get(
  agent: Agent,
  url: string,
): Promise<{ status: number; body: string; connection: string | undefined }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { agent }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => (body += chunk));
      response.on("end", () =>
        resolve({
          status: response.statusCode ?? 0,
          body,
          connection: response.headers.connection,
        }),
      );
      response.on("error", reject);
    });
    request.on("error", reject);
    request.end();
  });
}

async function connectDaemon(origin: string): Promise<{ closeCode: Promise<number> }> {
  const socket = new WebSocket(`${origin.replace("http", "ws")}/api/daemons/socket`);
  const closeCode = new Promise<number>((resolve) => socket.once("close", (code) => resolve(code)));
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("error", reject);
  });
  return { closeCode };
}

/** Starts a GET and resolves once the response headers arrive, while its body is still open. */
function openStream(agent: Agent, url: string): Promise<{ body: Promise<string> }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { agent }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => (body += chunk));
      resolve({
        body: new Promise((settle, fail) => {
          response.on("end", () => settle(body));
          response.on("error", fail);
        }),
      });
    });
    request.on("error", reject);
    request.end();
  });
}

function withinMs<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} did not settle within ${ms}ms`)), ms);
    }),
  ]);
}

describe("hub server shutdown", () => {
  it("stops the runtime and closes while a daemon WebSocket and a keep-alive connection are open", async () => {
    const runtime = new FakeRuntime();
    const { server, origin } = await startHubServer(runtime);
    const daemon = await connectDaemon(origin);
    const browser = keepAliveAgent();
    assert.equal((await get(browser, `${origin}/`)).status, 200);

    await withinMs(server.close(), 2_000, "server.close()");

    assert.equal(runtime.stopped, true);
    assert.equal(await daemon.closeCode, 1001);
  });

  it("answers a request on a reused connection during shutdown without reaching the runtime", async () => {
    const runtime = new FakeRuntime();
    const paths: string[] = [];
    let finishStream!: () => void;
    const { server, origin } = await startHubServer(runtime, async (request) => {
      const path = new URL(request.url).pathname;
      paths.push(path);
      if (path !== "/stream") return new Response("ok");
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("streamed"));
          finishStream = () => controller.close();
        },
      });
      return new Response(body);
    });
    const browser = keepAliveAgent();
    const streamed = await openStream(browser, `${origin}/stream`);
    const stopGate = deferred();
    runtime.stopGate = stopGate.promise;

    const closed = server.close();
    finishStream();
    assert.equal(await streamed.body, "streamed");
    await waitFor(() => runtime.stopStarted, "runtime stop to start");
    const late = await get(browser, `${origin}/late`);
    stopGate.resolve();
    await withinMs(closed, 2_000, "server.close()");

    assert.deepEqual(late, { status: 503, body: "Hub is shutting down", connection: "close" });
    assert.deepEqual(paths, ["/stream"]);
  });

  it("answers every request a connection sent before shutdown", async () => {
    const runtime = new FakeRuntime();
    const paths: string[] = [];
    const bothStarted = deferred();
    const finish = deferred();
    const { server, origin } = await startHubServer(runtime, async (request) => {
      paths.push(new URL(request.url).pathname);
      if (paths.length === 2) bothStarted.resolve();
      await finish.promise;
      return new Response("ok");
    });
    const socket = connect(Number(new URL(origin).port), "127.0.0.1");
    sockets.push(socket);
    let received = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => (received += chunk));
    const ended = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    socket.write(
      "GET /first HTTP/1.1\r\nHost: hub.test\r\n\r\nGET /second HTTP/1.1\r\nHost: hub.test\r\n\r\n",
    );
    await bothStarted.promise;

    const closed = server.close();
    finish.resolve();
    await withinMs(closed, 2_000, "server.close()");
    await ended;

    assert.equal(received.match(/HTTP\/1\.1 200 OK/gu)?.length, 2, received);
    assert.equal(runtime.stopped, true);
  });

  it("stops the runtime once the drain timeout passes for a request that never finishes", async () => {
    const runtime = new FakeRuntime();
    const requestStarted = deferred();
    const { server, origin } = await startHubServer(
      runtime,
      async () => {
        requestStarted.resolve();
        return new Promise<Response>(() => undefined);
      },
      { drainTimeoutMs: 50 },
    );
    get(keepAliveAgent(), `${origin}/stuck`).catch(() => undefined);
    await requestStarted.promise;

    await withinMs(server.close(), 2_000, "server.close()");

    assert.equal(runtime.stopped, true);
  });

  it("lets an in-flight request finish before stopping the runtime", async () => {
    const runtime = new FakeRuntime();
    const requestStarted = deferred();
    const finishRequest = deferred();
    const { server, origin } = await startHubServer(runtime, async () => {
      requestStarted.resolve();
      await finishRequest.promise;
      return new Response("finished");
    });
    const response = get(keepAliveAgent(), `${origin}/slow`);
    await requestStarted.promise;

    const closed = server.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(runtime.stopStarted, false);
    finishRequest.resolve();
    await withinMs(closed, 2_000, "server.close()");

    assert.deepEqual(await response, { status: 200, body: "finished", connection: "close" });
    assert.equal(runtime.stopped, true);
  });
});

describe("origin secret", () => {
  const secret = "edge-secret-value";
  const header = "x-paseo-origin-secret";

  async function start(originSecret?: string) {
    const lines: string[] = [];
    const logger = createLogger({ write: (line) => void lines.push(line) });
    logger.level = "warn";
    const reached: string[] = [];
    const started = await startHubServer(
      new FakeRuntime(),
      async (request) => {
        reached.push(new URL(request.url).pathname);
        return new Response("ok");
      },
      { logger, ...(originSecret === undefined ? {} : { originSecret }) },
    );
    return { ...started, reached, lines };
  }

  async function status(origin: string, path: string, headers: Record<string, string> = {}) {
    const response = await fetch(`${origin}${path}`, { headers });
    return { status: response.status, body: await response.text() };
  }

  function upgradeStatus(origin: string, headers: Record<string, string>): Promise<number> {
    const socket = new WebSocket(`${origin.replace("http", "ws")}/api/daemons/socket`, {
      headers,
    });
    return new Promise((resolve, reject) => {
      socket.once("open", () => {
        socket.close();
        resolve(101);
      });
      socket.once("unexpected-response", (_request, response) => {
        resolve(response.statusCode ?? 0);
        response.resume();
      });
      socket.once("error", reject);
    });
  }

  it("changes nothing when no secret is configured", async () => {
    const { origin, reached } = await start();
    assert.equal((await status(origin, "/api/projects")).status, 200);
    assert.equal((await status(origin, "/api/projects", { [header]: "anything" })).status, 200);
    assert.equal(await upgradeStatus(origin, {}), 101);
    assert.deepEqual(reached, ["/api/projects", "/api/projects"]);
  });

  it("treats an empty secret as not configured", async () => {
    const { origin } = await start("");
    assert.equal((await status(origin, "/api/projects")).status, 200);
  });

  it("refuses requests without the secret before they reach the application", async () => {
    const { origin, reached } = await start(secret);
    const missing = await status(origin, "/api/projects");
    const wrong = await status(origin, "/api/projects", { [header]: "edge-secret-valuf" });
    const shorter = await status(origin, "/api/projects", { [header]: "edge" });

    assert.deepEqual([missing.status, wrong.status, shorter.status], [403, 403, 403]);
    assert.equal(missing.body, "Forbidden");
    assert.deepEqual(reached, []);
  });

  it("admits requests carrying the secret, whatever the header's case", async () => {
    const { origin, reached } = await start(secret);
    assert.equal((await status(origin, "/api/projects", { [header]: secret })).status, 200);
    assert.equal((await status(origin, "/", { "X-Paseo-Origin-Secret": secret })).status, 200);
    assert.deepEqual(reached, ["/api/projects", "/"]);
  });

  it("keeps the health check reachable without the secret for GET and HEAD only", async () => {
    const { origin, reached, lines } = await start(secret);
    assert.equal((await status(origin, "/health")).status, 200);
    assert.equal((await fetch(`${origin}/health`, { method: "HEAD" })).status, 200);
    assert.equal((await status(origin, "/health/")).status, 403);
    assert.equal((await status(origin, "/healthz")).status, 403);
    const traceStatus = await rawMethodStatus(origin, "TRACE", "/health");
    const postStatus = await rawMethodStatus(origin, "POST", "/health");
    assert.equal(traceStatus, 403);
    assert.equal(postStatus, 403);
    assert.deepEqual(reached, ["/health", "/health"]);
    assert.equal(
      lines.some((line) => line.includes('"operation":"http.request"')),
      false,
    );
  });

  it("applies the same rule to daemon WebSocket upgrades", async () => {
    const { origin } = await start(secret);
    assert.equal(await upgradeStatus(origin, {}), 403);
    assert.equal(await upgradeStatus(origin, { [header]: "wrong" }), 403);
    assert.equal(await upgradeStatus(origin, { [header]: secret }), 101);
  });

  it("logs each refusal with secret-safe provenance and without secrets or query strings", async () => {
    const { origin, lines } = await start(secret);
    await status(origin, "/api/projects?key=query-value", {
      [header]: "presented-value",
      "cf-ray": "ray-secret-value",
      "fly-client-ip": "203.0.113.42",
    });
    await upgradeStatus(origin, { authorization: "Bearer other-value" });
    await status(origin, "/api/admitted", { [header]: secret });
    await status(origin, "/health");

    const host = new URL(origin).host;
    const entry = z.object({
      level: z.number(),
      operation: z.string(),
      component: z.string(),
      status: z.number(),
      method: z.string(),
      path: z.string(),
      upgrade: z.boolean(),
      secretState: z.enum(["missing", "mismatch"]),
      host: z.string(),
      hasCfRay: z.boolean(),
      flyClientIp: z.string().optional(),
    });
    const logged = lines.map((line) => entry.parse(JSON.parse(line)));
    const refusal = { level: 40, operation: "http.origin_gate", component: "http", status: 403 };
    assert.deepEqual(logged, [
      {
        ...refusal,
        method: "GET",
        path: "/api/projects",
        upgrade: false,
        secretState: "mismatch",
        host,
        hasCfRay: true,
        flyClientIp: "203.0.113.42",
      },
      {
        ...refusal,
        method: "GET",
        path: "/api/daemons/socket",
        upgrade: true,
        secretState: "missing",
        host,
        hasCfRay: false,
      },
    ]);
    assert.doesNotMatch(lines.join(""), /-value|\?/u);
    assert.doesNotMatch(lines.join(""), new RegExp(secret, "u"));
  });
});

function rawMethodStatus(origin: string, method: string, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(`${origin}${path}`, { method }, (response) => {
      response.resume();
      response.once("end", () => resolve(response.statusCode ?? 0));
    });
    request.once("error", reject);
    request.end();
  });
}

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => (resolve = settle));
  return { promise, resolve };
}

async function waitFor(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
