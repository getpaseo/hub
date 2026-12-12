import { z } from "zod";
import { ProviderVerificationError } from "../../contracts.js";
import { FEISHU_API_ORIGINS, type FeishuAppConfig } from "./contracts.js";

/** Refresh the tenant token this long before Feishu says it expires. */
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;

/** Feishu error codes that mean the app ID / secret pair was rejected. */
const CREDENTIAL_REJECTED_CODES = new Set([10003, 10014]);

const TenantTokenResponseSchema = z.object({
  code: z.number(),
  msg: z.string().optional(),
  tenant_access_token: z.string().min(1).optional(),
  expire: z.number().int().positive().optional(),
});

const BotSchema = z.object({
  app_name: z.string().min(1),
  open_id: z.string().min(1),
});

/** `GET /open-apis/bot/v3/info` documents the bot under `bot`; some gateways nest it in `data`. */
const BotInfoResponseSchema = z.object({
  code: z.number(),
  msg: z.string().optional(),
  bot: BotSchema.optional(),
  data: BotSchema.optional(),
});

const ApiResponseSchema = z.object({
  code: z.number(),
  msg: z.string().optional(),
  data: z.object({ message_id: z.string().optional() }).passthrough().optional(),
});

export interface FeishuBotInfo {
  readonly appName: string;
  readonly openId: string;
}

export interface FeishuClient {
  botInfo(): Promise<FeishuBotInfo>;
  /** Replies to a message with Markdown rendered through a `post` message's `md` element. */
  replyMarkdown(input: {
    readonly messageId: string;
    readonly markdown: string;
    readonly idempotencyKey?: string;
  }): Promise<{ readonly messageId: string | undefined }>;
}

export class FeishuApiError extends Error {
  constructor(
    readonly operation: string,
    readonly status: number,
    readonly code: number | undefined,
  ) {
    super(
      `Feishu ${operation} failed (HTTP ${status}${code === undefined ? "" : `, code ${code}`})`,
    );
    this.name = "FeishuApiError";
  }
}

export function createFeishuClient(
  config: FeishuAppConfig,
  options: { readonly fetch?: typeof fetch; readonly now?: () => Date } = {},
): FeishuClient {
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? (() => new Date());
  const origin = FEISHU_API_ORIGINS[config.domain];
  let cachedToken: { value: string; expiresAt: number } | undefined;
  let pendingToken: Promise<string> | undefined;
  let cachedBot: Promise<FeishuBotInfo> | undefined;

  async function call(
    operation: string,
    path: string,
    init: { method: "GET" | "POST"; body?: unknown; token?: string },
  ): Promise<{ status: number; json: unknown }> {
    let response: Response;
    try {
      response = await fetchImpl(`${origin}${path}`, {
        method: init.method,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          ...(init.token === undefined ? {} : { Authorization: `Bearer ${init.token}` }),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      throw new ProviderVerificationError(timedOut ? "timeout" : "network", undefined, {
        cause: error,
      });
    }
    let json: unknown;
    try {
      json = await response.json();
    } catch (error) {
      if (response.status >= 500) {
        throw new ProviderVerificationError("upstreamUnavailable", response.status, {
          cause: error,
        });
      }
      throw new FeishuApiError(operation, response.status, undefined);
    }
    return { status: response.status, json };
  }

  async function fetchTenantToken(): Promise<string> {
    const { status, json } = await call(
      "tenant token",
      "/open-apis/auth/v3/tenant_access_token/internal",
      {
        method: "POST",
        body: { app_id: config.appId, app_secret: config.appSecret },
      },
    );
    const parsed = TenantTokenResponseSchema.safeParse(json);
    if (!parsed.success) throw new ProviderVerificationError("invalidResponse", status);
    const body = parsed.data;
    if (body.code !== 0 || body.tenant_access_token === undefined) {
      if (CREDENTIAL_REJECTED_CODES.has(body.code) || status === 400 || status === 401) {
        throw new ProviderVerificationError("credentialsRejected", status, {
          subject: "clientSecret",
        });
      }
      if (status === 429) throw new ProviderVerificationError("rateLimited", status);
      if (status >= 500) throw new ProviderVerificationError("upstreamUnavailable", status);
      throw new FeishuApiError("tenant token", status, body.code);
    }
    const lifetimeMs = (body.expire ?? 7200) * 1000;
    cachedToken = {
      value: body.tenant_access_token,
      expiresAt: now().getTime() + lifetimeMs - TOKEN_REFRESH_MARGIN_MS,
    };
    return body.tenant_access_token;
  }

  async function tenantToken(): Promise<string> {
    if (cachedToken !== undefined && cachedToken.expiresAt > now().getTime()) {
      return cachedToken.value;
    }
    pendingToken ??= fetchTenantToken().finally(() => {
      pendingToken = undefined;
    });
    return pendingToken;
  }

  async function fetchBotInfo(): Promise<FeishuBotInfo> {
    const token = await tenantToken();
    const { status, json } = await call("bot info", "/open-apis/bot/v3/info", {
      method: "GET",
      token,
    });
    const parsed = BotInfoResponseSchema.safeParse(json);
    if (!parsed.success) throw new ProviderVerificationError("invalidResponse", status);
    const bot = parsed.data.bot ?? parsed.data.data;
    if (parsed.data.code !== 0 || bot === undefined) {
      // The app exists but has no bot capability enabled, so it can never be mentioned.
      throw new ProviderVerificationError("permissionMissing", status, { subject: "botToken" });
    }
    return { appName: bot.app_name, openId: bot.open_id };
  }

  return {
    botInfo() {
      cachedBot ??= fetchBotInfo().catch((error: unknown) => {
        cachedBot = undefined;
        throw error;
      });
      return cachedBot;
    },
    async replyMarkdown(input) {
      const token = await tenantToken();
      const { status, json } = await call(
        "message reply",
        `/open-apis/im/v1/messages/${encodeURIComponent(input.messageId)}/reply`,
        {
          method: "POST",
          token,
          body: {
            msg_type: "post",
            content: JSON.stringify({
              zh_cn: { content: [[{ tag: "md", text: input.markdown }]] },
            }),
            ...(input.idempotencyKey === undefined ? {} : { uuid: input.idempotencyKey }),
          },
        },
      );
      const parsed = ApiResponseSchema.safeParse(json);
      if (!parsed.success || parsed.data.code !== 0) {
        throw new FeishuApiError(
          "message reply",
          status,
          parsed.success ? parsed.data.code : undefined,
        );
      }
      return { messageId: parsed.data.data?.message_id };
    },
  };
}
