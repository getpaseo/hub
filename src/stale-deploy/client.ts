import { createMiddleware } from "@tanstack/react-start";

import { watchForStaleDeploy } from "./tab-state.js";

/**
 * Every server function call from the browser goes through this fetch, so the first answer that
 * says the tab is behind the server raises the reload banner. During SSR a call never fetches,
 * so the wrapped fetch is never used there.
 */
export const staleDeployClientMiddleware = createMiddleware({ type: "function" }).client(
  ({ next, fetch: upstream }) =>
    next({ fetch: watchForStaleDeploy(upstream ?? ((input, init) => fetch(input, init))) }),
);
