import type {
  IntegrationContext,
  IntegrationStepExecuteResult,
  IntegrationStepSpec,
  JsonObject,
} from "@getpaseo/workflows";
import {
  readHttpStatus,
  resolveGitHubConnectionTarget,
  type GitHubWorkflowApiClient,
} from "./client.js";
import {
  GET_PR_INPUT_JSON_SCHEMA,
  GET_PR_OUTPUT_JSON_SCHEMA,
  GetPrInputSchema,
  parseGitHubRepo,
  type GetPrOutput,
} from "./schemas.js";

export const GET_PR_OUTCOMES = ["found", "not_found"] as const;

export function createGetPrStep(client: GitHubWorkflowApiClient): IntegrationStepSpec {
  return {
    inputSchema: GET_PR_INPUT_JSON_SCHEMA,
    outputSchema: GET_PR_OUTPUT_JSON_SCHEMA,
    outcomes: GET_PR_OUTCOMES,

    async execute(
      rawInput: JsonObject,
      ctx: IntegrationContext,
    ): Promise<IntegrationStepExecuteResult> {
      const input = GetPrInputSchema.parse(rawInput);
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

      let pr;
      try {
        pr = await client.getPullRequest({ ...target, prNumber: input.pr_number });
      } catch (error) {
        if (readHttpStatus(error) === 404) {
          return { status: "completed", outcome: "not_found", output: {} };
        }
        throw error;
      }

      const output: GetPrOutput = {
        pr_number: pr.number,
        head_sha: pr.headSha,
        state: pr.state,
        draft: pr.draft === true,
        mergeable: pr.mergeable,
        mergeable_state: pr.mergeableState || "unknown",
        base_ref: pr.baseRef,
        head_ref: pr.headRef,
      };
      return { status: "completed", outcome: "found", output };
    },
  };
}
