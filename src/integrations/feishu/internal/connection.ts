import {
  toPublicConnectionView,
  type IntegrationConnectionCapability,
  type IntegrationConnectionRecord,
  type ProjectedIntegrationConnection,
} from "../../contracts.js";
import { createFeishuClient } from "./client.js";
import {
  FeishuAppConfigSchema,
  FeishuAppIdentitySchema,
  type FeishuAppConfig,
  type FeishuAppIdentity,
} from "./contracts.js";

function projectStatus(
  status: IntegrationConnectionRecord["status"],
): ProjectedIntegrationConnection["status"] {
  if (status === "suspended") return "suspended";
  if (status === "requires_reauthorization") return "requiresReauthorization";
  return "connected";
}

/**
 * A Feishu self-built app is installed in exactly one tenant, so verifying the app ID and
 * secret is the whole connection: there is no OAuth round trip. Saving binds one connection
 * whose external ID is the app ID.
 */
export const feishuConnectionCapability: IntegrationConnectionCapability<
  FeishuAppConfig,
  FeishuAppIdentity
> = {
  configSchema: FeishuAppConfigSchema,
  identitySchema: FeishuAppIdentitySchema,
  // Hub binds the tenant connection when an operator saves the app, and an environment-managed
  // app cannot be saved, so Feishu is configured in Hub only.
  readEnvironment: () => undefined,
  sensitiveValues: (config) => [config.appSecret, config.verificationToken, config.encryptKey],
  publicIdentifiers: (config) => ({ appId: config.appId, domain: config.domain }),
  acceptsEvents: () => true,
  requiresHttps: true,
  async verifyDirect(config, context) {
    const client = createFeishuClient(config, { fetch: context.fetch, now: context.now });
    const bot = await client.botInfo();
    return {
      identity: { provider: "feishu", id: config.appId, name: bot.appName },
      initialConnection: {
        externalId: config.appId,
        displayName: bot.appName,
        providerApplicationId: config.appId,
        credentials: {},
        metadata: { domain: config.domain, botOpenId: bot.openId },
      },
    };
  },
  connectionStatus(records) {
    if (records.length === 0) return { status: "disconnected" };
    if (records.some((record) => record.status === "requires_reauthorization")) {
      return { status: "requiresReauthorization" };
    }
    if (records.some((record) => record.status === "suspended")) return { status: "suspended" };
    return { status: "connected" };
  },
  projectConnection(record) {
    const view = toPublicConnectionView(record);
    return {
      id: view.id,
      provider: view.provider,
      slug: view.slug,
      externalId: view.externalId,
      displayName: view.displayName,
      status: projectStatus(view.status),
      scopes: view.scopes,
      workspaceId: view.workspaceId,
      metadata: view.metadata,
    };
  },
  createRuntime: () => ({}),
};
