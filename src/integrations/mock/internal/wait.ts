import { randomUUID } from "node:crypto";
import type {
  IntegrationStepEventResult,
  IntegrationStepExecuteResult,
  JsonObject,
  NormalizedIntegrationEvent,
} from "@getpaseo/workflows";
import type { HubIntegrationStepSpec } from "../../../workflows/integration-contract.js";
import {
  JsonObjectSchema,
  MOCK_OUTPUT_JSON_SCHEMA,
  MOCK_WAIT_INPUT_JSON_SCHEMA,
  MockWaitInputSchema,
  type MockSignalRequest,
} from "./schemas.js";

export const MOCK_WAIT_SIGNAL_EVENT = "mock.signal";

export function matchesMockWaitEvent(
  event: NormalizedIntegrationEvent,
  waitInput: JsonObject,
): boolean {
  if (event.type !== MOCK_WAIT_SIGNAL_EVENT) {
    return false;
  }
  const waitKey = waitInput["wait_key"];
  return typeof waitKey === "string" && event.payload["waitKey"] === waitKey;
}

export function createMockWaitSignalEvent(
  input: MockSignalRequest & { readonly id?: string; readonly occurredAt?: Date },
): NormalizedIntegrationEvent {
  return {
    id: input.id ?? `mock-signal:${randomUUID()}`,
    type: MOCK_WAIT_SIGNAL_EVENT,
    payload: {
      waitKey: input.waitKey,
      outcome: input.outcome,
      ...(input.output === undefined ? {} : { output: input.output }),
    },
    occurredAt: input.occurredAt ?? new Date(),
  };
}

export function createMockWaitStep(): HubIntegrationStepSpec {
  return {
    inputSchema: MOCK_WAIT_INPUT_JSON_SCHEMA,
    outputSchema: MOCK_OUTPUT_JSON_SCHEMA,
    outcomes: ["timeout"],
    matchesWaitEvent: matchesMockWaitEvent,

    async execute(rawInput: JsonObject): Promise<IntegrationStepExecuteResult> {
      const input = MockWaitInputSchema.parse(rawInput);
      return {
        status: "suspended",
        waitKey: input.wait_key,
      };
    },

    async onEvent(
      event: NormalizedIntegrationEvent,
      rawInput: JsonObject,
    ): Promise<IntegrationStepEventResult> {
      MockWaitInputSchema.parse(rawInput);
      if (!matchesMockWaitEvent(event, rawInput)) {
        return { status: "still_waiting" };
      }
      const rawOutcome = event.payload["outcome"];
      if (typeof rawOutcome !== "string" || rawOutcome.trim().length === 0) {
        throw new Error("mock.signal event requires non-empty string payload.outcome");
      }
      const rawOutput = event.payload["output"];
      const parsedOutput =
        rawOutput === undefined ? undefined : JsonObjectSchema.safeParse(rawOutput);
      const output = parsedOutput?.success ? parsedOutput.data : {};
      return {
        status: "completed",
        outcome: rawOutcome,
        output,
      };
    },

    onTimeout(rawInput: JsonObject): IntegrationStepEventResult {
      const input = MockWaitInputSchema.parse(rawInput);
      return {
        status: "completed",
        outcome: input.timeout_outcome ?? "timeout",
        output: { timed_out: true },
      };
    },
  };
}
