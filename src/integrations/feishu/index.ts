import { defineIntegration } from "../contracts.js";
import { feishuConnectionCapability } from "./internal/connection.js";
import { feishuTriggersCapability } from "./internal/triggers.js";

/**
 * Feishu / Lark: a self-built app connection and the `feishu.mention` trigger with replies.
 */
export const feishuIntegration = defineIntegration({
  id: "feishu",
  label: "Feishu",
  resourceNoun: "Chat",
  connection: feishuConnectionCapability,
  triggers: feishuTriggersCapability,
});
