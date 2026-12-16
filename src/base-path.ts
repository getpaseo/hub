/**
 * The base path Hub is served under (e.g. "/paseo" behind a path-prefixing
 * reverse proxy or a funnel mount). Set PASEO_HUB_BASE_PATH at build time so
 * the client bundle, server routes, and asset URLs share the prefix, and at
 * run time so request rewriting and generated URLs agree on it.
 */
const DEFAULT_BASE_PATH = "/";

export function readBasePath(env: NodeJS.ProcessEnv = process.env): string {
  return normalizeBasePath(env["PASEO_HUB_BASE_PATH"]);
}

export function normalizeBasePath(value: string | undefined): string {
  if (value === undefined) return DEFAULT_BASE_PATH;
  const trimmed = value.trim();
  if (trimmed.length === 0) return DEFAULT_BASE_PATH;
  const singleLeadingSlash = `/${trimmed.replace(/^\/+/, "")}`;
  const withoutTrailingSlashes = singleLeadingSlash.replace(/\/+$/, "");
  return withoutTrailingSlashes.length === 0 ? DEFAULT_BASE_PATH : withoutTrailingSlashes;
}

/** Prepends the base path to a root-absolute path ("/cli-login" -> "/paseo/cli-login"). */
export function joinBasePath(basePath: string, path: string): string {
  if (basePath === DEFAULT_BASE_PATH) return path;
  if (path === DEFAULT_BASE_PATH) return basePath;
  return `${basePath}${path}`;
}

/**
 * Splits a request pathname into segments with any configured base-path
 * prefix removed first, so index-based extraction in route handlers
 * ("/webhooks/$endpointId" -> segment 2) works identically whether the
 * request arrived bare or behind a path-prefixing proxy.
 */
export function splitRequestPath(pathname: string): string[] {
  const basePath = readBasePath();
  if (basePath === DEFAULT_BASE_PATH) return pathname.split("/");
  if (pathname === basePath) return pathname.slice(basePath.length).split("/");
  if (pathname.startsWith(`${basePath}/`)) return pathname.slice(basePath.length).split("/");
  return pathname.split("/");
}
