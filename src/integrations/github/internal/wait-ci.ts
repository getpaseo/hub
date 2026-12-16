import type {
  IntegrationContext,
  IntegrationStepEventResult,
  IntegrationStepExecuteResult,
  IntegrationStepSpec,
  JsonObject,
  NormalizedIntegrationEvent,
} from "@getpaseo/workflows";
import {
  resolveGitHubConnectionTarget,
  type GitHubCheckRun,
  type GitHubCombinedStatus,
  type GitHubPullRequestState,
  type GitHubWorkflowApiClient,
} from "./client.js";
import {
  parseGitHubRepo,
  WAIT_CI_INPUT_JSON_SCHEMA,
  WAIT_CI_OUTPUT_JSON_SCHEMA,
  WaitCiInputSchema,
  type FailedCheckSummary,
  type WaitCiInput,
  type WaitCiOutput,
} from "./schemas.js";
import { buildWaitCiKey, matchesWaitCiEvent } from "./webhook-match.js";

export const WAIT_CI_OUTCOMES = ["green", "red", "dirty_or_behind", "timeout"] as const;

const FAILING_CHECK_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "cancelled",
  "action_required",
  "startup_failure",
]);

const PASSING_CHECK_CONCLUSIONS = new Set(["success", "neutral", "skipped", "stale"]);

const GREEN_ELIGIBLE_MERGEABLE_STATES = new Set(["clean", "has_hooks", "unstable", "blocked"]);

const MAX_FAILURE_SUMMARY_ITEMS = 10;

type CiEvaluationResult =
  | { readonly status: "pending" }
  | {
      readonly status: "completed";
      readonly outcome: "green" | "red" | "dirty_or_behind";
      readonly output: WaitCiOutput;
    };

export function createWaitCiStep(client: GitHubWorkflowApiClient): IntegrationStepSpec {
  const evaluate = async (
    parsedInput: WaitCiInput,
    ctx: IntegrationContext,
  ): Promise<CiEvaluationResult> => {
    const parsedRepo = parseGitHubRepo(parsedInput.repo);
    if (parsedRepo === undefined) {
      throw new Error(`invalid GitHub repository "${parsedInput.repo}"`);
    }
    const target = await resolveGitHubConnectionTarget(
      parsedInput.connection,
      parsedRepo.owner,
      parsedRepo.repo,
      ctx,
    );
    const pr = await client.getPullRequest({ ...target, prNumber: parsedInput.pr_number });
    if (pr.state !== "open") {
      const reason = pr.merged
        ? `Pull request #${String(pr.number)} was already merged`
        : `Pull request #${String(pr.number)} is closed`;
      return {
        status: "completed",
        outcome: "red",
        output: {
          head_sha: pr.headSha,
          mergeable_state: pr.merged ? "merged" : "closed",
          failed_checks: [],
          failure_summary: reason,
        },
      };
    }
    if (pr.headSha !== parsedInput.head_sha) {
      return {
        status: "completed",
        outcome: "dirty_or_behind",
        output: {
          head_sha: pr.headSha,
          mergeable_state: "head_moved",
          failed_checks: [],
          failure_summary: `Pull request #${String(pr.number)} head moved from expected ${parsedInput.head_sha} to ${pr.headSha}`,
        },
      };
    }
    const [checkRuns, combinedStatus] = await Promise.all([
      client.listCheckRuns({ ...target, ref: parsedInput.head_sha }),
      client.getCombinedStatus({ ...target, ref: parsedInput.head_sha }),
    ]);
    return evaluatePullRequestCi(pr, parsedInput.head_sha, checkRuns, combinedStatus);
  };

  return {
    inputSchema: WAIT_CI_INPUT_JSON_SCHEMA,
    outputSchema: WAIT_CI_OUTPUT_JSON_SCHEMA,
    outcomes: WAIT_CI_OUTCOMES,

    async execute(
      rawInput: JsonObject,
      ctx: IntegrationContext,
    ): Promise<IntegrationStepExecuteResult> {
      const input = WaitCiInputSchema.parse(rawInput);
      const evaluation = await evaluate(input, ctx);
      if (evaluation.status === "completed") {
        return {
          status: "completed",
          outcome: evaluation.outcome,
          output: evaluation.output,
        };
      }
      return {
        status: "suspended",
        waitKey: buildWaitCiKey(input.repo, input.pr_number),
      };
    },

    async onEvent(
      event: NormalizedIntegrationEvent,
      rawInput: JsonObject,
      ctx: IntegrationContext,
    ): Promise<IntegrationStepEventResult> {
      if (!matchesWaitCiEvent(event, rawInput)) {
        return { status: "still_waiting" };
      }
      const input = WaitCiInputSchema.parse(rawInput);
      const evaluation = await evaluate(input, ctx);
      if (evaluation.status === "completed") {
        return {
          status: "completed",
          outcome: evaluation.outcome,
          output: evaluation.output,
        };
      }
      return { status: "still_waiting" };
    },
  };
}

export function evaluatePullRequestCi(
  pr: GitHubPullRequestState,
  expectedHeadSha: string,
  checkRuns: readonly GitHubCheckRun[],
  combinedStatus: GitHubCombinedStatus,
): CiEvaluationResult {
  const headSha = expectedHeadSha;
  const mergeableState = (pr.mergeableState || "unknown").toLowerCase();
  const latestRuns = deduplicateCheckRuns(checkRuns);
  const failedChecks = collectFailedChecks(latestRuns, combinedStatus);

  if (pr.state !== "open") {
    const reason = pr.merged
      ? `Pull request #${String(pr.number)} was already merged`
      : `Pull request #${String(pr.number)} is closed`;
    return {
      status: "completed",
      outcome: "red",
      output: {
        head_sha: pr.headSha,
        mergeable_state: pr.merged ? "merged" : "closed",
        failed_checks: failedChecks,
        failure_summary: reason,
      },
    };
  }

  if (
    mergeableState === "dirty" ||
    mergeableState === "behind" ||
    (pr.mergeable === false && mergeableState !== "unknown")
  ) {
    const failureSummary =
      failedChecks.length > 0
        ? formatFailureSummary(headSha, failedChecks)
        : `Pull request #${String(pr.number)} is ${mergeableState} and requires rebase or conflict resolution`;
    return {
      status: "completed",
      outcome: "dirty_or_behind",
      output: {
        head_sha: headSha,
        mergeable_state: mergeableState,
        failed_checks: failedChecks,
        failure_summary: failureSummary,
      },
    };
  }

  if (failedChecks.length > 0) {
    return {
      status: "completed",
      outcome: "red",
      output: {
        head_sha: headSha,
        mergeable_state: mergeableState,
        failed_checks: failedChecks,
        failure_summary: formatFailureSummary(headSha, failedChecks),
      },
    };
  }

  const hasPendingCheckRuns = latestRuns.some((run) => run.status !== "completed");
  const hasPendingCommitStatuses = combinedStatus.statuses.some(
    (status) => status.state === "pending",
  );
  const hasAnyCheck = latestRuns.length > 0 || combinedStatus.statuses.length > 0;
  if (hasPendingCheckRuns || hasPendingCommitStatuses || !hasAnyCheck) {
    return { status: "pending" };
  }

  // GitHub computes mergeability asynchronously and reports "unknown" / mergeable=null while
  // computing. Treat that transient state as pending rather than dirty_or_behind or green.
  if (mergeableState === "unknown" || pr.mergeable === null) {
    return { status: "pending" };
  }

  // Judge clean / has_hooks / unstable / blocked by CI checks & statuses on expectedHeadSha
  // (e.g. a PR awaiting required review is "blocked" even when all CI checks are green).
  if (GREEN_ELIGIBLE_MERGEABLE_STATES.has(mergeableState)) {
    return {
      status: "completed",
      outcome: "green",
      output: {
        head_sha: headSha,
        mergeable_state: mergeableState,
        failed_checks: [],
      },
    };
  }

  // States like "draft" remain pending until ready.
  return { status: "pending" };
}

function deduplicateCheckRuns(checkRuns: readonly GitHubCheckRun[]): readonly GitHubCheckRun[] {
  const byAppAndName = new Map<string, GitHubCheckRun>();
  for (const run of checkRuns) {
    const key = `${run.appId === undefined ? "" : String(run.appId)}:${run.name}`;
    const existing = byAppAndName.get(key);
    if (existing === undefined) {
      byAppAndName.set(key, run);
      continue;
    }
    if (existing.id === undefined || run.id === undefined || run.id >= existing.id) {
      byAppAndName.set(key, run);
    }
  }
  return Array.from(byAppAndName.values());
}

function collectFailedChecks(
  checkRuns: readonly GitHubCheckRun[],
  combinedStatus: GitHubCombinedStatus,
): FailedCheckSummary[] {
  const failed: FailedCheckSummary[] = [];
  for (const run of checkRuns) {
    if (run.status !== "completed") continue;
    const conclusion = (run.conclusion ?? "failure").toLowerCase();
    if (FAILING_CHECK_CONCLUSIONS.has(conclusion) || !PASSING_CHECK_CONCLUSIONS.has(conclusion)) {
      failed.push({
        name: run.name,
        conclusion,
        ...(run.htmlUrl === undefined ? {} : { url: run.htmlUrl }),
      });
    }
  }
  for (const status of combinedStatus.statuses) {
    const state = status.state.toLowerCase();
    if (state === "failure" || state === "error") {
      failed.push({
        name: status.context,
        conclusion: state,
        ...(status.targetUrl === undefined ? {} : { url: status.targetUrl }),
      });
    }
  }
  if (
    failed.length === 0 &&
    combinedStatus.statuses.length === 0 &&
    (combinedStatus.state === "failure" || combinedStatus.state === "error")
  ) {
    failed.push({ name: "commit-status", conclusion: combinedStatus.state });
  }
  return failed;
}

function formatFailureSummary(
  headSha: string,
  failedChecks: readonly FailedCheckSummary[],
): string {
  const shortSha = headSha.slice(0, 7);
  const shown = failedChecks.slice(0, MAX_FAILURE_SUMMARY_ITEMS).map((check) => {
    const suffix = check.url === undefined ? "" : ` (${check.url})`;
    return `${check.name}: ${check.conclusion}${suffix}`;
  });
  const remainder = failedChecks.length - shown.length;
  const tail = remainder > 0 ? `, +${String(remainder)} more` : "";
  const noun = failedChecks.length === 1 ? "check" : "checks";
  return `${String(failedChecks.length)} ${noun} failed on ${shortSha}: ${shown.join("; ")}${tail}`;
}
