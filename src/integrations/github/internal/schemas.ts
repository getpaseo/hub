import type { JsonObject, JsonSchema } from "@getpaseo/workflows";
import type { ExprNode, IntegrationStepIR } from "@getpaseo/workflows/ir";
import { z } from "zod";

export const GITHUB_REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
export const POSITIVE_INT_STRING_PATTERN = /^[1-9][0-9]*$/u;
export const GITHUB_MERGE_METHODS = ["squash", "merge", "rebase"] as const;
export type GitHubMergeMethod = (typeof GITHUB_MERGE_METHODS)[number];

export interface ParsedGitHubRepo {
  readonly fullName: string;
  readonly owner: string;
  readonly repo: string;
}

export function parseGitHubRepo(value: string): ParsedGitHubRepo | undefined {
  const trimmed = value.trim();
  if (!GITHUB_REPO_PATTERN.test(trimmed)) return undefined;
  const slashIndex = trimmed.indexOf("/");
  const owner = trimmed.slice(0, slashIndex);
  const repo = trimmed.slice(slashIndex + 1);
  if (owner.length === 0 || repo.length === 0) return undefined;
  return { fullName: `${owner}/${repo}`, owner, repo };
}

export function parsePositivePrNumber(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  }
  if (typeof value === "string" && POSITIVE_INT_STRING_PATTERN.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

export const PrNumberInputSchema = z.union([
  z.number().int().positive(),
  z
    .string()
    .regex(POSITIVE_INT_STRING_PATTERN, "must be a positive integer")
    .transform((raw) => Number(raw)),
]);

export const WaitCiInputSchema = z
  .object({
    connection: z.string().min(1),
    repo: z.string().regex(GITHUB_REPO_PATTERN, 'must be formatted as "owner/repo"'),
    pr_number: PrNumberInputSchema,
    head_sha: z.string().min(1),
  })
  .strict();

export type WaitCiInput = z.infer<typeof WaitCiInputSchema>;

export const MergePrInputSchema = z
  .object({
    connection: z.string().min(1),
    repo: z.string().regex(GITHUB_REPO_PATTERN, 'must be formatted as "owner/repo"'),
    pr_number: PrNumberInputSchema,
    expected_head_sha: z.string().min(1),
    method: z.enum(GITHUB_MERGE_METHODS),
    delete_branch: z.boolean().optional(),
  })
  .strict();

export type MergePrInput = z.infer<typeof MergePrInputSchema>;

const PR_NUMBER_JSON_SCHEMA: JsonSchema = {
  oneOf: [
    { type: "integer", minimum: 1 },
    { type: "string", pattern: POSITIVE_INT_STRING_PATTERN.source },
  ],
};

export const WAIT_CI_INPUT_JSON_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["connection", "repo", "pr_number", "head_sha"],
  properties: {
    connection: { type: "string", minLength: 1 },
    repo: { type: "string", pattern: GITHUB_REPO_PATTERN.source },
    pr_number: PR_NUMBER_JSON_SCHEMA,
    head_sha: { type: "string", minLength: 1 },
  },
};

export const WAIT_CI_OUTPUT_JSON_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["head_sha", "mergeable_state", "failed_checks"],
  properties: {
    head_sha: { type: "string", minLength: 1 },
    mergeable_state: { type: "string", minLength: 1 },
    failed_checks: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "conclusion"],
        properties: {
          name: { type: "string" },
          conclusion: { type: "string" },
          url: { type: "string" },
        },
      },
    },
    failure_summary: { type: "string" },
  },
};

export const MERGE_PR_INPUT_JSON_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["connection", "repo", "pr_number", "expected_head_sha", "method"],
  properties: {
    connection: { type: "string", minLength: 1 },
    repo: { type: "string", pattern: GITHUB_REPO_PATTERN.source },
    pr_number: PR_NUMBER_JSON_SCHEMA,
    expected_head_sha: { type: "string", minLength: 1 },
    method: { type: "string", enum: [...GITHUB_MERGE_METHODS] },
    delete_branch: { type: "boolean" },
  },
};

export const MERGE_PR_OUTPUT_JSON_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    merged_sha: { type: "string" },
    actual_head_sha: { type: "string" },
    reason: { type: "string" },
  },
};

export interface FailedCheckSummary extends JsonObject {
  readonly name: string;
  readonly conclusion: string;
  readonly url?: string;
}

export interface WaitCiOutput extends JsonObject {
  readonly head_sha: string;
  readonly mergeable_state: string;
  readonly failed_checks: readonly FailedCheckSummary[];
  readonly failure_summary?: string;
}

export interface MergePrOutput extends JsonObject {
  readonly merged_sha?: string;
  readonly actual_head_sha?: string;
  readonly reason?: string;
}

export interface GitHubStepValidationIssue {
  readonly path: readonly (string | number)[];
  readonly message: string;
}

export interface ValidatedGitHubStepConnection {
  readonly connection?: string;
  readonly connectionPath: readonly (string | number)[];
}

const STEP_SCHEMAS = {
  wait_ci: WaitCiInputSchema,
  merge_pr: MergePrInputSchema,
} as const;

/**
 * Single owner of deploy-time static validation for `github.wait_ci` and `github.merge_pr`
 * step IR, derived directly from `WaitCiInputSchema` / `MergePrInputSchema` so deploy-time
 * and runtime input contracts cannot drift.
 */
export function validateGitHubIntegrationStep(
  stateId: string,
  step: IntegrationStepIR,
): {
  readonly issues: readonly GitHubStepValidationIssue[];
  readonly connection?: ValidatedGitHubStepConnection;
} {
  const issues: GitHubStepValidationIssue[] = [];
  if (step.step !== "wait_ci" && step.step !== "merge_pr") {
    issues.push({
      path: ["states", stateId, "kind"],
      message: `unsupported integration step "${step.integration}.${step.step}" (supported: github.wait_ci, github.merge_pr)`,
    });
    return { issues };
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
    if (key === "connection") continue;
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

  const connection = validateGitHubStepAuthAndConnection(stateId, step, issues);
  return { issues, ...(connection === undefined ? {} : { connection }) };
}

function validateGitHubStepAuthAndConnection(
  stateId: string,
  step: IntegrationStepIR,
  issues: GitHubStepValidationIssue[],
): ValidatedGitHubStepConnection | undefined {
  for (const [authIntegration, grant] of Object.entries(step.auth ?? {})) {
    if (authIntegration !== "github") {
      issues.push({
        path: ["states", stateId, "auth", authIntegration],
        message: `${step.integration}.${step.step} does not support auth.${authIntegration}`,
      });
      continue;
    }
    for (const key of Object.keys(grant)) {
      if (key !== "connection") {
        issues.push({
          path: ["states", stateId, "auth", "github", key],
          message: `${step.integration}.${step.step} auth.github only supports "connection" (unsupported key "${key}")`,
        });
      }
    }
  }

  const inputConnection = step.input["connection"];
  const authConnection = step.auth?.["github"]?.["connection"];

  if (inputConnection === undefined && authConnection === undefined) {
    issues.push({
      path: ["states", stateId, "input", "connection"],
      message: `${step.integration}.${step.step} requires input.connection or auth.github.connection`,
    });
    return undefined;
  }

  if (inputConnection !== undefined) {
    if (inputConnection.kind !== "literal") {
      return { connectionPath: ["states", stateId, "input", "connection"] };
    }
    if (typeof inputConnection.value !== "string" || inputConnection.value.trim().length === 0) {
      issues.push({
        path: ["states", stateId, "input", "connection"],
        message: "must be a non-empty string",
      });
      return undefined;
    }
    return {
      connection: inputConnection.value.trim(),
      connectionPath: ["states", stateId, "input", "connection"],
    };
  }

  if (typeof authConnection !== "string" || authConnection.trim().length === 0) {
    issues.push({
      path: ["states", stateId, "auth", "github", "connection"],
      message: "must be a non-empty string",
    });
    return undefined;
  }
  return {
    connection: authConnection.trim(),
    connectionPath: ["states", stateId, "auth", "github", "connection"],
  };
}
