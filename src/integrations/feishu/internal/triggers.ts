import { createHash } from "node:crypto";
import { z } from "zod";
import { withExecutionLink } from "../../../agent-executions/reply-link.js";
import { replyOutputTool } from "../../../execution-capabilities/reply-tool.js";
import { readBoundedRequestBody } from "../../../http/request-body.js";
import { logProviderEventIntake } from "../../../triggers/audit.js";
import { matchesInputFilters, parseInvocation } from "../../../triggers/invocation.js";
import type { TriggerProvider, TriggerProviderMatch } from "../../../triggers/index.js";
import type {
  EventActor,
  IntegrationRuntimeContext,
  IntegrationTriggersCapability,
  IntegrationTriggersRuntime,
} from "../../contracts.js";
import { createFeishuClient, type FeishuClient } from "./client.js";
import {
  FEISHU_EVENTS_REQUEST,
  FEISHU_MENTION_EVENT,
  FEISHU_MENTION_EVENT_ID,
  FEISHU_REPLY_TYPE,
  FeishuTriggerFilterSchema,
  type FeishuAppConfig,
  type FeishuTriggerFilters,
} from "./contracts.js";
import {
  FEISHU_SIGNATURE_HEADERS,
  isFreshFeishuTimestamp,
  normalizeFeishuMention,
  NormalizedFeishuMentionSchema,
  parseFeishuInboundBody,
  verifyFeishuSignature,
  type NormalizedFeishuMention,
} from "./events.js";
import { matchFeishuTriggers, readFeishuInvocationMessage } from "./match.js";

/** Message events are a few kilobytes; Feishu caps a message at 150 KB before encryption. */
const MAX_BODY_BYTES = 512 * 1024;
/** Feishu rejects request bodies over 30 KB for post messages; leave room for the envelope. */
const MAX_REPLY_BYTES = 28 * 1024;
const MESSAGE_RECEIVE_EVENT = "im.message.receive_v1";

const IngestPayloadSchema = z.object({
  receiptId: z.string().min(1),
  organizationId: z.string().min(1),
  projectId: z.string().min(1),
  configurationRevisionId: z.string().min(1),
  resourceId: z.string().nullable(),
  mention: NormalizedFeishuMentionSchema,
});

export const FeishuOutputContextSchema = z.object({
  provider: z.literal("feishu"),
  chatId: z.string().min(1),
  messageId: z.string().min(1),
});

export type FeishuOutputContext = z.infer<typeof FeishuOutputContextSchema>;

export interface FeishuTriggerContext {
  readonly provider: "feishu";
  readonly organizationId: string;
  readonly target: FeishuOutputContext;
  readonly event: {
    readonly feishu: NormalizedFeishuMention & { readonly connection_id: string | null };
  };
}

const ReplyArgsSchema = z.object({ content: z.string().min(1) });

export function createFeishuTriggersRuntime(
  config: FeishuAppConfig,
  context: IntegrationRuntimeContext,
  client: FeishuClient = createFeishuClient(config, { fetch: context.fetch, now: context.now }),
): IntegrationTriggersRuntime {
  // Resolve the bot identity before the first delivery: Feishu retries events that are not
  // acknowledged within three seconds. A failure here is retried on the first event.
  void client.botInfo().catch(() => undefined);
  return {
    requests: [
      {
        name: FEISHU_EVENTS_REQUEST,
        handle: (request) => handleFeishuDelivery(request, config, context, client),
      },
    ],
    ingest: {
      [FEISHU_MENTION_EVENT_ID]: async (event, dispatch) => {
        const payload = IngestPayloadSchema.parse(event.payload);
        await dispatch({
          providerEventReceiptId: payload.receiptId,
          organizationId: payload.organizationId,
          projectId: payload.projectId,
          configurationRevisionId: payload.configurationRevisionId,
          deliveryId: event.deliveryId,
          source: FEISHU_MENTION_EVENT_ID,
          receivedAt: event.receivedAt,
          connectionId: event.connectionId ?? null,
          resourceId: payload.resourceId,
          payload: payload.mention,
        });
      },
    },
    triggerProvider: (resources) => createFeishuTriggerProvider(resources),
    outputs: [
      {
        type: FEISHU_REPLY_TYPE,
        tool: replyOutputTool,
        available: (outputContext) => FeishuOutputContextSchema.safeParse(outputContext).success,
        execute: async (input) => {
          const target = FeishuOutputContextSchema.parse(input.outputContext);
          const { content } = ReplyArgsSchema.parse(input.args);
          const sent = await client.replyMarkdown({
            messageId: target.messageId,
            markdown: fitReply(content, input.openInPaseoUrl),
          });
          return sent.messageId === undefined ? undefined : { externalObjectId: sent.messageId };
        },
      },
    ],
  };
}

async function handleFeishuDelivery(
  request: Request,
  config: FeishuAppConfig,
  context: IntegrationRuntimeContext,
  client: FeishuClient,
): Promise<Response> {
  const bytes = await readBoundedRequestBody(request, MAX_BODY_BYTES);
  if (bytes instanceof Response) return bytes;
  const rawBody = new TextDecoder().decode(bytes);

  let parsed: ReturnType<typeof parseFeishuInboundBody>;
  try {
    parsed = parseFeishuInboundBody(rawBody, config.encryptKey);
  } catch {
    return Response.json({ error: "invalid_body" }, { status: 400 });
  }
  // Hub requires an Encrypt Key, so a plaintext body did not come from this app.
  if (!parsed.encrypted) return unauthorized();

  const { body } = parsed;
  if (body.kind === "url_verification") {
    if (!safeEqual(body.token, config.verificationToken)) return unauthorized();
    return Response.json({ challenge: body.challenge });
  }

  const signatureHash = verifiedSignatureHash(request, rawBody, config.encryptKey, context.now());
  if (signatureHash === null) return unauthorized();
  if (body.kind === "unsupported") return ignored("unsupported_payload");
  if (!safeEqual(body.token, config.verificationToken) || body.appId !== config.appId) {
    return unauthorized();
  }
  if (body.eventType !== MESSAGE_RECEIVE_EVENT) return ignored("unsupported_event");

  const bot = await client.botInfo();
  const mention = normalizeFeishuMention(body.eventId, body.event, bot.openId);
  if (mention === undefined) return ignored("not_a_mention");

  const receivedAt = context.now();
  const accepted = await context.database.integrations.acceptEvent({
    provider: "feishu",
    externalId: config.appId,
    deliveryId: body.eventId,
    signatureHash,
    providerApplicationId: config.appId,
    providerConfigurationVersion: context.configurationVersion,
    source: FEISHU_MENTION_EVENT_ID,
    resourceId: mention.chatId,
    payload: mention,
    receivedAt,
  });
  logProviderEventIntake({
    provider: "feishu",
    source: FEISHU_MENTION_EVENT_ID,
    deliveryId: body.eventId,
    acceptance: accepted,
    resourceId: mention.chatId,
  });
  if (accepted.status === "duplicate") return Response.json({ status: "duplicate" });
  if (accepted.status === "dropped") {
    return Response.json({ status: "dropped", reason: accepted.reason });
  }

  const actor: EventActor = { id: mention.sender.openId, isBot: false, isSelfApp: false };
  for (const event of accepted.events) {
    const enqueued = await context.ingest.enqueue({
      provider: "feishu",
      kind: FEISHU_MENTION_EVENT_ID,
      deliveryId: body.eventId,
      receivedAt,
      connectionId: event.connectionId,
      actor,
      payload: {
        receiptId: event.providerEventReceiptId,
        organizationId: event.organizationId,
        projectId: event.projectId,
        configurationRevisionId: event.configurationRevisionId,
        resourceId: event.resourceId,
        mention,
      },
    });
    if (enqueued.status === "rejected") {
      // The receipt is stored, so Feishu's retry replays it and enqueues the same receipt again.
      return Response.json(
        { error: "temporarily_unavailable", reason: enqueued.reason },
        { status: 503, headers: { "Retry-After": "5" } },
      );
    }
  }
  return Response.json({ status: "accepted" });
}

export function createFeishuTriggerProvider(
  resources: Parameters<IntegrationTriggersRuntime["triggerProvider"]>[0],
): TriggerProvider<"feishu", FeishuTriggerContext, FeishuOutputContext> {
  return {
    name: "feishu",
    eventNames: [FEISHU_MENTION_EVENT_ID],
    async match(external) {
      const mention = NormalizedFeishuMentionSchema.parse(external.payload);
      const connectionId = external.connectionId ?? null;
      const stored = await resources
        .configurationStoreForProject(external.projectId)
        .getRevision(external.configurationRevisionId);
      if (stored === undefined) return "configuration_unavailable";
      const triggers = stored.configuration.triggers;
      if (!triggers.some((trigger) => trigger.on === external.source)) {
        return "no_trigger_for_source";
      }

      const outputContext: FeishuOutputContext = {
        provider: "feishu",
        chatId: mention.chatId,
        messageId: mention.messageId,
      };
      const triggerContext: FeishuTriggerContext = {
        provider: "feishu",
        organizationId: external.organizationId,
        target: outputContext,
        event: { feishu: { ...mention, connection_id: connectionId } },
      };
      // A reply in a topic or reply chain continues the session started by its root message.
      const conversation = {
        key: JSON.stringify(["feishu", mention.chatId, mention.rootId ?? mention.messageId]),
        label: "Feishu thread",
      };
      const actor: EventActor = { id: mention.sender.openId, isBot: false, isSelfApp: false };

      const matches: TriggerProviderMatch<FeishuTriggerContext, FeishuOutputContext>[] = [];
      for (const trigger of matchFeishuTriggers(triggers, mention, connectionId)) {
        const invocation = parseInvocation(
          mention.text,
          trigger.inputs,
          undefined,
          readFeishuInvocationMessage(mention, trigger.filters),
        );
        const base = {
          conversation,
          triggerName: trigger.name,
          triggerContext,
          outputContext,
          configurationRevisionId: stored.revision.id,
          hubConfig: stored.configuration,
          actor,
          provenance: { provider: "feishu", externalObjectId: mention.messageId },
        };
        if (invocation.status === "rejected") {
          matches.push({ ...base, invocation });
          continue;
        }
        if (!matchesInputFilters(invocation.inputs, trigger.filters?.inputs)) continue;
        matches.push({ ...base, invocation });
      }
      return matches.length === 0 ? "trigger_filters_rejected" : matches;
    },
    async materializeContext({ triggerContext }) {
      return { feishu: triggerContext.event.feishu };
    },
  };
}

export const feishuTriggersCapability: IntegrationTriggersCapability<
  FeishuAppConfig,
  FeishuTriggerFilters
> = {
  events: [FEISHU_MENTION_EVENT],
  filterSchema: FeishuTriggerFilterSchema,
  createRuntime: (config, context) => createFeishuTriggersRuntime(config, context),
};

/** Returns the hash of a fresh, valid signature, or null when the delivery is not authentic. */
function verifiedSignatureHash(
  request: Request,
  rawBody: string,
  encryptKey: string,
  now: Date,
): string | null {
  const timestamp = request.headers.get(FEISHU_SIGNATURE_HEADERS.timestamp);
  const nonce = request.headers.get(FEISHU_SIGNATURE_HEADERS.nonce);
  const signature = request.headers.get(FEISHU_SIGNATURE_HEADERS.signature);
  if (timestamp === null || nonce === null || signature === null) return null;
  if (!isFreshFeishuTimestamp(timestamp, now)) return null;
  if (!verifyFeishuSignature({ timestamp, nonce, encryptKey, body: rawBody, signature }))
    return null;
  return createHash("sha256").update(signature).digest("hex");
}

/** Adds the Open in Paseo link when it fits, and shortens replies Feishu would reject. */
export function fitReply(content: string, openInPaseoUrl: string | undefined): string {
  const linked = withExecutionLink(content, openInPaseoUrl);
  if (Buffer.byteLength(linked, "utf8") <= MAX_REPLY_BYTES) return linked;
  if (Buffer.byteLength(content, "utf8") <= MAX_REPLY_BYTES) return content;
  const marker = "\n\n…";
  let end = content.length;
  while (end > 0 && Buffer.byteLength(content.slice(0, end) + marker, "utf8") > MAX_REPLY_BYTES) {
    end = Math.floor(end * 0.9);
  }
  return content.slice(0, end) + marker;
}

function safeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

function unauthorized(): Response {
  return Response.json({ error: "unauthorized" }, { status: 401 });
}

/** Acknowledge with 200 so Feishu does not retry an event Hub deliberately skips. */
function ignored(reason: string): Response {
  return Response.json({ status: "ignored", reason });
}
