import type { JsonObject, JsonSchema, JsonValue } from "@getpaseo/workflows";
import type { ExprNode, IntegrationStepIR } from "@getpaseo/workflows/ir";
import { z } from "zod";

const POSITIVE_INT_STRING_PATTERN = /^[1-9][0-9]*$/u;

const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number().finite(),
    z.boolean(),
    z.null(),
    z.array(JsonValueSchema),
    z.record(z.string(), JsonValueSchema),
  ]),
);

export const JsonObjectSchema: z.ZodType<JsonObject> = z.record(z.string(), JsonValueSchema);

const NonEmptyStringSchema = z
  .string()
  .refine((value) => value.trim().length > 0, "must be a non-empty string");

// An integration lists what it can report, so a script picks from the outcomes of the steps the
// mock stands in for: `github.merge_pr` for `mock.step`, `github.wait_ci` for `mock.wait`.
export const MOCK_STEP_OUTCOMES = ["ok", "merged", "head_moved", "conflict"] as const;
export const MOCK_WAIT_OUTCOMES = ["green", "red", "dirty_or_behind"] as const;

const AttemptNumberSchema = z.union([
  z.number().int().positive(),
  z
    .string()
    .regex(POSITIVE_INT_STRING_PATTERN, "must be a positive integer")
    .transform((raw) => Number(raw)),
]);

export const MockStepInputSchema = z
  .object({
    outcome: z.enum(MOCK_STEP_OUTCOMES).optional(),
    outcomes_by_attempt: z.array(z.enum(MOCK_STEP_OUTCOMES)).optional(),
    output: JsonObjectSchema.optional(),
    outputs_by_attempt: z.array(JsonObjectSchema).optional(),
    attempt: AttemptNumberSchema.optional(),
  })
  .strict();

export type MockStepInput = z.infer<typeof MockStepInputSchema>;

export const MockWaitInputSchema = z
  .object({
    wait_key: NonEmptyStringSchema,
  })
  .strict();

export type MockWaitInput = z.infer<typeof MockWaitInputSchema>;

export const MockSignalRequestSchema = z
  .object({
    waitKey: NonEmptyStringSchema,
    outcome: z.enum(MOCK_WAIT_OUTCOMES),
    output: JsonObjectSchema.optional(),
  })
  .strict();

export type MockSignalRequest = z.infer<typeof MockSignalRequestSchema>;

export const MOCK_STEP_INPUT_JSON_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    outcome: { type: "string", enum: [...MOCK_STEP_OUTCOMES] },
    outcomes_by_attempt: {
      type: "array",
      items: { type: "string", enum: [...MOCK_STEP_OUTCOMES] },
    },
    output: { type: "object" },
    outputs_by_attempt: {
      type: "array",
      items: { type: "object" },
    },
    attempt: {
      oneOf: [
        { type: "integer", minimum: 1 },
        { type: "string", pattern: POSITIVE_INT_STRING_PATTERN.source },
      ],
    },
  },
};

export const MOCK_WAIT_INPUT_JSON_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["wait_key"],
  properties: {
    wait_key: { type: "string", minLength: 1 },
  },
};

export const MOCK_OUTPUT_JSON_SCHEMA: JsonSchema = {
  type: "object",
};

export interface MockStepValidationIssue {
  readonly path: readonly (string | number)[];
  readonly message: string;
}

const STEP_SCHEMAS = {
  step: MockStepInputSchema,
  wait: MockWaitInputSchema,
} as const;

/**
 * Deploy-time static validator for `mock.step` and `mock.wait` step IR,
 * derived from `MockStepInputSchema` / `MockWaitInputSchema` so deploy-time
 * and runtime input contracts cannot drift.
 */
export function validateMockIntegrationStep(
  stateId: string,
  step: IntegrationStepIR,
): readonly MockStepValidationIssue[] {
  const issues: MockStepValidationIssue[] = [];
  if (step.step !== "step" && step.step !== "wait") {
    issues.push({
      path: ["states", stateId, "kind"],
      message: `unsupported integration step "${step.integration}.${step.step}" (supported: mock.step, mock.wait)`,
    });
    return issues;
  }

  const schema = STEP_SCHEMAS[step.step];
  const shape = schema.shape as Readonly<Record<string, z.ZodType>>;
  const allowedKeys = new Set(Object.keys(shape));

  for (const key of Object.keys(step.input)) {
    if (!allowedKeys.has(key)) {
      issues.push({
        path: ["states", stateId, "input", key],
        message: `unknown input "${key}" for ${step.integration}.${step.step}`,
      });
    }
  }

  for (const [key, fieldSchema] of Object.entries(shape)) {
    const expr: ExprNode | undefined = step.input[key];
    if (expr === undefined) {
      if (!fieldSchema.isOptional()) {
        issues.push({
          path: ["states", stateId, "input", key],
          message: `${step.integration}.${step.step} requires input.${key}`,
        });
      }
      continue;
    }
    if (expr.kind === "literal") {
      const parsed = fieldSchema.safeParse(expr.value);
      if (!parsed.success) {
        issues.push({
          path: ["states", stateId, "input", key],
          message: parsed.error.issues[0]?.message ?? "invalid value",
        });
      }
    }
  }

  if (step.auth !== undefined && Object.keys(step.auth).length > 0) {
    issues.push({
      path: ["states", stateId, "auth"],
      message: `${step.integration}.${step.step} does not support step-level auth blocks`,
    });
  }

  return issues;
}

export function parseMockSignalRequest(raw: unknown) {
  return MockSignalRequestSchema.safeParse(raw);
}
