import type { OutputToolDefinition } from "./outputs.js";

/**
 * The `reply` output tool. It lives in a leaf module so registered integrations can declare a
 * reply output without importing the output registry, which reaches the integration registry.
 */
export const replyOutputTool: OutputToolDefinition = {
  name: "reply",
  description: "Sends a reply to the conversation that triggered this execution.",
  inputSchema: {
    type: "object",
    properties: { content: { type: "string", minLength: 1 } },
    required: ["content"],
    additionalProperties: false,
  },
};
