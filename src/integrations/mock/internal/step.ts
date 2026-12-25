import type { IntegrationStepExecuteResult, JsonObject } from "@getpaseo/workflows";
import type {
  HubIntegrationContext,
  HubIntegrationStepSpec,
} from "../../../workflows/integration-contract.js";
import {
  MOCK_OUTPUT_JSON_SCHEMA,
  MOCK_STEP_INPUT_JSON_SCHEMA,
  MOCK_STEP_OUTCOMES,
  MockStepInputSchema,
} from "./schemas.js";

export function createMockStep(): HubIntegrationStepSpec {
  return {
    inputSchema: MOCK_STEP_INPUT_JSON_SCHEMA,
    outputSchema: MOCK_OUTPUT_JSON_SCHEMA,
    outcomes: MOCK_STEP_OUTCOMES,

    async execute(
      rawInput: JsonObject,
      ctx: HubIntegrationContext,
    ): Promise<IntegrationStepExecuteResult> {
      const input = MockStepInputSchema.parse(rawInput);
      const usesAttemptIndex =
        (input.outcomes_by_attempt !== undefined && input.outcomes_by_attempt.length > 0) ||
        (input.outputs_by_attempt !== undefined && input.outputs_by_attempt.length > 0);
      const attempt = resolveAttemptNumber(input.attempt, ctx.attempt, usesAttemptIndex);
      const outcome = resolveOutcome(input.outcomes_by_attempt, input.outcome, attempt);
      const output = resolveOutput(input.output, input.outputs_by_attempt, attempt);
      return {
        status: "completed",
        outcome,
        output,
      };
    },
  };
}

function resolveAttemptNumber(
  inputAttempt: number | undefined,
  ctxAttempt: number | undefined,
  requireAttempt: boolean,
): number {
  const candidate = inputAttempt ?? ctxAttempt;
  if (typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate >= 1) {
    return candidate;
  }
  if (requireAttempt) {
    throw new Error(
      "mock.step requires step attempt context when outcomes_by_attempt or outputs_by_attempt is configured",
    );
  }
  return 1;
}

function resolveOutcome(
  outcomesByAttempt: readonly string[] | undefined,
  staticOutcome: string | undefined,
  attempt: number,
): string {
  if (outcomesByAttempt !== undefined && outcomesByAttempt.length > 0) {
    const index = Math.min(attempt - 1, outcomesByAttempt.length - 1);
    return outcomesByAttempt[index]!;
  }
  return staticOutcome ?? "ok";
}

function resolveOutput(
  staticOutput: JsonObject | undefined,
  outputsByAttempt: readonly JsonObject[] | undefined,
  attempt: number,
): JsonObject {
  const base = staticOutput === undefined ? {} : { ...staticOutput };
  if (outputsByAttempt !== undefined && outputsByAttempt.length > 0) {
    const index = Math.min(attempt - 1, outputsByAttempt.length - 1);
    return { ...base, ...outputsByAttempt[index] };
  }
  return base;
}
