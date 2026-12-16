import { createStartHandler, defaultStreamHandler } from "@tanstack/react-start/server";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import {
  handleDaemonUpgrade as handleProductionDaemonUpgrade,
  startProductionRuntime as startHubProductionRuntime,
  stopProductionRuntime,
} from "./index.js";
import { hasApplication, startApplication } from "./server/runtime.js";
import { joinBasePath, readBasePath } from "./base-path.js";
export { startApplication } from "./server/runtime.js";

export function startProductionRuntime() {
  return startHubProductionRuntime();
}

export function handleDaemonUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
  return handleProductionDaemonUpgrade(request, socket, head);
}

export { stopProductionRuntime };

const startFetch = createStartHandler(defaultStreamHandler);
const basePath = readBasePath();
// The client bundle bakes the base path in at build time; the SSR router reads
// it from the environment at run time. Default it here so both sides agree
// without extra configuration.
if (basePath !== "/") process.env["TSS_ROUTER_BASEPATH"] ??= basePath;

const fetch = async (request: Request) => {
  if (!hasApplication()) await startProductionRuntime();
  if (basePath === "/") return startFetch(request);
  const url = new URL(request.url);
  if (url.pathname === "/" || url.pathname === "") {
    // The mounted root arrives stripped to "/"; the router expects the
    // base-path-prefixed form, and a bare "/paseo" would bounce on the
    // trailing-slash redirect forever through a stripping proxy.
    url.pathname = `${basePath}/`;
    return startFetch(new Request(url, request));
  }
  if (url.pathname.startsWith("/assets/")) {
    // The static output is served from the root, both because the proxy
    // already stripped the prefix and for direct root-anchored access.
    return startFetch(request);
  }
  if (url.pathname.startsWith(`${basePath}/assets/`)) {
    // Vite emits asset URLs under the base path, while the server build keeps
    // serving the static output at the root.
    url.pathname = url.pathname.slice(basePath.length);
    return startFetch(new Request(url, request));
  }
  if (!url.pathname.startsWith(`${basePath}/`) && url.pathname !== basePath) {
    // Canonical API and SSR routes live under the base path. A bare "/api/..."
    // (direct local access, or a proxy that forwards paths verbatim) is
    // prefixed so all entry shapes agree.
    url.pathname = joinBasePath(basePath, url.pathname);
    return startFetch(new Request(url, request));
  }
  return startFetch(request);
};

export default { fetch };
