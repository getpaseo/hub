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

const PullRequestInputFields = {
  connection: z.string().min(1),
  repo: z.string().regex(GITHUB_REPO_PATTERN, 'must be formatted as "owner/repo"'),
  pr_number: PrNumberInputSchema,
};

export const WaitCiInputSchema = z
  .object({
    ...PullRequestInputFields,
    head_sha: z.string().min(1),
  })
  .strict();

export type WaitCiInput = z.infer<typeof WaitCiInputSchema>;

export const MergePrInputSchema = z
  .object({
    ...PullRequestInputFields,
    expected_head_sha: z.string().min(1),
    method: z.enum(GITHUB_MERGE_METHODS),
    delete_branch: z.boolean().optional(),
  })
  .strict();

export type MergePrInput = z.infer<typeof MergePrInputSchema>;

export const GetPrInputSchema = z.object(PullRequestInputFields).strict();

export type GetPrInput = z.infer<typeof GetPrInputSchema>;

const PR_NUMBER_JSON_SCHEMA: JsonSchema = {
  oneOf: [
    { type: "integer", minimum: 1 },
    { type: "string", pattern: POSITIVE_INT_STRING_PATTERN.source },
  ],
};

const PULL_REQUEST_INPUT_REQUIRED = ["connection", "repo", "pr_number"] as const;

const PULL_REQUEST_INPUT_JSON_PROPERTIES = {
  connection: { type: "string", minLength: 1 },
  repo: { type: "string", pattern: GITHUB_REPO_PATTERN.source },
  pr_number: PR_NUMBER_JSON_SCHEMA,
};

export const WAIT_CI_INPUT_JSON_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [...PULL_REQUEST_INPUT_REQUIRED, "head_sha"],
  properties: {
    ...PULL_REQUEST_INPUT_JSON_PROPERTIES,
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
  required: [...PULL_REQUEST_INPUT_REQUIRED, "expected_head_sha", "method"],
  properties: {
    ...PULL_REQUEST_INPUT_JSON_PROPERTIES,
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

export const GET_PR_INPUT_JSON_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [...PULL_REQUEST_INPUT_REQUIRED],
  properties: PULL_REQUEST_INPUT_JSON_PROPERTIES,
};

export const GET_PR_OUTPUT_JSON_SCHEMA: JsonSchema = {
  oneOf: [
    {
      type: "object",
      additionalProperties: false,
      required: [
        "pr_number",
        "head_sha",
        "state",
        "draft",
        "mergeable",
        "mergeable_state",
        "base_ref",
        "head_ref",
      ],
      properties: {
        pr_number: { type: "integer", minimum: 1 },
        head_sha: { type: "string", minLength: 1 },
        state: { type: "string", enum: ["open", "closed"] },
        draft: { type: "boolean" },
        mergeable: { type: ["boolean", "null"] },
        mergeable_state: { type: "string", minLength: 1 },
        base_ref: { type: "string" },
        head_ref: { type: "string" },
      },
    },
    {
      type: "object",
      additionalProperties: false,
      maxProperties: 0,
    },
  ],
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

export interface GetPrFoundOutput extends JsonObject {
  readonly pr_number: number;
  readonly head_sha: string;
  readonly state: "open" | "closed";
  readonly draft: boolean;
  readonly mergeable: boolean | null;
  readonly mergeable_state: string;
  readonly base_ref: string;
  readonly head_ref: string;
}

export type GetPrOutput = GetPrFoundOutput | Record<string, never>;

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
  get_pr: GetPrInputSchema,
} as const;

type GitHubStepName = keyof typeof STEP_SCHEMAS;

function isGitHubStepName(name: string): name is GitHubStepName {
  return Object.hasOwn(STEP_SCHEMAS, name);
}

/**
 * Single owner of deploy-time static validation for GitHub integration step IR, derived
 * directly from `STEP_SCHEMAS` so deploy-time and runtime input contracts cannot drift.
 */
export function validateGitHubIntegrationStep(
  stateId: string,
  step: IntegrationStepIR,
): {
  readonly issues: readonly GitHubStepValidationIssue[];
  readonly connection?: ValidatedGitHubStepConnection;
} {
  const issues: GitHubStepValidationIssue[] = [];
  if (!isGitHubStepName(step.step)) {
    const supported = Object.keys(STEP_SCHEMAS)
      .map((name) => `github.${name}`)
      .join(", ");
    issues.push({
      path: ["states", stateId, "kind"],
      message: `unsupported integration step "${step.integration}.${step.step}" (supported: ${supported})`,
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
  if (step.auth !== undefined && Object.keys(step.auth).length > 0) {
    issues.push({
      path: ["states", stateId, "auth"],
      message: `${step.integration}.${step.step} does not support step-level auth blocks; specify input.connection instead`,
    });
  }

  const inputConnection = step.input["connection"];
  if (inputConnection === undefined) {
    issues.push({
      path: ["states", stateId, "input", "connection"],
      message: `${step.integration}.${step.step} requires input.connection`,
    });
    return undefined;
  }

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
