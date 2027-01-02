import {
  createServer,
  type IncomingMessage,
  type RequestListener,
  type Server,
  type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { isIP } from "node:net";
import type { Logger } from "pino";
import { logger as defaultLogger } from "../logger.js";
import {
  failureWasReported,
  reportFailure,
  runWithFailureTracking,
  withReference,
} from "../failures/index.js";
import { INTERNAL_CLIENT_ADDRESS_HEADER } from "./client-address.js";
import { takeResponseLifecycle } from "./response-lifecycle.js";
import { TRUSTED_REQUEST_ORIGIN_HEADER } from "./request-origin.js";

export type FetchHandler = (request: Request) => Response | Promise<Response>;

interface StreamingRequestInit extends RequestInit {
  duplex: "half";
}

export interface FetchRequestOptions {
  trustedClientIpHeader?: string;
  /** Trust X-Forwarded-Proto and X-Forwarded-Host when canonicalRequestOrigin is unset. */
  trustProxy?: boolean;
  /** Explicit public URL whose origin is authoritative over proxy request metadata. */
  canonicalRequestOrigin?: string;
  logger?: Pick<Logger, "warn" | "error">;
}

interface FetchServerOptions extends FetchRequestOptions {
  /** Test and embedded adapters may terminate TLS directly; production normally uses its proxy. */
  tls?: { key: string; cert: string };
}

export function createFetchServer(
  fetchHandler: FetchHandler,
  options: FetchServerOptions = {},
): Server {
  const { tls, ...requestOptions } = options;
  const listener = createFetchRequestListener(fetchHandler, requestOptions);
  return tls === undefined ? createServer(listener) : createHttpsServer(tls, listener);
}

/** Answers each Node request by forwarding it to a fetch handler. */
export function createFetchRequestListener(
  fetchHandler: FetchHandler,
  options: FetchRequestOptions = {},
): RequestListener {
  const resolvedOptions = {
    ...options,
    ...(options.canonicalRequestOrigin === undefined
      ? {}
      : { canonicalRequestOrigin: parseHttpOrigin(options.canonicalRequestOrigin) }),
  };
  return (request, response) => {
    void forwardRequest(fetchHandler, request, response, resolvedOptions);
  };
}

/** HTTP methods forbidden by the Fetch Standard that throw TypeError in `new Request()`. */
const UNSUPPORTED_FETCH_METHODS = new Set(["CONNECT", "TRACE", "TRACK"]);

function rejectBeforeFetch(
  incoming: IncomingMessage,
  outgoing: ServerResponse,
  options: FetchRequestOptions,
): URL | undefined {
  const method = incoming.method ?? "GET";
  if (UNSUPPORTED_FETCH_METHODS.has(method.toUpperCase())) {
    sendPlainText(outgoing, 501, "Not Implemented");
    return undefined;
  }
  const origin = requestOrigin(incoming, options);
  const url = requestUrl(origin, incoming.url);
  if (url === undefined) {
    sendPlainText(outgoing, 400, "Bad Request");
    return undefined;
  }
  return url;
}

function sendPlainText(outgoing: ServerResponse, status: number, body: string): void {
  outgoing.statusCode = status;
  outgoing.setHeader("content-type", "text/plain; charset=utf-8");
  outgoing.end(body);
}

async function forwardRequest(
  fetchHandler: FetchHandler,
  incoming: IncomingMessage,
  outgoing: ServerResponse,
  options: FetchRequestOptions,
): Promise<void> {
  try {
    const url = rejectBeforeFetch(incoming, outgoing, options);
    if (url === undefined) return;
    const clientAddress = resolveClientAddress(incoming, options.trustedClientIpHeader);
    const request = toRequest(incoming, clientAddress, url, () => {
      // Let the client read the response before closing a connection with an unread body.
      outgoing.shouldKeepAlive = false;
    });
    const tracked = await runWithFailureTracking(async () => {
      const response = await fetchHandler(request);
      return { response, failureReported: failureWasReported() };
    }, options.logger);
    const { response } = tracked;
    let responseRequestId: string | undefined;
    if (response.status >= 400 && !tracked.failureReported) {
      responseRequestId = reportFailure(
        new Error(`HTTP response completed with status ${response.status}`),
        {
          operation: "http.response",
          component: "http",
          method: request.method,
          path: new URL(request.url).pathname,
          status: response.status,
        },
        {
          status: response.status,
          ...(options.logger === undefined ? {} : { logger: options.logger }),
        },
      ).requestId;
    }
    const lifecycle = takeResponseLifecycle(response);
    let responseForwarded = false;
    let lifecycleSettled = false;
    const runLifecycle = (callback: (() => void | Promise<void>) | undefined): void => {
      if (callback === undefined || lifecycleSettled) return;
      lifecycleSettled = true;
      void Promise.resolve(callback()).catch((error: unknown) => {
        reportFailure(
          error,
          { operation: "http.response.lifecycle", component: "http", method: request.method },
          options.logger === undefined ? {} : { logger: options.logger },
        );
      });
    };
    const abortLifecycle = (): void => {
      if (lifecycle === undefined) return;
      runLifecycle(lifecycle.onAbort);
    };
    if (lifecycle !== undefined) {
      outgoing.once("finish", () => {
        if (!responseForwarded) {
          abortLifecycle();
          return;
        }
        runLifecycle(lifecycle.onFinish);
      });
      const markResponseAborted = () => {
        if (outgoing.writableFinished) return;
        responseForwarded = false;
        abortLifecycle();
      };
      outgoing.once("close", markResponseAborted);
      outgoing.once("error", markResponseAborted);
    }
    outgoing.statusCode = response.status;
    outgoing.statusMessage = response.statusText;
    for (const [name, value] of response.headers) outgoing.setHeader(name, value);
    if (responseRequestId !== undefined) outgoing.setHeader("x-request-id", responseRequestId);
    const cookies = response.headers.getSetCookie();
    if (cookies.length > 0) outgoing.setHeader("set-cookie", cookies);
    if (response.body === null) {
      responseForwarded = true;
      outgoing.end();
      return;
    }
    const reader = response.body.getReader();
    // A client that disconnects never reads again: release a streamed body
    // (an MCP SSE exchange holds its server open until then) instead of
    // waiting for the next chunk or for a drain that will not come.
    const cancelBody = (): void => {
      if (!outgoing.writableFinished) void reader.cancel().catch(() => {});
    };
    if (outgoing.destroyed) cancelBody();
    else outgoing.once("close", cancelBody);
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done || outgoing.destroyed) break;
      if (!outgoing.write(chunk.value)) await drainOrClose(outgoing);
    }
    if (outgoing.destroyed) return;
    responseForwarded = true;
    outgoing.end();
  } catch (error) {
    const path = safeRequestPath(incoming.url);
    const report = reportFailure(
      error,
      {
        operation: "http.request",
        component: "http",
        method: incoming.method ?? "GET",
        path,
      },
      { logger: options.logger ?? defaultLogger },
    );
    outgoing.statusCode = 500;
    outgoing.setHeader("x-request-id", report.requestId);
    if (path.startsWith("/api/")) {
      outgoing.setHeader("content-type", "application/json; charset=utf-8");
      outgoing.end(
        JSON.stringify({
          error: "internal_error",
          message: "Hub couldn't complete this API request.",
          requestId: report.requestId,
        }),
      );
      return;
    }
    outgoing.setHeader("content-type", "text/plain; charset=utf-8");
    outgoing.end(withReference("Hub couldn't complete this request.", report.requestId));
  }
}

function drainOrClose(outgoing: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const settle = (): void => {
      outgoing.off("drain", settle);
      outgoing.off("close", settle);
      resolve();
    };
    outgoing.once("drain", settle);
    outgoing.once("close", settle);
  });
}

function safeRequestPath(value: string | undefined): string {
  if (value === undefined) return "/";
  try {
    return new URL(value, "http://localhost").pathname;
  } catch {
    return "<invalid-path>";
  }
}

function toRequest(
  incoming: IncomingMessage,
  clientAddress: string,
  url: URL,
  onBodyCancelled: () => void,
): Request {
  const method = incoming.method ?? "GET";
  const headers = requestHeaders(incoming);
  headers.set(INTERNAL_CLIENT_ADDRESS_HEADER, clientAddress);
  headers.set(TRUSTED_REQUEST_ORIGIN_HEADER, url.origin);
  const base = { method, headers } satisfies RequestInit;
  if (method === "GET" || method === "HEAD") {
    return new Request(url, base);
  }
  const streaming = {
    ...base,
    body: requestBody(incoming, onBodyCancelled),
    duplex: "half",
  } satisfies StreamingRequestInit;
  return new Request(url, streaming);
}

/**
 * Pins the parsed URL's origin so protocol-relative (`//evil.example/...`), backslash
 * (`/\evil.example/...`), credentialed, or foreign absolute-form targets cannot replace the
 * request authority. Matching credential-free HTTP(S) absolute-form proxy targets still pass.
 */
function requestUrl(origin: string | undefined, rawTarget: string | undefined): URL | undefined {
  if (origin === undefined) return undefined;
  const target = rawTarget ?? "/";
  try {
    const url = target.startsWith("/") ? new URL(`${origin}${target}`) : new URL(target);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    if (url.username !== "" || url.password !== "") return undefined;
    return url.origin === origin ? url : undefined;
  } catch {
    return undefined;
  }
}

function resolveClientAddress(
  incoming: IncomingMessage,
  trustedClientIpHeader: string | undefined,
): string {
  const peerAddress = incoming.socket.remoteAddress ?? "unknown";
  if (trustedClientIpHeader === undefined) return peerAddress;
  const value = incoming.headers[trustedClientIpHeader.toLowerCase()];
  if (typeof value !== "string") return peerAddress;
  const address = value.trim();
  return isIP(address) === 0 ? peerAddress : address;
}

function requestBody(
  incoming: IncomingMessage,
  onCancelled: () => void,
): ReadableStream<Uint8Array> {
  let iterator: AsyncIterator<unknown> | undefined;
  const source = {
    type: "bytes",
    async pull(controller) {
      iterator ??= incoming.iterator({ destroyOnReturn: false });
      try {
        const chunk = await iterator.next();
        if (chunk.done) {
          controller.close();
          return;
        }
        controller.enqueue(readChunk(chunk.value));
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel() {
      onCancelled();
      await iterator?.return?.();
    },
  } satisfies UnderlyingByteSource;
  return new ReadableStream(source);
}

function readChunk(value: unknown): Uint8Array<ArrayBuffer> {
  if (typeof value === "string") return new TextEncoder().encode(value);
  if (value instanceof Uint8Array) return Uint8Array.from(value);
  throw new TypeError("request body contained an unsupported chunk");
}

function requestHeaders(incoming: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else if (value !== undefined) {
      headers.set(name, value);
    }
  }
  headers.delete(TRUSTED_REQUEST_ORIGIN_HEADER);
  return headers;
}

/** Returns undefined when the caller's headers do not name a usable origin. */
function requestOrigin(
  incoming: IncomingMessage,
  options: FetchRequestOptions,
): string | undefined {
  if (options.canonicalRequestOrigin !== undefined) return options.canonicalRequestOrigin;
  const directProtocol = Reflect.get(incoming.socket, "encrypted") === true ? "https" : "http";
  const directHost = incoming.headers.host;
  const trustsProxy = options.trustProxy ?? options.trustedClientIpHeader !== undefined;
  if (!trustsProxy) {
    return validatedOrigin(directProtocol, directHost);
  }
  const forwardedProtocol = firstForwardedValue(
    incoming.headers["x-forwarded-proto"],
  )?.toLowerCase();
  const forwardedHost = firstForwardedValue(incoming.headers["x-forwarded-host"]);
  return validatedOrigin(forwardedProtocol ?? directProtocol, forwardedHost ?? directHost);
}

function parseHttpOrigin(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("invalid origin");
  if (url.username !== "" || url.password !== "") throw new Error("invalid origin");
  return url.origin;
}

function firstForwardedValue(value: string | string[] | undefined): string | undefined {
  const candidate = Array.isArray(value) ? value[0] : value;
  const normalized = candidate?.split(",", 1)[0]?.trim();
  return normalized === undefined || normalized.length === 0 ? undefined : normalized;
}

function validatedOrigin(protocol: string, host: string | undefined): string | undefined {
  if (protocol !== "http" && protocol !== "https") return undefined;
  if (host === undefined || /[\\/@\s]/u.test(host)) return undefined;
  try {
    const url = new URL(`${protocol}://${host}`);
    return url.pathname === "/" && url.search === "" && url.hash === "" ? url.origin : undefined;
  } catch {
    return undefined;
  }
}
