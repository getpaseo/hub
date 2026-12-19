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
      closers.push(async () => {
        await auth.close();
        await entitlements.close();
        await database.close();
      });
      return { auth: requireBrowserEntryPoints(auth), url };
    },
    async closeAll() {
      await Promise.all(closers.splice(0).map((close) => close()));
    },
  };
}

/** What the browser's server functions call; a Hub that serves a browser always has them. */
export type BrowserAuthServer = AuthServer &
  Required<
    Pick<
      AuthServer,
      "browserAccount" | "signInEmail" | "signUpEmail" | "requestPasswordReset" | "resetPassword"
    >
  >;

function hasBrowserEntryPoints(auth: AuthServer): auth is BrowserAuthServer {
  return (
    auth.browserAccount !== undefined &&
    auth.signInEmail !== undefined &&
    auth.signUpEmail !== undefined &&
    auth.requestPasswordReset !== undefined &&
    auth.resetPassword !== undefined
  );
}

function requireBrowserEntryPoints(auth: AuthServer): BrowserAuthServer {
  if (!hasBrowserEntryPoints(auth)) {
    throw new Error("the auth server under test has no browser entry points");
  }
  return auth;
}

/** The raw HTTP sign-up. A token travels as Better Auth's captcha header, an invitation in the query. */
export function rawSignUp(
  auth: AuthServer,
  {
    email,
    invitation,
    captchaToken,
  }: { email: string; invitation?: string; captchaToken?: string },
): Promise<Response> {
  const url = new URL("http://localhost:3000/api/auth/sign-up/email");
  if (invitation !== undefined) url.searchParams.set("invitation", invitation);
  return auth.handle(
    new Request(url, {
      method: "POST",
      headers: {
        origin: "http://localhost:3000",
        "content-type": "application/json",
        ...(captchaToken === undefined ? {} : { "x-captcha-response": captchaToken }),
      },
      body: JSON.stringify({ name: "Policy User", email, password: "long-password-123" }),
    }),
  );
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
