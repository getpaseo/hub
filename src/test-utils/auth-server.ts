import { randomUUID } from "node:crypto";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import {
  createDatabase,
  createPostgresQueryRuntime,
  testDatabaseLocks,
  testDatabaseRuntime,
} from "../db/test-utils/runtime.js";
import { composeEntitlements } from "../auth/entitlements.js";
import { createAuthServer, type AuthServer, type AuthServerOptions } from "../auth/server.js";

type StartOptions = Omit<
  AuthServerOptions,
  "database" | "locks" | "entitlements" | "policy" | "secret" | "baseURL"
> & {
  registrationMode?: "open" | "invite_only" | "disabled";
};

/**
 * Auth servers on their own databases inside one Postgres container. Whatever a test starts is
 * closed by `closeAll()`, so a failed assertion cannot leave a server running into the next test.
 */
export function authServerFixture(postgres: () => StartedPostgreSqlContainer) {
  const closers: Array<() => Promise<void>> = [];
  return {
    async start({ registrationMode = "open", ...options }: StartOptions = {}) {
      const url = await isolatedDatabaseUrl(postgres().getConnectionUri());
      const database = await createDatabase(url);
      const entitlements = composeEntitlements(database, testDatabaseRuntime(database));
      const auth: AuthServer = createAuthServer({
        database: testDatabaseRuntime(database),
        locks: testDatabaseLocks(database),
        entitlements: entitlements.service,
        secret: "auth-fixture-secret-at-least-32-characters",
        baseURL: "http://localhost:3000",
        policy: { registrationMode, organizationCreation: "disabled", bootstrap: undefined },
        ...options,
      });
      let closed = false;
      const close = async () => {
        if (closed) return;
        closed = true;
        await auth.close();
        await entitlements.close();
        await database.close();
      };
      closers.push(close);
      return { auth: { ...auth, close }, url };
    },
    async closeAll() {
      await Promise.all(closers.splice(0).map((close) => close()));
    },
  };
}

export async function userCount(url: string): Promise<number> {
  const client = await createPostgresQueryRuntime(url);
  const result = await client.query<{ count: number }>(
    `select count(*)::integer as count from "user"`,
  );
  await client.close();
  return result.rows[0]!.count;
}

/** A database name nobody else has used; Hub's Postgres runtime creates it when it is missing. */
function isolatedDatabaseUrl(baseUrl: string): Promise<string> {
  const url = new URL(baseUrl);
  url.pathname = `/auth_${randomUUID().slice(0, 8)}`;
  return Promise.resolve(url.toString());
}
