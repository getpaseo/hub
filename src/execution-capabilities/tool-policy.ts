import type { IntegrationToolGrants } from "../integration-tools/grants.js";
import type { ToolPolicy } from "../daemons/protocol.js";
import {
  executionToolDefinitions,
  type AllowedOutput,
  type FinishContract,
  type OutputExecutorRegistry,
} from "./outputs.js";

const HUB_MCP_SERVER = "hub";

export function executionToolPolicy(
  input: FinishContract & {
    allowOutputs: readonly AllowedOutput[];
    outputContext: unknown;
    tools?: IntegrationToolGrants;
    capabilities: OutputExecutorRegistry;
  },
): ToolPolicy {
  const materializedOutputs = input.capabilities.materialize(
    input.allowOutputs,
    input.outputContext,
  );
  return {
    preapproved: executionToolDefinitions(input, materializedOutputs, input.tools).map((tool) => ({
      kind: "mcp" as const,
      server: HUB_MCP_SERVER,
      tool: tool.name,
    })),
  };
}
