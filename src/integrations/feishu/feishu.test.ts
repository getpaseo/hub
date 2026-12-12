import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { describe, it } from "vitest";
import { z } from "zod";
import { compileHubConfig } from "../../config/index.js";
import type {
  AcceptIntegrationEventInput,
  Database,
  ProviderEventAcceptance,
} from "../../db/types.js";
import type { ExternalTrigger } from "../../triggers/index.js";
import {
  ProviderVerificationError,
  type IntegrationInboundEvent,
  type IntegrationRuntimeContext,
} from "../contracts.js";
import { defaultIntegrationRegistry } from "../registry.js";
import { createFeishuClient } from "./internal/client.js";
import { feishuConnectionCapability } from "./internal/connection.js";
import type { FeishuAppConfig } from "./internal/contracts.js";
import {
  decryptFeishuPayload,
  feishuSignature,
  normalizeFeishuMention,
  type NormalizedFeishuMention,
} from "./internal/events.js";
import { matchFeishuTriggers, readFeishuInvocationMessage } from "./internal/match.js";
import {
  createFeishuTriggerProvider,
  createFeishuTriggersRuntime,
  fitReply,
} from "./internal/triggers.js";

function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.href : input.url;
}

const CONFIG: FeishuAppConfig = {
  provider: "feishu",
  domain: "feishu",
  appId: "cli_a1b2c3d4e5",
  appSecret: "app-secret",
  verificationToken: "verification-token",
  encryptKey: "encrypt-key",
};
const BOT_OPEN_ID = "ou_bot";
const NOW = new Date("2026-12-12T00:00:00.000Z");
const NOW_SECONDS = String(NOW.getTime() / 1000);
const SENDER_OPEN_ID = "ou_alice";
const CHAT_ID = "oc_team";

function encrypt(plaintext: string, encryptKey = CONFIG.encryptKey): string {
  const key = createHash("sha256").update(encryptKey).digest();
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-cbc", key, iv);
  return Buffer.concat([iv, cipher.update(plaintext, "utf8"), cipher.final()]).toString("base64");
}

function messageEvent(
  overrides: {
    eventId?: string;
    appId?: string;
    token?: string;
    eventType?: string;
    senderType?: string;
    messageType?: string;
    content?: string;
    mentions?: unknown[];
    rootId?: string;
  } = {},
) {
  return {
    schema: "2.0",
    header: {
      event_id: overrides.eventId ?? "ev_1",
      event_type: overrides.eventType ?? "im.message.receive_v1",
      create_time: "1765500000000",
      token: overrides.token ?? CONFIG.verificationToken,
      app_id: overrides.appId ?? CONFIG.appId,
      tenant_key: "tenant",
    },
    event: {
      sender: {
        sender_id: { open_id: SENDER_OPEN_ID, user_id: "alice", union_id: "on_alice" },
        sender_type: overrides.senderType ?? "user",
        tenant_key: "tenant",
      },
      message: {
        message_id: "om_1",
        ...(overrides.rootId === undefined ? {} : { root_id: overrides.rootId }),
        chat_id: CHAT_ID,
        chat_type: "group",
        message_type: overrides.messageType ?? "text",
        content: overrides.content ?? JSON.stringify({ text: "@_user_1 fix the build @_user_2" }),
        create_time: "1765500000000",
        mentions: overrides.mentions ?? [
          { key: "@_user_1", id: { open_id: BOT_OPEN_ID }, name: "Hub", tenant_key: "tenant" },
          { key: "@_user_2", id: { open_id: "ou_bob" }, name: "Bob", tenant_key: "tenant" },
        ],
      },
    },
  };
}

function signedRequest(
  payload: unknown,
  options: { sign?: boolean; signature?: string; plaintext?: boolean; timestamp?: string } = {},
): Request {
  const body = options.plaintext
    ? JSON.stringify(payload)
    : JSON.stringify({ encrypt: encrypt(JSON.stringify(payload)) });
  const timestamp = options.timestamp ?? NOW_SECONDS;
  const nonce = "nonce-1";
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (options.sign !== false) {
    headers["X-Lark-Request-Timestamp"] = timestamp;
    headers["X-Lark-Request-Nonce"] = nonce;
    headers["X-Lark-Signature"] =
      options.signature ??
      feishuSignature({ timestamp, nonce, encryptKey: CONFIG.encryptKey, body });
  }
  return new Request("https://hub.example/api/integrations/feishu/events", {
    method: "POST",
    headers,
    body,
  });
}

function stubClient(replies: { messageId: string; markdown: string }[] = []) {
  return {
    botInfo: async () => ({ appName: "Hub", openId: BOT_OPEN_ID }),
    replyMarkdown: async (input: { messageId: string; markdown: string }) => {
      replies.push({ messageId: input.messageId, markdown: input.markdown });
      return { messageId: "om_reply" };
    },
  };
}

function runtimeHarness(
  acceptance?: ProviderEventAcceptance,
  enqueueResult: { status: "accepted" } | { status: "rejected"; reason: string } = {
    status: "accepted",
  },
) {
  const accepted: AcceptIntegrationEventInput[] = [];
  const enqueued: IntegrationInboundEvent[] = [];
  const database = {
    integrations: {
      acceptEvent: async (input: AcceptIntegrationEventInput) => {
        accepted.push(input);
        return (
          acceptance ?? {
            status: "accepted",
            receiptId: "receipt-1",
            events: [
              {
                providerEventReceiptId: "receipt-1",
                organizationId: "org-1",
                projectId: "project-1",
                configurationRevisionId: "revision-1",
                deliveryId: input.deliveryId,
                source: input.source,
                payload: input.payload,
                receivedAt: input.receivedAt,
                connectionId: "connection-1",
                resourceId: null,
              },
            ],
          }
        );
      },
    },
  };
  const context = {
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
    database: database as unknown as Database,
    now: () => NOW,
    ingest: {
      enqueue: async (event: IntegrationInboundEvent) => {
        enqueued.push(event);
        return enqueueResult;
      },
    },
  };
  const runtime = createFeishuTriggersRuntime(
    CONFIG,
    // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
    context as unknown as IntegrationRuntimeContext,
    stubClient(),
  );
  const handler = runtime.requests?.find((request) => request.name === "feishu.events");
  assert.ok(handler);
  return { runtime, handle: (request: Request) => handler.handle(request), accepted, enqueued };
}

function configFor(filters: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return compileHubConfig({
    environments: [{ name: "runner", kind: "daemon", daemon: "runner", cwd: "/repo" }],
    triggers: [
      {
        name: "feishu-mention",
        on: "feishu.mention",
        max_runtime: "2h",
        filters,
        ...extra,
        steps: [
          {
            id: "reply",
            environment: "runner",
            max_runtime: "1h",
            idle_timeout: "5m",
            agent: { provider: "opencode", mode: "default" },
            prompt: [{ text: "Respond" }],
          },
        ],
      },
    ],
  });
}

function mention(overrides: Partial<NormalizedFeishuMention> = {}): NormalizedFeishuMention {
  const normalized = normalizeFeishuMention("ev_1", messageEvent().event, BOT_OPEN_ID);
  assert.ok(normalized);
  return { ...normalized, ...overrides };
}

describe("Feishu event delivery", () => {
  it("matches Feishu's published decryption and signature examples", () => {
    // From the Feishu event subscription guide: "test key" decrypts this to "hello world".
    assert.equal(
      decryptFeishuPayload("P37w+VZImNgPEO1RBhJ6RtKl7n6zymIbEG1pReEzghk=", "test key"),
      "hello world",
    );
    // sha256("1765497600" + "nonce-1" + "encrypt-key" + body), computed independently.
    assert.equal(
      feishuSignature({
        timestamp: "1765497600",
        nonce: "nonce-1",
        encryptKey: "encrypt-key",
        body: '{"encrypt":"abc"}',
      }),
      "cded3bc0949fe03a21a45638ad49a576ebf7fe1a46e9158e22129525e5489251",
    );
  });

  it("decrypts the AES-256-CBC envelope Feishu sends", () => {
    assert.equal(
      decryptFeishuPayload(encrypt('{"hello":"world"}'), "encrypt-key"),
      '{"hello":"world"}',
    );
    assert.throws(() => decryptFeishuPayload(encrypt("{}"), "another-key"));
  });

  it("answers the encrypted URL verification challenge only with the right token", async () => {
    const { handle } = runtimeHarness();
    const challenge = {
      type: "url_verification",
      challenge: "c-123",
      token: CONFIG.verificationToken,
    };
    const ok = await handle(signedRequest(challenge, { sign: false }));
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { challenge: "c-123" });

    const wrongToken = await handle(
      signedRequest({ ...challenge, token: "other" }, { sign: false }),
    );
    assert.equal(wrongToken.status, 401);
  });

  it("rejects plaintext bodies, missing or forged signatures, and other apps", async () => {
    const { handle, accepted } = runtimeHarness();
    assert.equal((await handle(signedRequest(messageEvent(), { plaintext: true }))).status, 401);
    assert.equal((await handle(signedRequest(messageEvent(), { sign: false }))).status, 401);
    assert.equal(
      (await handle(signedRequest(messageEvent(), { signature: "0".repeat(64) }))).status,
      401,
    );
    assert.equal((await handle(signedRequest(messageEvent({ appId: "cli_other" })))).status, 401);
    const dayAndAMinuteAgo = String(NOW.getTime() / 1000 - 24 * 60 * 60 - 60);
    assert.equal(
      (await handle(signedRequest(messageEvent(), { timestamp: dayAndAMinuteAgo }))).status,
      401,
    );
    assert.equal(
      (
        await handle(
          new Request("https://hub.example/api/integrations/feishu/events", {
            method: "POST",
            body: "x".repeat(600 * 1024),
          }),
        )
      ).status,
      413,
    );
    assert.equal((await handle(signedRequest(messageEvent({ token: "other" })))).status, 401);
    assert.equal(
      (
        await handle(
          new Request("https://hub.example/api/integrations/feishu/events", {
            method: "POST",
            body: "not json",
          }),
        )
      ).status,
      400,
    );
    assert.equal(accepted.length, 0);
  });

  it("accepts a mention, records the receipt, and enqueues it for each project route", async () => {
    const { handle, accepted, enqueued } = runtimeHarness();
    const response = await handle(signedRequest(messageEvent()));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: "accepted" });

    assert.equal(accepted.length, 1);
    assert.equal(accepted[0]?.provider, "feishu");
    assert.equal(accepted[0]?.externalId, CONFIG.appId);
    assert.equal(accepted[0]?.deliveryId, "ev_1");
    assert.equal(accepted[0]?.source, "feishu.mention");
    assert.equal(accepted[0]?.resourceId, CHAT_ID);

    assert.equal(enqueued.length, 1);
    assert.equal(enqueued[0]?.kind, "feishu.mention");
    assert.equal(enqueued[0]?.connectionId, "connection-1");
    assert.deepEqual(enqueued[0]?.actor, { id: SENDER_OPEN_ID, isBot: false, isSelfApp: false });
  });

  it("acknowledges without recording events Hub does not handle", async () => {
    const { handle, accepted } = runtimeHarness();
    const cases = [
      messageEvent({ eventType: "im.chat.member.bot.added_v1" }),
      messageEvent({ senderType: "app" }),
      messageEvent({ mentions: [] }),
      messageEvent({ messageType: "image", content: JSON.stringify({ image_key: "img" }) }),
    ];
    for (const payload of cases) {
      const response = await handle(signedRequest(payload));
      assert.equal(response.status, 200);
      const body: unknown = await response.json();
      assert.equal(z.object({ status: z.string() }).parse(body).status, "ignored");
    }
    assert.equal(accepted.length, 0);
  });

  it("does not enqueue a duplicate or unrouted receipt", async () => {
    const duplicate = runtimeHarness({ status: "duplicate", receiptId: "receipt-1" });
    assert.deepEqual(await (await duplicate.handle(signedRequest(messageEvent()))).json(), {
      status: "duplicate",
    });
    assert.equal(duplicate.enqueued.length, 0);

    const dropped = runtimeHarness({
      status: "dropped",
      receiptId: "receipt-1",
      reason: "no_project_route",
    });
    assert.deepEqual(await (await dropped.handle(signedRequest(messageEvent()))).json(), {
      status: "dropped",
      reason: "no_project_route",
    });
    assert.equal(dropped.enqueued.length, 0);
  });
});

describe("Feishu event delivery when Hub cannot dispatch", () => {
  it("asks Feishu to retry instead of acknowledging an event it could not enqueue", async () => {
    const { handle, enqueued } = runtimeHarness(undefined, {
      status: "rejected",
      reason: "trigger_handler_unavailable",
    });
    const response = await handle(signedRequest(messageEvent()));
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("retry-after"), "5");
    assert.equal(enqueued.length, 1);
  });
});

describe("Feishu mention parsing", () => {
  it("removes the bot mention and names the other people mentioned", () => {
    const normalized = mention();
    assert.equal(normalized.text, "fix the build @Bob");
    assert.deepEqual(normalized.mentions, [{ openId: "ou_bob", name: "Bob" }]);
    assert.equal(normalized.sender.openId, SENDER_OPEN_ID);
    assert.equal(normalized.rootId, null);
  });

  it("replaces mention keys whole, including @_user_10 and @_all", () => {
    const mentions = [
      { key: "@_user_1", id: { open_id: BOT_OPEN_ID }, name: "Hub" },
      ...Array.from({ length: 9 }, (_, index) => ({
        key: `@_user_${index + 2}`,
        id: { open_id: `ou_${index + 2}` },
        name: `P${index + 2}`,
      })),
      { key: "@_all", id: { open_id: "", user_id: "" }, name: "Everyone" },
    ];
    const normalized = normalizeFeishuMention(
      "ev_3",
      messageEvent({
        content: JSON.stringify({ text: "@_user_1 ping @_user_10 and @_all" }),
        mentions,
      }).event,
      BOT_OPEN_ID,
    );
    assert.equal(normalized?.text, "ping @P10 and @Everyone");
    assert.deepEqual(normalized?.mentions.at(-1), { openId: null, name: "Everyone" });
  });

  it("keeps a mention whose sender IDs Feishu sends as empty strings", () => {
    const event = messageEvent().event;
    const normalized = normalizeFeishuMention(
      "ev_4",
      {
        ...event,
        sender: {
          ...event.sender,
          sender_id: { open_id: SENDER_OPEN_ID, user_id: "", union_id: "" },
        },
      },
      BOT_OPEN_ID,
    );
    assert.equal(normalized?.sender.userId, null);
    assert.equal(normalized?.sender.unionId, null);
  });

  it("reads rich text posts, including links", () => {
    const content = JSON.stringify({
      title: "Deploy",
      content: [
        [
          { tag: "at", user_id: "@_user_1", user_name: "Hub" },
          { tag: "text", text: " ship " },
          { tag: "a", href: "https://example.com/pr/1", text: "PR 1" },
        ],
      ],
    });
    const normalized = normalizeFeishuMention(
      "ev_2",
      messageEvent({ messageType: "post", content }).event,
      BOT_OPEN_ID,
    );
    assert.equal(normalized?.text, "Deploy\n ship PR 1 (https://example.com/pr/1)");
  });
});

describe("Feishu trigger matching", () => {
  it("compiles feishu.mention with the shared filters and rejects unknown keys", () => {
    assert.ok(defaultIntegrationRegistry.forEvent("feishu.mention"));
    const compiled = configFor({ channels: [CHAT_ID], from_users: [SENDER_OPEN_ID] });
    assert.equal(compiled.triggers[0]?.on, "feishu.mention");
    assert.throws(() => configFor({ from_users: ["*"], board: "x" }));
  });

  it("requires an explicit audience and honours chats, users, and patterns", () => {
    const event = mention();
    const match = (filters: Record<string, unknown>) =>
      matchFeishuTriggers(configFor(filters).triggers, event, null).length;

    assert.throws(() => configFor({}), /from_users/u);
    assert.equal(match({ from_users: ["*"] }), 1);
    assert.equal(match({ from_users: [SENDER_OPEN_ID] }), 1);
    assert.equal(match({ from_users: ["alice"] }), 1);
    assert.equal(match({ from_users: ["ou_someone_else"] }), 0);
    assert.equal(match({ from_users: ["*"], channels: [CHAT_ID] }), 1);
    assert.equal(match({ from_users: ["*"], channels: ["oc_other"] }), 0);
    assert.equal(match({ from_users: ["*"], pattern: "fix" }), 1);
    assert.equal(match({ from_users: ["*"], pattern: "fi" }), 0);
    assert.equal(
      readFeishuInvocationMessage(
        event,
        configFor({ from_users: ["*"], pattern: "fix" }).triggers[0]?.filters,
      ),
      "the build @Bob",
    );
  });

  it("matches only the bound connection when the trigger names one", () => {
    const [trigger] = configFor({ from_users: ["*"] }).triggers;
    assert.ok(trigger);
    const bound = { ...trigger, filters: { ...trigger.filters, connectionId: "connection-1" } };
    assert.equal(matchFeishuTriggers([bound], mention(), "connection-1").length, 1);
    assert.equal(matchFeishuTriggers([bound], mention(), "connection-2").length, 0);
  });

  it("builds a match that continues the thread and replies to the message", async () => {
    const configuration = configFor({ from_users: ["*"] });
    const provider = createFeishuTriggerProvider({
      configurationStoreForProject: () =>
        // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
        ({
          getRevision: async () => ({ revision: { id: "revision-1" }, configuration }),
        }) as unknown as ReturnType<
          Parameters<typeof createFeishuTriggerProvider>[0]["configurationStoreForProject"]
        >,
      // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
      connectionsForProject: (() => undefined) as unknown as Parameters<
        typeof createFeishuTriggerProvider
      >[0]["connectionsForProject"],
    });
    const external: ExternalTrigger = {
      providerEventReceiptId: "receipt-1",
      organizationId: "org-1",
      projectId: "project-1",
      configurationRevisionId: "revision-1",
      source: "feishu.mention",
      deliveryId: "ev_1",
      receivedAt: new Date(),
      payload: mention({ rootId: "om_root" }),
      connectionId: "connection-1",
    };
    const result = await provider.match(external);
    if (typeof result === "string") assert.fail(`expected a match, got ${result}`);
    const [match] = result;
    assert.equal(match?.invocation.status, "accepted");
    assert.equal(match?.invocation.prompt, "fix the build @Bob");
    assert.deepEqual(match?.outputContext, {
      provider: "feishu",
      chatId: CHAT_ID,
      messageId: "om_1",
    });
    assert.equal(match?.conversation?.key, JSON.stringify(["feishu", CHAT_ID, "om_root"]));
    assert.equal(match?.triggerContext.event.feishu.connection_id, "connection-1");

    assert.equal(
      await provider.match({ ...external, source: "github.issue_created" }),
      "no_trigger_for_source",
    );
  });
});

describe("Feishu replies and verification", () => {
  it("replies with Markdown and the Open in Paseo link", async () => {
    const replies: { messageId: string; markdown: string }[] = [];
    const runtime = createFeishuTriggersRuntime(
      CONFIG,
      // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
      { now: () => new Date() } as unknown as IntegrationRuntimeContext,
      stubClient(replies),
    );
    const output = runtime.outputs?.find((candidate) => candidate.type === "feishu.reply");
    assert.ok(output);
    assert.equal(output.available?.({ provider: "slack", channel: "C1" }), false);
    const result = await output.execute({
      agentExecutionId: "execution-1",
      toolType: "feishu.reply",
      args: { content: "Fixed in **#12**" },
      outputContext: { provider: "feishu", chatId: CHAT_ID, messageId: "om_1" },
      openInPaseoUrl: "https://hub.example/s/1",
    });
    assert.deepEqual(result, { externalObjectId: "om_reply" });
    assert.deepEqual(replies, [
      {
        messageId: "om_1",
        markdown: "Fixed in **#12**\n\n[Open in Paseo](https://hub.example/s/1)",
      },
    ]);
  });

  it("drops the link, then shortens, replies Feishu would reject as too large", () => {
    const url = "https://hub.example/s/1";
    assert.equal(fitReply("ok", url), `ok\n\n[Open in Paseo](${url})`);
    const nearLimit = "a".repeat(28 * 1024 - 10);
    assert.equal(fitReply(nearLimit, url), nearLimit);
    const huge = "中".repeat(20_000);
    const fitted = fitReply(huge, url);
    assert.ok(Buffer.byteLength(fitted, "utf8") <= 28 * 1024);
    assert.ok(fitted.endsWith("\n\n…"));
  });

  it("sends a post message with an md element through the tenant token", async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const fetchStub: typeof fetch = async (input, init) => {
      const url = requestUrl(input);
      calls.push({ url, init });
      if (url.endsWith("/tenant_access_token/internal")) {
        return Response.json({ code: 0, tenant_access_token: "t-token", expire: 7200 });
      }
      return Response.json({ code: 0, data: { message_id: "om_reply" } });
    };
    const client = createFeishuClient(CONFIG, { fetch: fetchStub });
    await client.replyMarkdown({ messageId: "om_1", markdown: "**done**" });
    await client.replyMarkdown({ messageId: "om_2", markdown: "again" });

    assert.equal(calls.filter((call) => call.url.endsWith("/internal")).length, 1);
    const reply = calls[1];
    assert.equal(reply?.url, "https://open.feishu.cn/open-apis/im/v1/messages/om_1/reply");
    assert.equal(new Headers(reply?.init?.headers).get("authorization"), "Bearer t-token");
    const replyBody = reply?.init?.body;
    if (typeof replyBody !== "string") assert.fail("expected a JSON string body");
    assert.deepEqual(JSON.parse(replyBody), {
      msg_type: "post",
      content: JSON.stringify({ zh_cn: { content: [[{ tag: "md", text: "**done**" }]] } }),
    });
  });

  it("verifies the app and binds one connection keyed by the app ID", async () => {
    const fetchStub: typeof fetch = async (input) => {
      const url = requestUrl(input);
      if (url.endsWith("/tenant_access_token/internal")) {
        return Response.json({ code: 0, tenant_access_token: "t-token", expire: 7200 });
      }
      return Response.json({ code: 0, bot: { app_name: "Hub Bot", open_id: BOT_OPEN_ID } });
    };
    const verified = await feishuConnectionCapability.verifyDirect?.(
      { ...CONFIG, domain: "lark" },
      { fetch: fetchStub, callbackOrigin: "https://hub.example", now: () => new Date() },
    );
    assert.deepEqual(verified?.identity, { provider: "feishu", id: CONFIG.appId, name: "Hub Bot" });
    assert.equal(verified?.initialConnection?.externalId, CONFIG.appId);
    assert.deepEqual(verified?.initialConnection?.metadata, {
      domain: "lark",
      botOpenId: BOT_OPEN_ID,
    });
    assert.deepEqual(feishuConnectionCapability.sensitiveValues(CONFIG), [
      "app-secret",
      "verification-token",
      "encrypt-key",
    ]);
  });

  it("reports rejected credentials and apps without a bot", async () => {
    const rejected = createFeishuClient(CONFIG, {
      fetch: async () => Response.json({ code: 10014, msg: "app secret invalid" }),
    });
    await assert.rejects(
      rejected.botInfo(),
      (error) =>
        error instanceof ProviderVerificationError && error.reason === "credentialsRejected",
    );

    const noBot = createFeishuClient(CONFIG, {
      fetch: async (input) =>
        requestUrl(input).endsWith("/internal")
          ? Response.json({ code: 0, tenant_access_token: "t", expire: 7200 })
          : Response.json({ code: 0 }),
    });
    await assert.rejects(
      noBot.botInfo(),
      (error) => error instanceof ProviderVerificationError && error.reason === "permissionMissing",
    );
  });

  it("is configured in Hub only, because saving the app binds its tenant", () => {
    assert.equal(
      feishuConnectionCapability.readEnvironment({
        FEISHU_APP_ID: "cli_env",
        FEISHU_APP_SECRET: "s",
        FEISHU_VERIFICATION_TOKEN: "v",
        FEISHU_ENCRYPT_KEY: "e",
      }),
      undefined,
    );
  });
});
