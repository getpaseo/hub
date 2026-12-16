import type { JsonObject, NormalizedIntegrationEvent } from "@getpaseo/workflows";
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
import { createMergePrStep, MERGE_PR_OUTCOMES } from "./internal/merge-pr.js";
import {
  GITHUB_MERGE_METHODS,
  GITHUB_REPO_PATTERN,
  parseGitHubRepo,
  parsePositivePrNumber,
  validateGitHubIntegrationStep,
  type FailedCheckSummary,
  type GitHubMergeMethod,
  type GitHubStepValidationIssue,
  type MergePrOutput,
  type ParsedGitHubRepo,
  type ValidatedGitHubStepConnection,
  type WaitCiOutput,
} from "./internal/schemas.js";
import { createWaitCiStep, WAIT_CI_OUTCOMES } from "./internal/wait-ci.js";
import {
  buildWaitCiKey,
  DEFAULT_GITHUB_WAIT_CI_POLL_INTERVAL_MS,
  GITHUB_WAIT_CI_POLL_EVENT,
  isGitHubWaitSignalSource,
  matchesWaitCiEvent,
} from "./internal/webhook-match.js";

export const GITHUB_WORKFLOW_INTEGRATION_ID = "github";
export const GITHUB_WORKFLOW_STEP_NAMES = ["wait_ci", "merge_pr"] as const;
export type GitHubWorkflowStepName = (typeof GITHUB_WORKFLOW_STEP_NAMES)[number];

export {
  buildWaitCiKey,
  createOctokitGitHubWorkflowApiClient,
  DEFAULT_GITHUB_WAIT_CI_POLL_INTERVAL_MS,
  GITHUB_MERGE_METHODS,
  GITHUB_REPO_PATTERN,
  GITHUB_WAIT_CI_POLL_EVENT,
  isGitHubWaitSignalSource,
  MERGE_PR_OUTCOMES,
  parseGitHubRepo,
  parsePositivePrNumber,
  validateGitHubIntegrationStep,
  WAIT_CI_OUTCOMES,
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
  ParsedGitHubRepo,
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
    steps: {
      wait_ci: waitCiStep,
      merge_pr: createMergePrStep(options.client),
    },
  };
}

export function isRegisteredGitHubWorkflowStep(
  stepName: string,
): stepName is GitHubWorkflowStepName {
  return stepName === "wait_ci" || stepName === "merge_pr";
}

/** Pure, zero-I/O check determining whether an inbound event targets a suspended GitHub wait. */
export function matchesGitHubWaitEvent(
  stepName: string,
  waitInput: JsonObject,
  event: NormalizedIntegrationEvent,
): boolean {
  if (stepName === "wait_ci") {
    return matchesWaitCiEvent(event, waitInput);
  }
  return false;
}
