import { z } from "zod";
import type { IntegrationTriggerEventSpec } from "../../browser-contracts.js";

/**
 * Shared Feishu / Lark shapes. This file is imported by both the browser and server
 * definitions, so it must stay free of Node-only imports.
 */

export const FEISHU_DOMAINS = ["feishu", "lark"] as const;
export type FeishuDomain = (typeof FEISHU_DOMAINS)[number];

/** Open Platform origins. Feishu serves mainland China; Lark is the international tenant. */
export const FEISHU_API_ORIGINS: Readonly<Record<FeishuDomain, string>> = {
  feishu: "https://open.feishu.cn",
  lark: "https://open.larksuite.com",
};

export const FEISHU_MENTION_EVENT_ID = "feishu.mention" as const;
export const FEISHU_REPLY_TYPE = "feishu.reply" as const;
/** Request name served at `POST /api/integrations/feishu/events`. */
export const FEISHU_EVENTS_REQUEST = "feishu.events" as const;
export const FEISHU_EVENTS_PATH = "/api/integrations/feishu/events";

export const FeishuAppConfigSchema = z.object({
  provider: z.literal("feishu"),
  domain: z.enum(FEISHU_DOMAINS).default("feishu"),
  appId: z
    .string()
    .trim()
    .regex(/^cli_[A-Za-z0-9]+$/u, "App ID starts with cli_"),
  appSecret: z.string().trim().min(1),
  /** Verification Token from Events & Callbacks → Encryption Strategy. */
  verificationToken: z.string().trim().min(1),
  /** Encrypt Key from the same page. Hub requires it so every delivery is encrypted and signed. */
  encryptKey: z.string().trim().min(1),
});

export type FeishuAppConfig = z.infer<typeof FeishuAppConfigSchema>;

export const FeishuAppIdentitySchema = z.object({
  provider: z.literal("feishu"),
  /** The app ID (`cli_…`). One self-built app belongs to exactly one tenant. */
  id: z.string().min(1),
  name: z.string().min(1),
});

export type FeishuAppIdentity = z.infer<typeof FeishuAppIdentitySchema>;

/**
 * `feishu.mention` reuses Hub's shared `channels`, `from_users`, `pattern`, and `contains`
 * filters, so it adds no provider-specific keys. `channels` holds chat IDs (`oc_…`) and
 * `from_users` holds sender open IDs (`ou_…`) or `*`.
 */
export const FeishuTriggerFilterSchema = z.object({});

export type FeishuTriggerFilters = z.infer<typeof FeishuTriggerFilterSchema>;

export const FEISHU_MENTION_EVENT: IntegrationTriggerEventSpec = {
  id: FEISHU_MENTION_EVENT_ID,
  label: "Feishu mention",
  replyType: FEISHU_REPLY_TYPE,
  audiences: ["everyone", "specific"],
  audienceHint: "Feishu open IDs (ou_…) of people who may run this trigger",
};
