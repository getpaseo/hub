import { isStaleDeployResponse } from "./signal.js";

const listeners = new Set<() => void>();
let stale = false;

/** Once a tab learns the server runs a newer build it stays stale until it reloads. */
function markTabStale(): void {
  if (stale) return;
  stale = true;
  for (const listener of listeners) listener();
}

export function isTabStale(): boolean {
  return stale;
}

export function subscribeToStaleDeploy(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Wraps the fetch a server function call uses, and hands every answer on unchanged. */
export function watchForStaleDeploy(request: typeof fetch): typeof fetch {
  return async (input, init) => {
    const response = await request(input, init);
    if (isStaleDeployResponse(response)) markTabStale();
    return response;
  };
}
