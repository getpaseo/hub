import type {
  HubIntegrationStepSpec,
  HubWorkflowIntegration,
} from "../../workflows/integration-contract.js";
import {
  createOctokitGitHubWorkflowApiClient,
  type GitHubApiCallTarget,
  type GitHubCheckRun,
  type GitHubCombinedStatus,
  type GitHubCommitStatus,
  type GitHubMergePullRequestResult,
  type GitHubPullRequestState,
  type GitHubWorkflowApiClient,
} from "./internal/client.js";
import { createMergePrStep } from "./internal/merge-pr.js";
import {
  validateGitHubIntegrationStep,
  type FailedCheckSummary,
  type GitHubMergeMethod,
  type GitHubStepValidationIssue,
  type MergePrOutput,
  type ValidatedGitHubStepConnection,
  type WaitCiOutput,
} from "./internal/schemas.js";
import { createWaitCiStep } from "./internal/wait-ci.js";
import {
  DEFAULT_GITHUB_WAIT_CI_POLL_INTERVAL_MS,
  GITHUB_WAIT_CI_POLL_EVENT,
  isGitHubWaitSignalSource,
  matchesWaitCiEvent,
} from "./internal/webhook-match.js";

export const GITHUB_WORKFLOW_INTEGRATION_ID = "github";

export {
  createOctokitGitHubWorkflowApiClient,
  isGitHubWaitSignalSource,
  validateGitHubIntegrationStep,
};

export type {
  FailedCheckSummary,
  GitHubApiCallTarget,
  GitHubCheckRun,
  GitHubCombinedStatus,
  GitHubCommitStatus,
  GitHubMergeMethod,
  GitHubMergePullRequestResult,
  GitHubPullRequestState,
  GitHubStepValidationIssue,
  GitHubWorkflowApiClient,
  MergePrOutput,
  ValidatedGitHubStepConnection,
  WaitCiOutput,
};

export interface CreateGitHubWorkflowIntegrationOptions {
  readonly client: GitHubWorkflowApiClient;
}

/**
 * First-party GitHub workflow integration implementing `@getpaseo/workflows`'s
 * `WorkflowIntegration` contract (`github.wait_ci` and `github.merge_pr`).
 * Receives only a narrow injected `GitHubWorkflowApiClient` — never a DB handle.
 */
export function createGitHubWorkflowIntegration(
  options: CreateGitHubWorkflowIntegrationOptions,
): HubWorkflowIntegration {
  const waitCiStep: HubIntegrationStepSpec = {
    ...createWaitCiStep(options.client),
    matchesWaitEvent: matchesWaitCiEvent,
    waitPoll: {
      defaultIntervalMs: DEFAULT_GITHUB_WAIT_CI_POLL_INTERVAL_MS,
      buildEvent: ({ attemptId, waitKey, waitInput, now }) => ({
        id: `poll:${attemptId}:${String(now.getTime())}`,
        type: GITHUB_WAIT_CI_POLL_EVENT,
        payload: {
          waitKey,
          ...(typeof waitInput["repo"] === "string" ? { repo: waitInput["repo"] } : {}),
          ...(waitInput["pr_number"] !== undefined ? { pr_number: waitInput["pr_number"] } : {}),
        },
        occurredAt: now,
      }),
    },
  };

  return {
    id: GITHUB_WORKFLOW_INTEGRATION_ID,
    acceptsSignalSource: isGitHubWaitSignalSource,
    steps: {
      wait_ci: waitCiStep,
      merge_pr: createMergePrStep(options.client),
    },
  };
}
