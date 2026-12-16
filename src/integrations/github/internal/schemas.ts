import type { JsonObject, JsonSchema } from "@getpaseo/workflows";
import { z } from "zod";

export const GITHUB_REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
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
  if (typeof value === "string" && /^[1-9][0-9]*$/u.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

export const PrNumberInputSchema = z.union([
  z.number().int().positive(),
  z
    .string()
    .regex(/^[1-9][0-9]*$/u)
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

export const WAIT_CI_INPUT_JSON_SCHEMA: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["connection", "repo", "pr_number", "head_sha"],
  properties: {
    connection: { type: "string", minLength: 1 },
    repo: { type: "string", pattern: "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$" },
    pr_number: {
      oneOf: [
        { type: "integer", minimum: 1 },
        { type: "string", pattern: "^[1-9][0-9]*$" },
      ],
    },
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
    repo: { type: "string", pattern: "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$" },
    pr_number: {
      oneOf: [
        { type: "integer", minimum: 1 },
        { type: "string", pattern: "^[1-9][0-9]*$" },
      ],
    },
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
