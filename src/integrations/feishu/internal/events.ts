import { createDecipheriv, createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";

/**
 * Feishu event delivery: https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/encrypt-key-encryption-configuration-case
 *
 * With an Encrypt Key configured, Feishu wraps every body as `{ "encrypt": "<base64>" }`
 * (AES-256-CBC, key = SHA-256 of the Encrypt Key, IV = first 16 bytes) and signs event
 * deliveries with `X-Lark-Signature = sha256(timestamp + nonce + encryptKey + rawBody)`.
 */

export const FEISHU_SIGNATURE_HEADERS = {
  timestamp: "x-lark-request-timestamp",
  nonce: "x-lark-request-nonce",
  signature: "x-lark-signature",
} as const;

export function feishuSignature(input: {
  readonly timestamp: string;
  readonly nonce: string;
  readonly encryptKey: string;
  readonly body: string;
}): string {
  return createHash("sha256")
    .update(input.timestamp + input.nonce + input.encryptKey + input.body)
    .digest("hex");
}

export function verifyFeishuSignature(input: {
  readonly timestamp: string;
  readonly nonce: string;
  readonly encryptKey: string;
  readonly body: string;
  readonly signature: string;
}): boolean {
  const expected = Buffer.from(feishuSignature(input), "utf8");
  const actual = Buffer.from(input.signature, "utf8");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/**
 * Feishu retries an unacknowledged event for several hours, so a signed delivery stays valid
 * for a day. Older timestamps are replays of captured traffic.
 */
export const FEISHU_SIGNATURE_MAX_AGE_SECONDS = 24 * 60 * 60;

export function isFreshFeishuTimestamp(timestamp: string, now: Date): boolean {
  if (!/^\d+$/u.test(timestamp)) return false;
  const ageSeconds = now.getTime() / 1000 - Number(timestamp);
  return ageSeconds <= FEISHU_SIGNATURE_MAX_AGE_SECONDS && ageSeconds >= -5 * 60;
}

export function decryptFeishuPayload(encrypted: string, encryptKey: string): string {
  const key = createHash("sha256").update(encryptKey).digest();
  const buffer = Buffer.from(encrypted, "base64");
  if (buffer.length <= 16 || (buffer.length - 16) % 16 !== 0) {
    throw new Error("invalid Feishu ciphertext");
  }
  const decipher = createDecipheriv("aes-256-cbc", key, buffer.subarray(0, 16));
  return Buffer.concat([decipher.update(buffer.subarray(16)), decipher.final()]).toString("utf8");
}

const EncryptedEnvelopeSchema = z.object({ encrypt: z.string().min(1) });

const UrlVerificationSchema = z.object({
  type: z.literal("url_verification"),
  challenge: z.string(),
  token: z.string(),
});

// Feishu sends empty strings for IDs the app has no permission to read (and for `@_all`).
const FeishuUserIdSchema = z.object({
  open_id: z.string().nullish(),
  user_id: z.string().nullish(),
  union_id: z.string().nullish(),
});

function presentId(value: string | null | undefined): string | null {
  return value === undefined || value === null || value.length === 0 ? null : value;
}

const FeishuMentionSchema = z.object({
  key: z.string().min(1),
  id: FeishuUserIdSchema,
  name: z.string().default(""),
});

const FeishuMessageReceiveSchema = z.object({
  schema: z.literal("2.0"),
  header: z.object({
    event_id: z.string().min(1),
    event_type: z.string().min(1),
    token: z.string(),
    app_id: z.string().min(1),
    tenant_key: z.string().nullish(),
    create_time: z.string().optional(),
  }),
  event: z.unknown(),
});

const MessageEventBodySchema = z.object({
  sender: z.object({
    sender_id: FeishuUserIdSchema.optional(),
    sender_type: z.string(),
  }),
  message: z.object({
    message_id: z.string().min(1),
    root_id: z.string().nullish(),
    parent_id: z.string().nullish(),
    thread_id: z.string().nullish(),
    chat_id: z.string().min(1),
    chat_type: z.string(),
    message_type: z.string(),
    content: z.string(),
    create_time: z.string().optional(),
    mentions: z.array(FeishuMentionSchema).nullish(),
  }),
});

export type FeishuInboundBody =
  | { readonly kind: "url_verification"; readonly challenge: string; readonly token: string }
  | {
      readonly kind: "event";
      readonly eventId: string;
      readonly eventType: string;
      readonly token: string;
      readonly appId: string;
      readonly event: unknown;
    }
  | { readonly kind: "unsupported" };

/** Decrypts (when wrapped) and classifies a delivery body. Throws on malformed input. */
export function parseFeishuInboundBody(
  rawBody: string,
  encryptKey: string,
): {
  readonly encrypted: boolean;
  readonly body: FeishuInboundBody;
} {
  const outer: unknown = JSON.parse(rawBody);
  const envelope = EncryptedEnvelopeSchema.safeParse(outer);
  const encrypted = envelope.success;
  const decoded: unknown = encrypted
    ? JSON.parse(decryptFeishuPayload(envelope.data.encrypt, encryptKey))
    : outer;

  const verification = UrlVerificationSchema.safeParse(decoded);
  if (verification.success) {
    return {
      encrypted,
      body: {
        kind: "url_verification",
        challenge: verification.data.challenge,
        token: verification.data.token,
      },
    };
  }
  const event = FeishuMessageReceiveSchema.safeParse(decoded);
  if (!event.success) return { encrypted, body: { kind: "unsupported" } };
  return {
    encrypted,
    body: {
      kind: "event",
      eventId: event.data.header.event_id,
      eventType: event.data.header.event_type,
      token: event.data.header.token,
      appId: event.data.header.app_id,
      event: event.data.event,
    },
  };
}

export const NormalizedFeishuMentionSchema = z.object({
  eventId: z.string().min(1),
  chatId: z.string().min(1),
  chatType: z.string(),
  messageId: z.string().min(1),
  rootId: z.string().nullable(),
  threadId: z.string().nullable(),
  messageType: z.string(),
  /** Message text with the bot mention removed and other mentions written as `@Name`. */
  text: z.string(),
  sender: z.object({
    openId: z.string().min(1),
    userId: z.string().nullable(),
    unionId: z.string().nullable(),
  }),
  mentions: z.array(z.object({ openId: z.string().nullable(), name: z.string() })),
  createdAt: z.string().nullable(),
});

export type NormalizedFeishuMention = z.infer<typeof NormalizedFeishuMentionSchema>;

/**
 * Normalizes an `im.message.receive_v1` event that mentions the bot.
 *
 * Returns `undefined` for events Hub ignores: non-user senders, unsupported message types,
 * and messages that do not mention the bot.
 */
export function normalizeFeishuMention(
  eventId: string,
  event: unknown,
  botOpenId: string,
): NormalizedFeishuMention | undefined {
  const parsed = MessageEventBodySchema.safeParse(event);
  if (!parsed.success) return undefined;
  const { sender, message } = parsed.data;
  if (sender.sender_type !== "user") return undefined;
  const senderOpenId = presentId(sender.sender_id?.open_id);
  if (senderOpenId === null) return undefined;

  const mentions = message.mentions ?? [];
  const botMention = mentions.find((mention) => mention.id.open_id === botOpenId);
  if (botMention === undefined) return undefined;

  const raw = readMessageText(message.message_type, message.content);
  if (raw === undefined) return undefined;

  // Replace whole mention keys in one pass so `@_user_1` never matches inside `@_user_10`.
  const byKey = new Map(mentions.map((mention) => [mention.key, mention]));
  const text = raw.replace(/@_user_\d+|@_all/gu, (key) => {
    const mention = byKey.get(key);
    if (mention === undefined) return key;
    return mention === botMention ? "" : `@${mention.name}`;
  });

  return {
    eventId,
    chatId: message.chat_id,
    chatType: message.chat_type,
    messageId: message.message_id,
    rootId: message.root_id ?? null,
    threadId: message.thread_id ?? null,
    messageType: message.message_type,
    text: text.trim(),
    sender: {
      openId: senderOpenId,
      userId: presentId(sender.sender_id?.user_id),
      unionId: presentId(sender.sender_id?.union_id),
    },
    mentions: mentions
      .filter((mention) => mention !== botMention)
      .map((mention) => ({ openId: presentId(mention.id.open_id), name: mention.name })),
    createdAt: message.create_time ?? null,
  };
}

const TextContentSchema = z.object({ text: z.string() });

const PostElementSchema = z
  .object({
    tag: z.string(),
    text: z.string().optional(),
    href: z.string().optional(),
    user_id: z.string().optional(),
  })
  .passthrough();

const PostContentSchema = z.object({
  title: z.string().nullish(),
  content: z.array(z.array(PostElementSchema)),
});

/** Reads plain text from `text` and `post` (rich text) messages. Other types are ignored. */
function readMessageText(messageType: string, content: string): string | undefined {
  let decoded: unknown;
  try {
    decoded = JSON.parse(content);
  } catch {
    return undefined;
  }
  if (messageType === "text") {
    const parsed = TextContentSchema.safeParse(decoded);
    return parsed.success ? parsed.data.text : undefined;
  }
  if (messageType === "post") {
    const parsed = PostContentSchema.safeParse(decoded);
    if (!parsed.success) return undefined;
    const lines = parsed.data.content.map((line) =>
      line
        .map((element) => {
          // In received posts an `at` element carries the mention key (`@_user_1`) as user_id.
          if (element.tag === "at") return element.user_id ?? "";
          if (element.tag === "a" && element.href !== undefined) {
            return element.text === undefined || element.text === element.href
              ? element.href
              : `${element.text} (${element.href})`;
          }
          return element.text ?? "";
        })
        .join(""),
    );
    const title = parsed.data.title?.trim();
    return [...(title === undefined || title.length === 0 ? [] : [title]), ...lines].join("\n");
  }
  return undefined;
}
