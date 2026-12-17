import type {
  IntegrationContext,
  IntegrationStepExecuteResult,
  IntegrationStepSpec,
  JsonObject,
} from "@getpaseo/workflows";
import {
  resolveGitHubConnectionTarget,
  type GitHubPullRequestState,
  type GitHubWorkflowApiClient,
} from "./client.js";
import {
  MERGE_PR_INPUT_JSON_SCHEMA,
  MERGE_PR_OUTPUT_JSON_SCHEMA,
  MergePrInputSchema,
  parseGitHubRepo,
  type MergePrOutput,
} from "./schemas.js";

export const MERGE_PR_OUTCOMES = ["merged", "head_moved", "conflict"] as const;

export function createMergePrStep(client: GitHubWorkflowApiClient): IntegrationStepSpec {
  return {
    inputSchema: MERGE_PR_INPUT_JSON_SCHEMA,
    outputSchema: MERGE_PR_OUTPUT_JSON_SCHEMA,
    outcomes: MERGE_PR_OUTCOMES,

    async execute(
      rawInput: JsonObject,
      ctx: IntegrationContext,
    ): Promise<IntegrationStepExecuteResult> {
      const input = MergePrInputSchema.parse(rawInput);
      const parsedRepo = parseGitHubRepo(input.repo);
      if (parsedRepo === undefined) {
        throw new Error(`invalid GitHub repository "${input.repo}"`);
      }
      const target = await resolveGitHubConnectionTarget(
        input.connection,
        parsedRepo.owner,
        parsedRepo.repo,
        ctx,
      );

      const pr = await client.getPullRequest({ ...target, prNumber: input.pr_number });
      if (pr.headSha !== input.expected_head_sha) {
        const output: MergePrOutput = {
          actual_head_sha: pr.headSha,
          reason: `PR #${String(input.pr_number)} head moved from ${input.expected_head_sha} to ${pr.headSha}`,
        };
        return { status: "completed", outcome: "head_moved", output };
      }

      if (pr.merged) {
        const output: MergePrOutput =
          typeof pr.mergeCommitSha === "string" && pr.mergeCommitSha.length > 0
            ? { merged_sha: pr.mergeCommitSha }
            : {};
        return { status: "completed", outcome: "merged", output };
      }

      if (pr.state !== "open") {
        const output: MergePrOutput = {
          actual_head_sha: pr.headSha,
          reason: `PR #${String(input.pr_number)} is closed`,
        };
        return { status: "completed", outcome: "conflict", output };
      }

      const mergeableState = (pr.mergeableState || "unknown").toLowerCase();
      if (pr.mergeable === false || mergeableState === "dirty") {
        const output: MergePrOutput = {
          actual_head_sha: pr.headSha,
          reason: `PR #${String(input.pr_number)} is not mergeable (${mergeableState})`,
        };
        return { status: "completed", outcome: "conflict", output };
      }

      const mergeResult = await client.mergePullRequest({
        ...target,
        prNumber: input.pr_number,
        expectedHeadSha: input.expected_head_sha,
        method: input.method,
      });

      if (mergeResult.status === "head_moved") {
        const actualHeadSha = await readLatestHeadSha(client, target, input.pr_number);
        const output: MergePrOutput = {
          ...(actualHeadSha === undefined ? {} : { actual_head_sha: actualHeadSha }),
          reason: mergeResult.reason,
        };
        return { status: "completed", outcome: "head_moved", output };
      }

      if (mergeResult.status === "conflict") {
        const output: MergePrOutput = {
          actual_head_sha: pr.headSha,
          reason: mergeResult.reason,
        };
        return { status: "completed", outcome: "conflict", output };
      }

      if (input.delete_branch === true && isSameRepoHeadBranch(pr, parsedRepo.fullName)) {
        try {
          await client.deleteBranch({ ...target, branch: pr.headRef });
        } catch (error) {
          ctx.log.warn("failed to delete merged pull request head branch", {
            repo: parsedRepo.fullName,
            prNumber: input.pr_number,
            branch: pr.headRef,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      const output: MergePrOutput = {
        merged_sha: mergeResult.sha,
      };
      return { status: "completed", outcome: "merged", output };
    },
  };
}

function isSameRepoHeadBranch(pr: GitHubPullRequestState, targetRepoFullName: string): boolean {
  if (pr.headRef.length === 0) return false;
  if (pr.headRepoFullName === null || pr.baseRepoFullName === null) return false;
  const normalizedTarget = targetRepoFullName.toLowerCase();
  return (
    pr.headRepoFullName.toLowerCase() === normalizedTarget &&
    pr.baseRepoFullName.toLowerCase() === normalizedTarget
  );
}

async function readLatestHeadSha(
  client: GitHubWorkflowApiClient,
  target: Parameters<GitHubWorkflowApiClient["getPullRequest"]>[0] extends infer T
    ? Omit<T, "prNumber">
    : never,
  prNumber: number,
): Promise<string | undefined> {
  try {
    const latest = await client.getPullRequest({ ...target, prNumber });
    return latest.headSha;
  } catch {
    return undefined;
  }
}
