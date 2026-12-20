import { z } from "zod";
import { reportFailure, UpstreamFailure, type FailureKind } from "../../failures/index.js";

const SlackApiResponseSchema = z
  .object({ ok: z.boolean(), error: z.string().optional() })
  .passthrough();
const SlackFileSchema = z
  .object({
    id: z.string().min(1).max(255),
    name: z.string().min(1).max(255).optional(),
    title: z.string().min(1).max(255).optional(),
    mimetype: z.string().min(1).max(255).optional(),
    size: z.number().int().nonnegative().optional(),
  })
  .passthrough();
const SlackThreadMessageSchema = z
  .object({
    ts: z.string().regex(/^\d+\.\d+$/u),
    text: z.string().default(""),
    user: z.string().min(1).max(255).optional(),
    bot_id: z.string().min(1).max(255).optional(),
    files: z.array(SlackFileSchema).optional(),
  })
  .passthrough();
const SlackThreadRepliesSchema = SlackApiResponseSchema.extend({
  messages: z.array(SlackThreadMessageSchema).optional(),
  response_metadata: z.object({ next_cursor: z.string().optional() }).optional(),
});
const SlackFileInfoSchema = SlackApiResponseSchema.extend({
  file: z
    .object({
      id: z.string().min(1).max(255),
      url_private_download: z.url(),
    })
    .optional(),
});
const SlackUserInfoSchema = SlackApiResponseSchema.extend({
  user: z.object({ name: z.string().min(1).max(255) }).optional(),
});
const SLACK_API_TIMEOUT_MS = 10_000;
const SLACK_THREAD_REPLIES_MAX_PAGES = 10;
const SLACK_THREAD_CONTEXT_LIMIT = 50;
const SLACK_REACTION_TARGET_GONE = ["message_not_found", "channel_not_found"] as const;

export type SlackAgentSessionStatus = "processing" | "active";

export interface SlackAttachmentMetadata {
  id: string;
  filename: string;
  contentType: string | null;
  size: number | null;
}

export interface SlackThreadMessage {
  ts: string;
  createdAt: string;
  content: string;
  author: { id: string };
  attachments: SlackAttachmentMetadata[];
}

export interface SlackThreadReadResult {
  messages: SlackThreadMessage[];
  complete: boolean;
}

export interface SlackBotClient {
  sendMessage(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    threadTs: string;
    content: string;
  }): Promise<void>;
  addReaction(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    messageTs: string;
    name: string;
  }): Promise<void>;
  removeReaction(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    messageTs: string;
    name: string;
  }): Promise<void>;
  /**
   * Sets the status of the thread's agent session. `processing` shows Slack's working indicator
   * and its stop button. Slack keeps it until the app sets `active`, even after the app replies.
   */
  setAgentSessionStatus?(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    threadTs: string;
    status: SlackAgentSessionStatus;
  }): Promise<void>;
  readThreadMessages?(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    threadTs: string;
    beforeTs: string;
  }): Promise<SlackThreadReadResult>;
  lookupUserName?(input: {
    organizationId: string;
    teamId: string;
    userId: string;
  }): Promise<string | undefined>;
  downloadAttachment?(input: {
    organizationId: string;
    teamId: string;
    fileId: string;
  }): Promise<Response>;
}

/**
 * Slack's answer to a refused call. Hub logs the code; the message is never logged. The code
 * decides the failure kind, so a revoked token or a channel the bot left is not retried.
 */
export class SlackApiError extends UpstreamFailure {
  readonly code: string;

  constructor(error: string | undefined, options: { retryAfterMs?: number } = {}) {
    const code = error ?? "unknown_error";
    super(`Slack API ${code}`, SLACK_ERROR_KINDS.get(code) ?? "internal", options);
    this.name = "SlackApiError";
    this.code = code;
  }
}

const SLACK_ERROR_KINDS = new Map<string, FailureKind>([
  ["ratelimited", "rateLimited"],
  ["invalid_auth", "credentialsRejected"],
  ["not_authed", "credentialsRejected"],
  ["account_inactive", "credentialsRejected"],
  ["token_revoked", "credentialsRejected"],
  ["token_expired", "credentialsRejected"],
  ["missing_scope", "permissionMissing"],
  ["no_permission", "permissionMissing"],
  ["not_allowed_token_type", "permissionMissing"],
  ["not_in_channel", "forbidden"],
  ["is_archived", "forbidden"],
  ["restricted_action", "forbidden"],
  ["channel_not_found", "notFound"],
  ["message_not_found", "notFound"],
  ["invalid_name", "validation"],
  ["too_many_reactions", "validation"],
]);

function workspaceNotConnected(): UpstreamFailure {
  return new UpstreamFailure("Slack workspace is not connected", "credentialsRejected");
}

/** Slack answers a rate-limited call with HTTP 429 and the seconds to wait in `Retry-After`. */
function throwForHttpStatus(response: Response): void {
  if (response.ok) return;
  if (response.status === 429) {
    const seconds = Number(response.headers.get("retry-after"));
    throw new SlackApiError(
      "ratelimited",
      Number.isFinite(seconds) && seconds > 0 ? { retryAfterMs: seconds * 1_000 } : {},
    );
  }
  throw new Error(`Slack API HTTP ${response.status}`);
}

export function createSlackBotClient(options: {
  tokenForWorkspace(organizationId: string, teamId: string): Promise<string | undefined>;
  fetch?: typeof fetch;
  requestTimeoutMs?: number;
}): SlackBotClient {
  const request = options.fetch ?? fetch;

  async function call(
    organizationId: string,
    teamId: string,
    method: string,
    body: Record<string, string | boolean>,
    settledErrors: readonly string[] = [],
  ): Promise<void> {
    const token = await options.tokenForWorkspace(organizationId, teamId);
    if (token === undefined) throw workspaceNotConnected();
    const response = await request(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(options.requestTimeoutMs ?? SLACK_API_TIMEOUT_MS),
    });
    throwForHttpStatus(response);
    const result = SlackApiResponseSchema.parse(await response.json());
    if (!result.ok && !settledErrors.includes(result.error ?? "")) {
      throw new SlackApiError(result.error);
    }
  }

  async function queryJson(
    organizationId: string,
    teamId: string,
    method: string,
    query: Record<string, string>,
  ): Promise<unknown> {
    const token = await options.tokenForWorkspace(organizationId, teamId);
    if (token === undefined) throw workspaceNotConnected();
    const url = new URL(`https://slack.com/api/${method}`);
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    const response = await request(url, {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(options.requestTimeoutMs ?? SLACK_API_TIMEOUT_MS),
    });
    throwForHttpStatus(response);
    return response.json();
  }

  async function readThreadMessages(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    threadTs: string;
    beforeTs: string;
  }): Promise<SlackThreadReadResult> {
    let cursor: string | undefined;
    let root: SlackThreadMessage | undefined;
    let selectedReplies: SlackThreadMessage[] = [];
    const seenCursors = new Set<string>();
    let complete = true;
    let pagesRead = 0;
    while (true) {
      let result: z.infer<typeof SlackThreadRepliesSchema>;
      try {
        result = SlackThreadRepliesSchema.parse(
          await queryJson(input.organizationId, input.teamId, "conversations.replies", {
            channel: input.channelId,
            ts: input.threadTs,
            latest: input.beforeTs,
            inclusive: "false",
            limit: "100",
            ...(cursor === undefined ? {} : { cursor }),
          }),
        );
        if (!result.ok) throw new SlackApiError(result.error);
      } catch (error) {
        if (root === undefined && selectedReplies.length === 0) throw error;
        reportFailure(
          error,
          { operation: "slack.thread.history.page", component: "providers", provider: "slack" },
          { diagnostic: { teamId: input.teamId, channelId: input.channelId, pagesRead } },
        );
        complete = false;
        break;
      }
      const page = (result.messages ?? [])
        .map(normalizeThreadMessage)
        .filter((message) => compareSlackTs(message.ts, input.beforeTs) < 0);
      root ??= page.find((message) => message.ts === input.threadTs);
      selectedReplies = [
        ...selectedReplies,
        ...page.filter((message) => message.ts !== input.threadTs),
      ]
        .sort((left, right) => compareSlackTs(right.ts, left.ts))
        .slice(0, SLACK_THREAD_CONTEXT_LIMIT - 1);
      pagesRead += 1;
      const next = result.response_metadata?.next_cursor;
      cursor = next === undefined || next.length === 0 ? undefined : next;
      if (cursor === undefined) break;
      if (seenCursors.has(cursor)) {
        complete = false;
        break;
      }
      seenCursors.add(cursor);
      if (pagesRead === SLACK_THREAD_REPLIES_MAX_PAGES) {
        complete = false;
        break;
      }
    }

    if (root === undefined) throw new Error("Slack thread root unavailable");
    return {
      messages: [root, ...selectedReplies.sort((left, right) => compareSlackTs(left.ts, right.ts))],
      complete,
    };
  }

  async function downloadAttachment(input: {
    organizationId: string;
    teamId: string;
    fileId: string;
  }): Promise<Response> {
    const token = await options.tokenForWorkspace(input.organizationId, input.teamId);
    if (token === undefined) throw workspaceNotConnected();
    const result = SlackFileInfoSchema.parse(
      await queryJson(input.organizationId, input.teamId, "files.info", { file: input.fileId }),
    );
    if (!result.ok) throw new SlackApiError(result.error);
    if (result.file?.id !== input.fileId) {
      throw new Error(`Slack file ${input.fileId} is unavailable`);
    }
    const downloadUrl = new URL(result.file.url_private_download);
    if (
      downloadUrl.protocol !== "https:" ||
      !["files.slack.com", "slack.com"].includes(downloadUrl.hostname)
    ) {
      throw new Error("Slack returned an invalid attachment URL");
    }
    return request(downloadUrl, {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(options.requestTimeoutMs ?? SLACK_API_TIMEOUT_MS),
    });
  }

  async function lookupUserName(input: {
    organizationId: string;
    teamId: string;
    userId: string;
  }): Promise<string | undefined> {
    const result = SlackUserInfoSchema.parse(
      await queryJson(input.organizationId, input.teamId, "users.info", { user: input.userId }),
    );
    if (!result.ok) throw new SlackApiError(result.error);
    return result.user?.name;
  }

  return {
    sendMessage: (input) =>
      call(input.organizationId, input.teamId, "chat.postMessage", {
        channel: input.channelId,
        thread_ts: input.threadTs,
        text: input.content,
        unfurl_links: false,
        unfurl_media: false,
      }),
    // A retried delivery finds the reaction already in place, or already gone. When the
    // message or its channel is gone there is nothing left to react to, and retrying
    // cannot succeed.
    addReaction: (input) =>
      call(
        input.organizationId,
        input.teamId,
        "reactions.add",
        { channel: input.channelId, timestamp: input.messageTs, name: input.name },
        ["already_reacted", ...SLACK_REACTION_TARGET_GONE],
      ),
    removeReaction: (input) =>
      call(
        input.organizationId,
        input.teamId,
        "reactions.remove",
        { channel: input.channelId, timestamp: input.messageTs, name: input.name },
        ["no_reaction", ...SLACK_REACTION_TARGET_GONE],
      ),
    setAgentSessionStatus: (input) =>
      call(
        input.organizationId,
        input.teamId,
        "agents.sessions.setStatus",
        { channel_id: input.channelId, thread_ts: input.threadTs, status: input.status },
        [...SLACK_REACTION_TARGET_GONE],
      ),
    readThreadMessages,
    lookupUserName,
    downloadAttachment,
  };
}

function normalizeThreadMessage(
  message: z.infer<typeof SlackThreadMessageSchema>,
): SlackThreadMessage {
  return {
    ts: message.ts,
    createdAt: new Date(Number(message.ts) * 1_000).toISOString(),
    content: message.text,
    author: { id: message.user ?? message.bot_id ?? "unknown" },
    attachments: (message.files ?? []).map((file) => ({
      id: file.id,
      filename: file.name ?? file.title ?? file.id,
      contentType: file.mimetype ?? null,
      size: file.size ?? null,
    })),
  };
}

function compareSlackTs(left: string, right: string): number {
  return Number(left) - Number(right);
}
