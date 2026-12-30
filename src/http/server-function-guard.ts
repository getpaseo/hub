import { defaultSerovalPlugins } from "@tanstack/router-core";
import { getNormalizedURL } from "@tanstack/router-core/ssr/server";
import { fromJSON, type SerovalJSON } from "seroval";
import { readBoundedRequestBody } from "./request-body.js";

const SERVER_FUNCTION_BASE = "/_serverFn/";
/** Sent by the browser client on every server function call, and by nothing else. */
const SERVER_FUNCTION_HEADER = "x-tsr-serverFn";
/** Start already refuses a GET payload over this many characters. */
const MAX_GET_PAYLOAD_LENGTH = 1_000_000;
/** Start reads a POST body without a limit; Hub's server function inputs are far below this. */
const MAX_POST_BODY_BYTES = 2 * 1024 * 1024;

/**
 * Answers server function requests the browser client does not send (an empty function id, a
 * missing protocol header, a payload that does not decode) with a plain 400 before they reach
 * Start, and answers a POST body over the size limit with a 413 instead of buffering it.
 * Requests that follow the client's protocol come back for Start to handle, with the body intact:
 * unknown function ids (a tab from an earlier deploy) and handler failures stay Start's to answer.
 */
export async function guardServerFunctionRequest(request: Request): Promise<Request | Response> {
  // Match Start's own URL normalization so encoded paths like /_%73erverFn/ hit the same guard,
  // while leaving protocol-relative URLs (e.g. //_serverFn/) for Start's 308 redirect.
  const { url, handledProtocolRelativeURL } = getNormalizedURL(request.url);
  if (handledProtocolRelativeURL) return request;
  if (!url.pathname.startsWith(SERVER_FUNCTION_BASE)) return request;
  if (functionId(url.pathname) === "") return badRequest();
  if (request.headers.get(SERVER_FUNCTION_HEADER) !== "true") return badRequest();
  return request.method === "GET" ? guardGet(request, url) : guardBody(request);
}

function functionId(pathname: string): string {
  return pathname.slice(SERVER_FUNCTION_BASE.length).split("/")[0] ?? "";
}

/** Start reads a GET payload with no empty-object shortcut: anything present must decode. */
function guardGet(request: Request, url: URL): Request | Response {
  const payload = url.searchParams.get("payload");
  if (payload === null || payload === "") return request;
  const withinLimit = payload.length <= MAX_GET_PAYLOAD_LENGTH;
  return withinLimit && decodes(payload, { emptyIsValid: false }) ? request : badRequest();
}

/**
 * Whatever its content type, a body is read once under the size limit; Start gets a request
 * carrying the same bytes. Only a JSON body is checked for decoding, where Start treats a falsy
 * value as no payload.
 */
async function guardBody(request: Request): Promise<Request | Response> {
  if (request.body === null) return request;
  const body = await readBoundedRequestBody(request, MAX_POST_BODY_BYTES);
  if (body instanceof Response) return body;
  const isJson = request.headers.get("content-type")?.includes("application/json") === true;
  if (isJson && !decodes(new TextDecoder().decode(body), { emptyIsValid: true })) {
    return badRequest();
  }
  return new Request(request, { method: request.method, body: new Uint8Array(body) });
}

/** Hub registers no serialization adapters, so Start's default plugins are the ones that decode. */
function decodes(json: string, options: { emptyIsValid: boolean }): boolean {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!parsed) return options.emptyIsValid;
    if (!isSerovalJSON(parsed)) return false;
    const payload: unknown = fromJSON(parsed, { plugins: defaultSerovalPlugins });
    return typeof payload === "object" && payload !== null;
  } catch {
    return false;
  }
}

function isSerovalJSON(value: unknown): value is SerovalJSON {
  return (
    typeof value === "object" && value !== null && "t" in value && "f" in value && "m" in value
  );
}

function badRequest(): Response {
  return Response.json({ error: "bad_request" }, { status: 400 });
}
