import type { OrganizationTriggerRoute, ProjectTriggerRoute } from "./types.js";

function dedupeByKey<T>(items: readonly T[], keyOf: (item: T) => string): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const item of items) {
    const key = keyOf(item);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
}

/**
 * Deduplicates trigger route tuples before insertion. Postgres unique indexes treat NULL
 * `resource_id` values as distinct, so deduplicating here prevents duplicate connection-wide
 * routes as well as repository-scoped routes across both Postgres and Memory adapters.
 */
export function dedupeOrganizationTriggerRoutes(
  routes: readonly OrganizationTriggerRoute[],
): OrganizationTriggerRoute[] {
  return dedupeByKey(
    routes,
    (route) =>
      `${route.provider}:${route.connectionId}:${route.resourceId ?? ""}:${route.configuredEventName}`,
  );
}

export function dedupeProjectTriggerRoutes(
  routes: readonly ProjectTriggerRoute[],
): ProjectTriggerRoute[] {
  return dedupeByKey(
    routes,
    (route) =>
      `${route.provider}:${route.connectionId}:${route.resourceId ?? ""}:${route.triggerName}`,
  );
}
