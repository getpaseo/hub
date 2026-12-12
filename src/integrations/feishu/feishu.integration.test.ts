import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import { createApplicationRuntime } from "../../application-runtime.js";
import { composeEntitlements } from "../../auth/entitlements.js";
import type { AccountAccessValue } from "../../auth/organization-access.js";
import { createAuthServer } from "../../auth/server.js";
import { createDatabase } from "../../db/pg.js";
import { embeddedDatabaseRuntime } from "../../db/runtime/index.js";
import type { DurableProviderEvent } from "../../db/types.js";
import {
  createProviderApplicationInventory,
  createProviderApplications,
  createProviderApplicationStore,
  createProviderApplicationVerifier,
  DynamicProviderRuntime,
} from "../../provider-applications/index.js";
import type { IntegrationInboundEvent } from "../contracts.js";
import { createIntegrationRegistry } from "../registry.js";
import { feishuIntegration } from "./index.js";
import type { FeishuAppConfig } from "./internal/contracts.js";
import { feishuSignature, NormalizedFeishuMentionSchema } from "./internal/events.js";

const ORIGIN = "https://hub.test";
const CONFIG: FeishuAppConfig = {
  provider: "feishu",
  domain: "feishu",
  appId: "cli_e2e0001",
  appSecret: "e2e-app-secret",
  verificationToken: "e2e-verification-token",
  encryptKey: "e2e-encrypt-key",
};
const BOT_OPEN_ID = "ou_e2e_bot";

/** Feishu Open Platform stand-in: tenant token and bot info are all Hub needs here. */
function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.href : input.url;
}

const feishuApi: typeof fetch = async (input) => {
  const url = requestUrl(input);
  if (url === "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal") {
    return Response.json({ code: 0, tenant_access_token: "t-e2e", expire: 7200 });
  }
  if (url === "https://open.feishu.cn/open-apis/bot/v3/info") {
    return Response.json({ code: 0, bot: { app_name: "Hub E2E", open_id: BOT_OPEN_ID } });
  }
  return Response.json({ code: 404 }, { status: 404 });
};

function encryptedBody(payload: unknown): string {
  const key = createHash("sha256").update(CONFIG.encryptKey).digest();
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-cbc", key, iv);
  const encrypted = Buffer.concat([iv, cipher.update(JSON.stringify(payload)), cipher.final()]);
  return JSON.stringify({ encrypt: encrypted.toString("base64") });
}

function delivery(payload: unknown): Request {
  const body = encryptedBody(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = "e2e-nonce";
  return new Request(`${ORIGIN}/api/integrations/feishu/events`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-lark-request-timestamp": timestamp,
      "x-lark-request-nonce": nonce,
      "x-lark-signature": feishuSignature({
        timestamp,
        nonce,
        encryptKey: CONFIG.encryptKey,
        body,
      }),
    },
    body,
  });
}

function mentionEvent(eventId: string) {
  return {
    schema: "2.0",
    header: {
      event_id: eventId,
      event_type: "im.message.receive_v1",
      token: CONFIG.verificationToken,
      app_id: CONFIG.appId,
      tenant_key: "tenant",
    },
    event: {
      sender: { sender_id: { open_id: "ou_alice" }, sender_type: "user" },
      message: {
        message_id: `om_${eventId}`,
        chat_id: "oc_team",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "@_user_1 summarize today's incidents" }),
        mentions: [{ key: "@_user_1", id: { open_id: BOT_OPEN_ID }, name: "Hub E2E" }],
      },
    },
  };
}

describe("Feishu integration on embedded Postgres", () => {
  it("saves the app, binds its tenant, answers the challenge, and routes a mention", async () => {
    const root = await mkdtemp(join(tmpdir(), "hub-feishu-"));
    const { runtime, locks } = await embeddedDatabaseRuntime(join(root, "database"));
    await runtime.migrate();
    const database = createDatabase(runtime, locks);
    const entitlements = composeEntitlements(database, runtime);
    const auth = createAuthServer({
      database: runtime,
      locks,
      entitlements: entitlements.service,
      secret: "feishu-integration-secret".padEnd(32, "-"),
      baseURL: ORIGIN,
      policy: {
        registrationMode: "invite_only",
        organizationCreation: "disabled",
        bootstrap: {
          ownerEmail: "owner@feishu.test",
          ownerPassword: "owner-password-1234",
          organizationName: "Feishu Org",
        },
      },
    });
    const registry = createIntegrationRegistry([feishuIntegration]);
    const inbound: IntegrationInboundEvent[] = [];
    const dispatched: DurableProviderEvent[] = [];
    const processors = feishuIntegration.triggers!.createRuntime(CONFIG, {
      database,
      auth,
      callbackOrigin: ORIGIN,
      identity: { provider: "feishu", id: CONFIG.appId, name: "Hub E2E" },
      configurationVersion: 1,
      fetch: feishuApi,
      now: () => new Date(),
      ingest: { enqueue: async () => ({ status: "accepted" }) },
    }).ingest!;
    const dynamicRuntime = new DynamicProviderRuntime({
      database,
      auth,
      applicationBaseUrl: ORIGIN,
      registry,
      fetch: feishuApi,
      inboundSink: {
        enqueue: async (event) => {
          inbound.push(event);
          await processors[event.kind]!(event, async (trigger) => {
            dispatched.push(trigger);
            return { providerEventReceiptId: trigger.providerEventReceiptId, accepted: [] };
          });
          return { status: "accepted" };
        },
      },
    });
    const application = await createApplicationRuntime({
      database,
      auth,
      entitlements: entitlements.service,
      billing: null,
      registrations: dynamicRuntime.registrations(),
      publicBaseUrl: ORIGIN,
      async close() {
        await auth.close();
        await entitlements.close();
        await database.close();
      },
    });

    try {
      await auth.initialize?.();
      const owner = (
        await runtime.query<{ organization_id: string; user_id: string }>(
          `select member.organization_id, member.user_id from member where member.role = 'owner'`,
        )
      ).rows[0]!;
      const signIn = async (password: string) => {
        const response = await auth.handle(
          new Request(`${ORIGIN}/api/auth/sign-in/email`, {
            method: "POST",
            headers: { "content-type": "application/json", origin: ORIGIN },
            body: JSON.stringify({ email: "owner@feishu.test", password }),
          }),
        );
        assert.equal(response.status, 200);
        return response.headers
          .getSetCookie()
          .map((value) => value.split(";")[0]!)
          .join("; ");
      };
      // The bootstrap owner must replace the initial password before the session is usable.
      await auth.changePassword!(
        { currentPassword: "owner-password-1234", newPassword: "owner-password-5678" },
        new Headers({ cookie: await signIn("owner-password-1234"), origin: ORIGIN }),
      );
      const cookie = await signIn("owner-password-5678");
      const account = await auth.resolveAccount(
        new Request(`${ORIGIN}/apps`, { headers: { cookie, origin: ORIGIN } }),
      );
      const operator: AccountAccessValue = {
        session: { id: account.session.id, activeOrganizationId: owner.organization_id },
        account: { id: owner.user_id, name: "Owner", email: "owner@feishu.test" },
        isInstanceOperator: true,
      };
      const providerApplications = createProviderApplications({
        auth: { resolveAccount: async () => operator, rejectCookieMutation: () => undefined },
        store: createProviderApplicationStore(runtime, locks, database, registry),
        environment: {},
        runtime: dynamicRuntime,
        verifier: createProviderApplicationVerifier({ registry, fetch: feishuApi }),
        inventory: createProviderApplicationInventory(runtime),
        callbackOrigin: () => ORIGIN,
        registry,
        database,
        beginCandidateConnection: async (request, _organizationId, _returnRoute, begin) =>
          begin(request),
      });

      // Saving verifies the app against Feishu and binds the tenant connection in one step.
      const saved = await providerApplications.verifyAndSave(
        new Request(`${ORIGIN}/apps`, { method: "POST", headers: { origin: ORIGIN } }),
        "feishu",
        { ...CONFIG },
      );
      assert.equal(saved.status, "verified");
      const connections = await database.integrations.listForOrganization(
        owner.organization_id,
        "feishu",
      );
      assert.equal(connections.length, 1);
      const connection = connections[0]!;
      assert.equal(connection.externalId, CONFIG.appId);
      assert.equal(connection.displayName, "Hub E2E");
      assert.equal(JSON.stringify(connection).includes(CONFIG.appSecret), false);

      // The Request URL challenge succeeds through Hub's dynamic integration route.
      const challenge = await application.providerRequest(
        "feishu.events",
        new Request(`${ORIGIN}/api/integrations/feishu/events`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: encryptedBody({
            type: "url_verification",
            challenge: "challenge-1",
            token: CONFIG.verificationToken,
          }),
        }),
      );
      assert.equal(challenge.status, 200);
      assert.deepEqual(await challenge.json(), { challenge: "challenge-1" });

      // Without a trigger route the mention is recorded and dropped, so Activity can show it.
      const unrouted = await application.providerRequest(
        "feishu.events",
        delivery(mentionEvent("ev_unrouted")),
      );
      assert.deepEqual(await unrouted.json(), { status: "dropped", reason: "no_project_route" });
      assert.equal(inbound.length, 0);

      await database.saveOrganizationTrigger({
        organizationId: owner.organization_id,
        name: "feishu-route",
        enabled: true,
        format: "single_run",
        yaml: "name: feishu-route\n",
        normalizedConfiguration: {
          environments: [{ name: "target", kind: "daemon", daemon: "build-mac", cwd: "/repo" }],
          triggers: [],
        },
        contentHash: "feishu-hash-1",
        sourceKind: "manual",
        sourceEvidence: { kind: "test" },
        createdByUserId: owner.user_id,
        routes: [
          {
            provider: "feishu",
            connectionId: connection.id,
            resourceId: null,
            configuredEventName: "feishu.mention",
          },
        ],
      });

      const routed = await application.providerRequest(
        "feishu.events",
        delivery(mentionEvent("ev_1")),
      );
      assert.equal(routed.status, 200);
      assert.deepEqual(await routed.json(), { status: "accepted" });
      assert.equal(inbound.length, 1);
      assert.deepEqual(inbound[0]?.actor, { id: "ou_alice", isBot: false, isSelfApp: false });
      assert.equal(dispatched.length, 1);
      assert.equal(dispatched[0]?.source, "feishu.mention");
      assert.equal(dispatched[0]?.connectionId, connection.id);
      assert.equal(
        NormalizedFeishuMentionSchema.parse(dispatched[0]?.payload).text,
        "summarize today's incidents",
      );

      // Feishu redelivers unacknowledged events. The stored receipt replays the same receipt ID
      // instead of creating a second one, so the run store deduplicates the retry.
      const retried = await application.providerRequest(
        "feishu.events",
        delivery(mentionEvent("ev_1")),
      );
      assert.equal(retried.status, 200);
      assert.equal(dispatched.length, 2);
      assert.equal(dispatched[1]?.providerEventReceiptId, dispatched[0]?.providerEventReceiptId);

      // The settings page reads signed receipts for this app version to show "last event".
      const receipts = await runtime.query<{
        provider: string;
        dropped_reason: string | null;
        signed: boolean;
        provider_application_id: string | null;
        provider_configuration_version: number | null;
      }>(
        `select provider, dropped_reason, signature_hash is not null as signed,
                provider_application_id, provider_configuration_version
         from provider_event_receipts order by received_at`,
      );
      assert.deepEqual(
        receipts.rows.map((row) => [
          row.provider,
          row.dropped_reason,
          row.signed,
          row.provider_application_id,
          row.provider_configuration_version,
        ]),
        [
          ["feishu", "no_project_route", true, CONFIG.appId, 1],
          ["feishu", null, true, CONFIG.appId, 1],
        ],
      );
    } finally {
      await application.stop();
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);
});
