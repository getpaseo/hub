import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, it } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { isAPIError } from "better-auth/api";
import { z } from "zod";
import type { AccountMailer } from "./account-emails.js";
import {
  createDatabase,
  createPostgresQueryRuntime,
  testDatabaseLocks,
  testDatabaseRuntime,
} from "../db/test-utils/runtime.js";
import { composeEntitlements } from "./entitlements.js";
import { createAuthServer, type AuthServer } from "./server.js";

const ORIGIN = "http://localhost:3000";
const ACCEPTED_TOKEN = "accepted-token";

interface Verification {
  secret: string;
  response: string;
}

/** Stands in for Cloudflare's siteverify: accepts one token, rejects every other, records calls. */
async function startSiteVerify(): Promise<{
  url: string;
  calls: Verification[];
  close: () => Promise<void>;
}> {
  const calls: Verification[] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const call = z
        .object({ secret: z.string(), response: z.string() })
        .parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      calls.push(call);
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ success: call.response === ACCEPTED_TOKEN }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("stub has no port");
  const { port } = address;
  return {
    url: `http://127.0.0.1:${port}/siteverify`,
    calls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("Turnstile on email sign-up", () => {
  let postgres: StartedPostgreSqlContainer;
  let siteVerify: Awaited<ReturnType<typeof startSiteVerify>>;

  beforeAll(async () => {
    postgres = await new PostgreSqlContainer("postgres:17-alpine").start();
    siteVerify = await startSiteVerify();
  }, 120_000);

  afterAll(async () => {
    await siteVerify.close();
    await postgres.stop();
  }, 120_000);

  it("rejects a raw sign-up that carries no token", async () => {
    const { auth, url } = await startAuth(true);
    const response = await rawSignUp(auth, "missing@example.test");
    assert.equal(response.status, 400);
    assert.equal(await userCount(url), 0);
    await auth.close();
  }, 120_000);

  it("rejects a raw sign-up whose token Cloudflare refuses", async () => {
    const { auth, url } = await startAuth(true);
    const response = await rawSignUp(auth, "refused@example.test", "refused-token");
    assert.equal(response.status, 403);
    assert.equal(await userCount(url), 0);
    await auth.close();
  }, 120_000);

  it("admits a raw sign-up whose token Cloudflare accepts, and sends it the secret and token", async () => {
    const { auth, url } = await startAuth(true);
    siteVerify.calls.length = 0;
    const response = await rawSignUp(auth, "accepted@example.test", ACCEPTED_TOKEN);
    assert.equal(response.status, 200);
    assert.equal(await userCount(url), 1);
    assert.deepEqual(siteVerify.calls, [{ secret: "turnstile-secret", response: ACCEPTED_TOKEN }]);
    await auth.close();
  }, 120_000);

  it("holds the browser sign-up to the same check", async () => {
    const { auth, url } = await startAuth(true);
    const person = {
      name: "Browser",
      email: "browser@example.test",
      password: "long-password-123",
    };
    await assert.rejects(auth.signUpEmail!(person, browserHeaders()), isCaptchaRejection);
    await assert.rejects(
      auth.signUpEmail!(person, browserHeaders("refused-token")),
      isCaptchaRejection,
    );
    assert.equal(await userCount(url), 0);
    assert.equal(await auth.signUpEmail!(person, browserHeaders(ACCEPTED_TOKEN)), "complete");
    assert.equal(await userCount(url), 1);
    await auth.close();
  }, 120_000);

  it("leaves sign-in without a token", async () => {
    const { auth } = await startAuth(true);
    assert.equal((await rawSignUp(auth, "member@example.test", ACCEPTED_TOKEN)).status, 200);
    const signIn = await auth.handle(
      new Request(`${ORIGIN}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ email: "member@example.test", password: "long-password-123" }),
      }),
    );
    assert.equal(signIn.status, 200);
    await auth.signInEmail!(
      { email: "member@example.test", password: "long-password-123" },
      browserHeaders(),
    );
    await auth.close();
  }, 120_000);

  it("leaves password reset without a token", async () => {
    const mailer = new RecordingAccountMailer();
    const { auth } = await startAuth(true, mailer);
    assert.equal((await rawSignUp(auth, "forgetful@example.test", ACCEPTED_TOKEN)).status, 200);
    await auth.requestPasswordReset!("forgetful@example.test", browserHeaders());
    assert.equal(mailer.passwordResets, 1);
    await auth.close();
  }, 120_000);

  it("tells the sign-in card which site key to show, and nothing secret", async () => {
    const { auth } = await startAuth(true);
    assert.equal((await rawSignUp(auth, "state@example.test", ACCEPTED_TOKEN)).status, 200);
    const state = await accountState(auth);
    assert.equal(state["turnstileSiteKey"], "turnstile-site-key");
    assert.equal(JSON.stringify(state).includes("turnstile-secret"), false);
    await auth.close();
  }, 120_000);

  it("changes nothing when Turnstile is not configured", async () => {
    const { auth } = await startAuth(false);
    siteVerify.calls.length = 0;
    assert.equal((await rawSignUp(auth, "plain@example.test")).status, 200);
    await auth.signUpEmail!(
      { name: "Plain", email: "plain-browser@example.test", password: "long-password-123" },
      browserHeaders(),
    );
    assert.equal("turnstileSiteKey" in (await accountState(auth)), false);
    assert.deepEqual(siteVerify.calls, []);
    await auth.close();
  }, 120_000);

  async function startAuth(turnstile: boolean, accountMailer?: AccountMailer) {
    const url = await isolatedDatabaseUrl(postgres.getConnectionUri());
    const database = await createDatabase(url);
    const entitlements = composeEntitlements(database, testDatabaseRuntime(database));
    const auth = createAuthServer({
      database: testDatabaseRuntime(database),
      locks: testDatabaseLocks(database),
      entitlements: entitlements.service,
      secret: "turnstile-secret-at-least-32-characters-long",
      baseURL: ORIGIN,
      policy: { registrationMode: "open", organizationCreation: "disabled", bootstrap: undefined },
      ...(accountMailer === undefined ? {} : { accountMailer }),
      ...(turnstile
        ? {
            turnstile: {
              siteKey: "turnstile-site-key",
              secretKey: "turnstile-secret",
              siteVerifyUrl: siteVerify.url,
            },
          }
        : {}),
    });
    return {
      auth: {
        ...auth,
        close: async () => {
          await auth.close();
          await entitlements.close();
          await database.close();
        },
      },
      url,
    };
  }
});

class RecordingAccountMailer implements AccountMailer {
  passwordResets = 0;

  sendVerificationEmail(): Promise<void> {
    return Promise.resolve();
  }

  sendPasswordReset(): Promise<void> {
    this.passwordResets += 1;
    return Promise.resolve();
  }
}

function isCaptchaRejection(error: unknown): boolean {
  return isAPIError(error) && error.body?.code === "CAPTCHA_REJECTED";
}

function rawSignUp(auth: AuthServer, email: string, token?: string): Promise<Response> {
  return auth.handle(
    new Request(`${ORIGIN}/api/auth/sign-up/email`, {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
        ...(token === undefined ? {} : { "x-captcha-response": token }),
      },
      body: JSON.stringify({ name: "Raw", email, password: "long-password-123" }),
    }),
  );
}

function browserHeaders(token?: string): Headers {
  const headers = new Headers({ origin: ORIGIN });
  if (token !== undefined) headers.set("x-captcha-response", token);
  return headers;
}

async function accountState(auth: AuthServer): Promise<Record<string, unknown>> {
  const response = await auth.browserAccount!(new Request(`${ORIGIN}/api/auth/paseo/state`));
  return z.record(z.string(), z.unknown()).parse(await response.json());
}

async function userCount(url: string): Promise<number> {
  const client = await createPostgresQueryRuntime(url);
  const result = await client.query<{ count: number }>(
    `select count(*)::integer as count from "user"`,
  );
  await client.close();
  return result.rows[0]!.count;
}

async function isolatedDatabaseUrl(baseUrl: string): Promise<string> {
  const base = new URL(baseUrl);
  base.pathname = "/postgres";
  const admin = await createPostgresQueryRuntime(base.toString());
  const databaseName = `turnstile_${randomUUID().slice(0, 8)}`;
  await admin.query(`create database "${databaseName}"`);
  await admin.close();
  base.pathname = `/${databaseName}`;
  return base.toString();
}
