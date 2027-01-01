import type {
  HubIntegrationStepSpec,
  HubWorkflowIntegration,
} from "../../workflows/integration-contract.js";
import {
  createOctokitGitHubWorkflowApiClient,
  GitHubPullRequestNotFoundError,
  type GitHubApiCallTarget,
  type GitHubCheckRun,
  type GitHubCombinedStatus,
  type GitHubCommitStatus,
  type GitHubMergePullRequestResult,
  type GitHubPullRequestState,
  type GitHubWorkflowApiClient,
} from "./internal/client.js";
import {
  createGitHubAuthSlot,
  GitHubAuthGrantSchema,
  type GitHubWorkflowCredentials,
} from "./internal/auth.js";
import { createGetPrStep } from "./internal/get-pr.js";
import { createMergePrStep } from "./internal/merge-pr.js";
import {
  validateGitHubIntegrationStep,
  type FailedCheckSummary,
  type GetPrFoundOutput,
  type GetPrOutput,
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
  GitHubAuthGrantSchema,
  GitHubPullRequestNotFoundError,
  isGitHubWaitSignalSource,
  validateGitHubIntegrationStep,
};

export type {
  FailedCheckSummary,
  GetPrFoundOutput,
  GetPrOutput,
  GitHubApiCallTarget,
  GitHubCheckRun,
  GitHubCombinedStatus,
  GitHubCommitStatus,
  GitHubMergeMethod,
  GitHubMergePullRequestResult,
  GitHubPullRequestState,
  GitHubStepValidationIssue,
  GitHubWorkflowApiClient,
  GitHubWorkflowCredentials,
  MergePrOutput,
  ValidatedGitHubStepConnection,
  WaitCiOutput,
};

export interface CreateGitHubWorkflowIntegrationOptions {
  readonly client: GitHubWorkflowApiClient;
  /** Without it the integration has no `auth.github` slot. */
  readonly credentials?: GitHubWorkflowCredentials;
}

const UNCONFIGURED_CLIENT: GitHubWorkflowApiClient = {
  getPullRequest: rejectUnconfigured,
  listCheckRuns: rejectUnconfigured,
  getCombinedStatus: rejectUnconfigured,
  mergePullRequest: rejectUnconfigured,
  deleteBranch: rejectUnconfigured,
};

function rejectUnconfigured(): Promise<never> {
  return Promise.reject(new Error("GitHub is not configured on this Hub"));
}

/**
 * The integration as deploy validation reads it: the same steps and outcomes, on a Hub with or
 * without GitHub configured. Its steps cannot run.
 */
export function describeGitHubWorkflowIntegration(): HubWorkflowIntegration {
  return createGitHubWorkflowIntegration({ client: UNCONFIGURED_CLIENT });
}

/**
 * First-party GitHub workflow integration implementing `@getpaseo/workflows`'s
 * `WorkflowIntegration` contract (`github.wait_ci`, `github.merge_pr`, and `github.get_pr`).
 * Receives only the narrow injected API client and token leases — never a DB handle.
 */
export function createGitHubWorkflowIntegration(
  options: CreateGitHubWorkflowIntegrationOptions,
): HubWorkflowIntegration {
  const waitCiStep: HubIntegrationStepSpec = {
    ...createWaitCiStep(options.client),
    matchesWaitEvent: matchesWaitCiEvent,
    coalesceSignals: true,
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
      get_pr: createGetPrStep(options.client),
    },
    ...(options.credentials === undefined
      ? {}
      : { auth: createGitHubAuthSlot(options.credentials) }),
  };
}
