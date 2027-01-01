import type { IntegrationContext } from "@getpaseo/workflows";
import { z } from "zod";
import type { GitHubAuth } from "../../../auth/github.js";
import { parseGitHubRepo, type GitHubMergeMethod, type ParsedGitHubRepo } from "./schemas.js";

export class GitHubPullRequestNotFoundError extends Error {
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;

  constructor(owner: string, repo: string, prNumber: number) {
    super(`Pull request #${String(prNumber)} not found in ${owner}/${repo}`);
    this.name = "GitHubPullRequestNotFoundError";
    this.owner = owner;
    this.repo = repo;
    this.prNumber = prNumber;
  }
}

export interface GitHubPullRequestState {
  readonly number: number;
  readonly state: "open" | "closed";
  readonly merged: boolean;
  readonly mergeCommitSha?: string | null;
  readonly draft?: boolean;
  readonly headSha: string;
  readonly headRef: string;
  readonly baseRef: string;
  readonly headRepoFullName: string | null;
  readonly baseRepoFullName: string | null;
  readonly mergeable: boolean | null;
  readonly mergeableState: string;
}

export interface GitHubCheckRun {
  readonly id?: number;
  readonly appId?: number;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly htmlUrl?: string;
}

export interface GitHubCommitStatus {
  readonly context: string;
  readonly state: string;
  readonly targetUrl?: string;
}

export interface GitHubCombinedStatus {
  readonly state: string;
  readonly statuses: readonly GitHubCommitStatus[];
}

export type GitHubMergePullRequestResult =
  | { readonly status: "merged"; readonly sha: string }
  | { readonly status: "head_moved"; readonly reason: string }
  | { readonly status: "conflict"; readonly reason: string };

export interface GitHubApiCallTarget {
  readonly scopeId: string;
  readonly connection: string;
  readonly installationId?: number;
  readonly owner: string;
  readonly repo: string;
}

/** Narrow GitHub API capability injected into workflow integration steps (never a DB handle). */
export interface GitHubWorkflowApiClient {
  getPullRequest(
    input: GitHubApiCallTarget & { readonly prNumber: number },
  ): Promise<GitHubPullRequestState>;

  listCheckRuns(
    input: GitHubApiCallTarget & { readonly ref: string },
  ): Promise<readonly GitHubCheckRun[]>;

  getCombinedStatus(
    input: GitHubApiCallTarget & { readonly ref: string },
  ): Promise<GitHubCombinedStatus>;

  mergePullRequest(
    input: GitHubApiCallTarget & {
      readonly prNumber: number;
      readonly expectedHeadSha: string;
      readonly method: GitHubMergeMethod;
    },
  ): Promise<GitHubMergePullRequestResult>;

  deleteBranch(input: GitHubApiCallTarget & { readonly branch: string }): Promise<void>;
}

const PullRequestApiSchema = z
  .object({
    number: z.number().int().positive(),
    state: z.enum(["open", "closed"]),
    merged: z.boolean().optional(),
    merge_commit_sha: z.string().nullable().optional(),
    draft: z.boolean().optional(),
    mergeable: z.boolean().nullable().optional(),
    mergeable_state: z.string().nullable().optional(),
    head: z
      .object({
        sha: z.string().min(1),
        ref: z.string(),
        repo: z
          .object({
            full_name: z.string(),
          })
          .passthrough()
          .nullable()
          .optional(),
      })
      .passthrough(),
    base: z
      .object({
        ref: z.string(),
        repo: z
          .object({
            full_name: z.string(),
          })
          .passthrough()
          .nullable()
          .optional(),
      })
      .passthrough(),
  })
  .passthrough();

const CheckRunsResponseSchema = z
  .object({
    total_count: z.number().int().nonnegative().optional(),
    check_runs: z.array(
      z
        .object({
          id: z.number().int().positive().optional(),
          app: z
            .object({
              id: z.number().int().positive(),
            })
            .passthrough()
            .nullable()
            .optional(),
          name: z.string(),
          status: z.string(),
          conclusion: z.string().nullable().optional(),
          html_url: z.string().nullable().optional(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

const CombinedStatusResponseSchema = z
  .object({
    state: z.string(),
    total_count: z.number().int().nonnegative().optional(),
    statuses: z.array(
      z
        .object({
          context: z.string(),
          state: z.string(),
          target_url: z.string().nullable().optional(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

const MergeResponseSchema = z
  .object({
    sha: z.string().min(1),
    merged: z.boolean().optional(),
    message: z.string().optional(),
  })
  .passthrough();

const CHECK_RUNS_PAGE_SIZE = 100;
const MAX_CHECK_RUNS_PAGES = 10;

export function createOctokitGitHubWorkflowApiClient(input: {
  readonly appAuth: Pick<GitHubAuth, "createInstallationOctokit">;
}): GitHubWorkflowApiClient {
  const octokitFor = async (target: GitHubApiCallTarget) => {
    if (target.installationId === undefined) {
      throw new Error(
        `github connection "${target.connection}" is missing an installationId for API calls`,
      );
    }
    return input.appAuth.createInstallationOctokit(target.installationId);
  };

  return {
    async getPullRequest(req) {
      const octokit = await octokitFor(req);
      let response;
      try {
        response = await octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
          owner: req.owner,
          repo: req.repo,
          pull_number: req.prNumber,
        });
      } catch (error) {
        if (readHttpStatus(error) === 404) {
          throw new GitHubPullRequestNotFoundError(req.owner, req.repo, req.prNumber);
        }
        throw error;
      }
      const pr = PullRequestApiSchema.parse(response.data);
      return {
        number: pr.number,
        state: pr.state,
        merged: pr.merged === true,
        ...(pr.merge_commit_sha === undefined ? {} : { mergeCommitSha: pr.merge_commit_sha }),
        ...(pr.draft === undefined ? {} : { draft: pr.draft }),
        headSha: pr.head.sha,
        headRef: pr.head.ref,
        baseRef: pr.base.ref,
        headRepoFullName: pr.head.repo?.full_name ?? null,
        baseRepoFullName: pr.base.repo?.full_name ?? null,
        mergeable: pr.mergeable ?? null,
        mergeableState: pr.mergeable_state ?? "unknown",
      };
    },

    async listCheckRuns(req) {
      const octokit = await octokitFor(req);
      const runs: GitHubCheckRun[] = [];
      for (let page = 1; page <= MAX_CHECK_RUNS_PAGES; page += 1) {
        const response = await octokit.request(
          "GET /repos/{owner}/{repo}/commits/{ref}/check-runs",
          {
            owner: req.owner,
            repo: req.repo,
            ref: req.ref,
            per_page: CHECK_RUNS_PAGE_SIZE,
            page,
          },
        );
        const parsed = CheckRunsResponseSchema.parse(response.data);
        for (const run of parsed.check_runs) {
          runs.push({
            ...(run.id === undefined ? {} : { id: run.id }),
            ...(run.app?.id === undefined ? {} : { appId: run.app.id }),
            name: run.name,
            status: run.status,
            conclusion: run.conclusion ?? null,
            ...(run.html_url === undefined || run.html_url === null
              ? {}
              : { htmlUrl: run.html_url }),
          });
        }
        const total = parsed.total_count ?? runs.length;
        if (parsed.check_runs.length < CHECK_RUNS_PAGE_SIZE || runs.length >= total) {
          break;
        }
      }
      return runs;
    },

    async getCombinedStatus(req) {
      const octokit = await octokitFor(req);
      let combinedState = "pending";
      const statuses: GitHubCommitStatus[] = [];
      for (let page = 1; page <= MAX_CHECK_RUNS_PAGES; page += 1) {
        const response = await octokit.request("GET /repos/{owner}/{repo}/commits/{ref}/status", {
          owner: req.owner,
          repo: req.repo,
          ref: req.ref,
          per_page: CHECK_RUNS_PAGE_SIZE,
          page,
        });
        const parsed = CombinedStatusResponseSchema.parse(response.data);
        if (page === 1) {
          combinedState = parsed.state;
        }
        for (const status of parsed.statuses) {
          statuses.push(
            status.target_url === undefined || status.target_url === null
              ? { context: status.context, state: status.state }
              : { context: status.context, state: status.state, targetUrl: status.target_url },
          );
        }
        const total = parsed.total_count ?? statuses.length;
        if (parsed.statuses.length < CHECK_RUNS_PAGE_SIZE || statuses.length >= total) {
          break;
        }
      }
      return {
        state: combinedState,
        statuses,
      };
    },

    async mergePullRequest(req) {
      const octokit = await octokitFor(req);
      try {
        const response = await octokit.request(
          "PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge",
          {
            owner: req.owner,
            repo: req.repo,
            pull_number: req.prNumber,
            sha: req.expectedHeadSha,
            merge_method: req.method,
            // Octokit's retry plugin retries 405/409 by default; merge responses 405/409 are terminal.
            request: { retries: 0 },
          },
        );
        const parsed = MergeResponseSchema.parse(response.data);
        return { status: "merged", sha: parsed.sha };
      } catch (error) {
        const status = readHttpStatus(error);
        const message = readGitHubErrorMessage(error);
        if (status === 409) {
          return {
            status: "head_moved",
            reason: message ?? "Head branch was modified before merge",
          };
        }
        if (status === 405 || status === 422) {
          return {
            status: "conflict",
            reason: message ?? "Pull request is not mergeable",
          };
        }
        throw error;
      }
    },

    async deleteBranch(req) {
      const octokit = await octokitFor(req);
      const encodedBranch = req.branch
        .split("/")
        .map((segment) => encodeURIComponent(segment))
        .join("/");
      try {
        await octokit.request(`DELETE /repos/{owner}/{repo}/git/refs/heads/${encodedBranch}`, {
          owner: req.owner,
          repo: req.repo,
        });
      } catch (error) {
        const status = readHttpStatus(error);
        if (status === 404 || status === 422) {
          return;
        }
        throw error;
      }
    },
  };
}

export async function resolveGitHubConnectionTarget(
  connectionName: string,
  owner: string,
  repo: string,
  ctx: IntegrationContext,
): Promise<GitHubApiCallTarget> {
  const record = await ctx.connections.get(connectionName);
  if (record === undefined) {
    throw new Error(`github connection "${connectionName}" is unavailable`);
  }
  if (record.integration !== "github") {
    throw new Error(`connection "${connectionName}" is not a github connection`);
  }
  const status = record.config?.["status"];
  if (typeof status === "string" && status !== "active") {
    throw new Error(`github connection "${connectionName}" is ${status}`);
  }
  const rawInstallationId = record.config?.["installationId"];
  const installationId =
    typeof rawInstallationId === "number" && Number.isInteger(rawInstallationId)
      ? rawInstallationId
      : undefined;
  return {
    scopeId: ctx.scopeId,
    connection: record.name,
    ...(installationId === undefined ? {} : { installationId }),
    owner,
    repo,
  };
}

export async function resolveGitHubPullRequestTarget(
  input: { readonly connection: string; readonly repo: string; readonly pr_number: number },
  ctx: IntegrationContext,
): Promise<{
  readonly parsedRepo: ParsedGitHubRepo;
  readonly target: GitHubApiCallTarget;
  readonly prNumber: number;
}> {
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
  return { parsedRepo, target, prNumber: input.pr_number };
}

function readHttpStatus(error: unknown): number | undefined {
  if (error === null || typeof error !== "object") return undefined;
  const status: unknown = Reflect.get(error, "status");
  return typeof status === "number" ? status : undefined;
}

function readGitHubErrorMessage(error: unknown): string | undefined {
  if (error === null || typeof error !== "object") return undefined;
  const response: unknown = Reflect.get(error, "response");
  if (response !== null && typeof response === "object") {
    const data: unknown = Reflect.get(response, "data");
    if (data !== null && typeof data === "object") {
      const msg: unknown = Reflect.get(data, "message");
      if (typeof msg === "string" && msg.length > 0) return msg;
    }
  }
  if (error instanceof Error && error.message.length > 0) return error.message;
  return undefined;
}
