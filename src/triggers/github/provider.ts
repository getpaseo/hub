import { RequestError } from "octokit";
import type { ProjectConfigurationStore } from "../../configuration/store.js";
import { UpstreamFailure } from "../../failures/index.js";
import type { JsonValue } from "../../config/compiler.js";
import {
  type TriggerProvider,
  type TriggerProviderMatch,
  type TriggerProviderReactionState,
} from "../index.js";
import type { GitHubAuth } from "../../auth/github.js";
import {
  agentFailureNotice,
  isExecutionLimitDenial,
  missingBillingUrl,
} from "../failure-notice.js";
import type { GitHubReplyClient } from "./reply.js";
import {
  matchTriggers,
  readGitHubInvocationMessage,
  readGitHubInvocationParserMessage,
  readGitHubMention,
} from "./match.js";
import { matchesInputFilters, parseInvocation } from "../invocation.js";
import {
  IssueCommentPayloadSchema,
  IssuesPayloadSchema,
  NormalizedGitHubEventSchema,
  PullRequestPayloadSchema,
  PullRequestReviewCommentPayloadSchema,
} from "../../auth/github-events.js";
import type { NormalizedGitHubEvent } from "../../auth/github-events.js";
import { classifyGitHubEvent, GITHUB_TRIGGER_SOURCE_NAMES } from "./classification.js";

export interface GitHubReactionClient {
  /** Returns null when the installation or reaction target is unavailable (GitHub 404). */
  createReaction(input: {
    installationId: number;
    repo: string;
    subject: GitHubReactionSubject;
    content: GitHubReactionContent;
  }): Promise<GitHubCreatedReaction | null>;
  deleteReaction(input: {
    installationId: number;
    repo: string;
    subject: GitHubReactionSubject;
    reactionId: number;
  }): Promise<void>;
}

export interface GitHubCreatedReaction {
  id: number;
}

export type GitHubReactionContent =
  | "+1"
  | "-1"
  | "laugh"
  | "confused"
  | "heart"
  | "hooray"
  | "eyes";

export interface GitHubMergeData {
  github: {
    delivery_id: string;
    event_name: string;
    repository: { full_name: string };
    received_at: string;
    item: GitHubContextItem | null;
    pull_request: { draft: boolean | null; head_sha: string | null } | null;
  };
}

interface GitHubContextItem {
  type: "issue" | "pull_request";
  number: number | null;
  title: string | null;
  body: string | null;
  url: string | null;
  author: { login: string } | null;
}

export function createGitHubReactionClient(
  auth: Pick<GitHubAuth, "createInstallationOctokit">,
): GitHubReactionClient {
  return {
    async createReaction(input) {
      try {
        const [owner, repo] = splitRepo(input.repo);
        const octokit = await auth.createInstallationOctokit(input.installationId);
        if (input.subject.kind === "item") {
          const response = await octokit.request(
            "POST /repos/{owner}/{repo}/issues/{issue_number}/reactions",
            { owner, repo, issue_number: input.subject.issueNumber, content: input.content },
          );
          return { id: response.data.id };
        }
        if (input.subject.kind === "issue_comment") {
          const response = await octokit.request(
            "POST /repos/{owner}/{repo}/issues/comments/{comment_id}/reactions",
            { owner, repo, comment_id: input.subject.commentId, content: input.content },
          );
          return { id: response.data.id };
        }
        const response = await octokit.request(
          "POST /repos/{owner}/{repo}/pulls/comments/{comment_id}/reactions",
          { owner, repo, comment_id: input.subject.commentId, content: input.content },
        );
        return { id: response.data.id };
      } catch (error) {
        // GitHub also uses 404 when this installation can no longer access the target.
        // A cosmetic reaction cannot be delivered there; settle it without retrying.
        if (isUnavailableReactionTarget(error)) return null;
        throw rateLimitedOr(error);
      }
    },
    async deleteReaction(input) {
      try {
        const [owner, repo] = splitRepo(input.repo);
        const octokit = await auth.createInstallationOctokit(input.installationId);
        if (input.subject.kind === "item") {
          await octokit.request(
            "DELETE /repos/{owner}/{repo}/issues/{issue_number}/reactions/{reaction_id}",
            { owner, repo, issue_number: input.subject.issueNumber, reaction_id: input.reactionId },
          );
        } else if (input.subject.kind === "issue_comment") {
          await octokit.request(
            "DELETE /repos/{owner}/{repo}/issues/comments/{comment_id}/reactions/{reaction_id}",
            { owner, repo, comment_id: input.subject.commentId, reaction_id: input.reactionId },
          );
        } else {
          await octokit.request(
            "DELETE /repos/{owner}/{repo}/pulls/comments/{comment_id}/reactions/{reaction_id}",
            { owner, repo, comment_id: input.subject.commentId, reaction_id: input.reactionId },
          );
        }
      } catch (error) {
        if (isUnavailableReactionTarget(error)) return;
        throw rateLimitedOr(error);
      }
    },
  };
}

function isUnavailableReactionTarget(error: unknown): boolean {
  return typeof error === "object" && error !== null && Reflect.get(error, "status") === 404;
}

/**
 * GitHub answers a primary or secondary rate limit with 403 as well as 429, so the status alone
 * would read it as a permanent refusal. Octokit's throttling has already retried once by now.
 * The checks match how that plugin recognises a rate limit.
 */
function rateLimitedOr(error: unknown): unknown {
  if (!(error instanceof RequestError)) return error;
  const headers = error.response?.headers ?? {};
  const rateLimited =
    error.status === 429 ||
    (error.status === 403 &&
      (/\bsecondary rate\b/iu.test(error.message) || headers["x-ratelimit-remaining"] === "0"));
  if (!rateLimited) return error;
  return new UpstreamFailure("GitHub API rate limited", "rateLimited", {
    cause: error,
    ...retryAfter(headers),
  });
}

function retryAfter(headers: Record<string, unknown>): { retryAfterMs?: number } {
  const seconds = Number(headers["retry-after"]);
  if (Number.isFinite(seconds) && seconds > 0) return { retryAfterMs: seconds * 1_000 };
  const resetMs = Number(headers["x-ratelimit-reset"]) * 1_000 - Date.now();
  return Number.isFinite(resetMs) && resetMs > 0 ? { retryAfterMs: resetMs } : {};
}

export type GitHubReactionSubject =
  | { kind: "item"; issueNumber: number }
  | { kind: "issue_comment"; commentId: number }
  | { kind: "pull_request_review_comment"; commentId: number };

export interface GitHubTriggerContext {
  provider: "github";
  organizationId: string;
  target: { installationId: number; repository: string };
  event: GitHubMergeData;
  reactionSubject: GitHubReactionSubject | null;
}

interface GitHubReactionState {
  readonly [key: string]: JsonValue;
  readonly reactionId: number;
}

export function buildGitHubTriggerContext(
  organizationId: string,
  event: NormalizedGitHubEvent,
): GitHubTriggerContext {
  return {
    provider: "github",
    organizationId,
    target: { installationId: event.installationId, repository: event.repo },
    event: buildGitHubMergeData(event),
    reactionSubject: reactionSubjectForEvent(event),
  };
}

export function createGitHubTriggerProvider(options: {
  configurationStoreForProject: (projectId: string) => ProjectConfigurationStore;
  reactions: GitHubReactionClient;
  comments?: GitHubReplyClient;
  billingUrlForOrganization?: (organizationId: string) => Promise<string>;
}): TriggerProvider<"github", GitHubTriggerContext> {
  return {
    name: "github",
    eventNames: GITHUB_TRIGGER_SOURCE_NAMES,
    async match(externalTrigger) {
      const event = NormalizedGitHubEventSchema.parse(externalTrigger.payload);
      const stored = await options
        .configurationStoreForProject(externalTrigger.projectId)
        .getRevision(externalTrigger.configurationRevisionId);
      if (stored === undefined) return "configuration_unavailable";
      if (
        !stored.configuration.triggers.some((candidate) =>
          [externalTrigger.source, classifyGitHubEvent(event).semanticEvent].includes(candidate.on),
        )
      )
        return "no_trigger_for_source";
      const matches: TriggerProviderMatch<GitHubTriggerContext>[] = [];

      for (const match of matchTriggers(
        stored.configuration,
        event,
        externalTrigger.connectionId,
      )) {
        const compiledTrigger = stored.configuration.triggers.find(
          (candidate) => candidate.name === match.trigger.name,
        );
        if (compiledTrigger === undefined)
          throw new Error(`compiled trigger not found: ${match.trigger.name}`);
        const triggerContext = buildGitHubTriggerContext(externalTrigger.organizationId, event);
        const invocation = parseInvocation(
          readGitHubInvocationMessage(event),
          compiledTrigger.inputs,
          readGitHubMention(event, compiledTrigger.filters),
          readGitHubInvocationParserMessage(event, compiledTrigger.filters),
        );
        if (invocation.status === "accepted") {
          if (!matchesInputFilters(invocation.inputs, compiledTrigger.filters?.inputs)) continue;
        }
        if (invocation.status === "rejected") {
          matches.push({
            conversation: githubConversation(event),
            triggerName: match.trigger.name,
            triggerContext,
            outputContext: triggerContext,
            configurationRevisionId: stored.revision.id,
            hubConfig: stored.configuration,
            invocation,
          });
          continue;
        }
        matches.push({
          conversation: githubConversation(event),
          triggerName: match.trigger.name,
          triggerContext,
          outputContext: triggerContext,
          configurationRevisionId: stored.revision.id,
          hubConfig: stored.configuration,
          invocation,
        });
      }

      return matches.length === 0 ? "trigger_filters_rejected" : matches;
    },
    async materializeContext(launch) {
      return launch.triggerContext.event;
    },
    async onDispatchAccepted(triggerContext, _outputContext, reactionState) {
      const reactionTarget = readGitHubReactionTarget(triggerContext);
      if (reactionTarget === undefined) return null;
      if (githubReactionId(reactionState) !== undefined) return reactionState;
      const reaction = await options.reactions.createReaction({
        installationId: reactionTarget.target.installationId,
        repo: reactionTarget.target.repository,
        subject: reactionTarget.subject,
        content: "eyes",
      });
      return reaction === null ? null : ({ reactionId: reaction.id } satisfies GitHubReactionState);
    },
    async onAgentExecutionCompleted(triggerContext, _outputContext, _result, reactionState) {
      return reactToLifecycle(options.reactions, triggerContext, "+1", reactionState);
    },
    async onAgentExecutionFailed(triggerContext, _outputContext, reason, reactionState) {
      if (isExecutionLimitDenial(reason)) {
        const noticeTarget = readExecutionLimitNoticeTarget(triggerContext);
        if (noticeTarget === undefined) return null;
        if (options.comments === undefined) throw new Error("GitHub comment client unavailable");
        const [owner, repo] = splitRepo(noticeTarget.target.repository);
        await deletePreviousReaction(
          options.reactions,
          readGitHubReactionTarget(triggerContext),
          githubReactionId(reactionState),
        );
        await options.comments.createIssueComment({
          installationId: noticeTarget.target.installationId,
          owner,
          repo,
          issueNumber: noticeTarget.issueNumber,
          body: await agentFailureNotice(
            reason,
            noticeTarget.organizationId,
            options.billingUrlForOrganization ?? missingBillingUrl,
          ),
        });
        return null;
      }
      return reactToLifecycle(options.reactions, triggerContext, "-1", reactionState);
    },
    async onMachineTerminated(triggerContext, _reason, reactionState) {
      return reactToLifecycle(options.reactions, triggerContext, "-1", reactionState);
    },
  };
}

function buildGitHubMergeData(event: NormalizedGitHubEvent): GitHubMergeData {
  const classified = classifyGitHubEvent(event);
  return {
    github: {
      delivery_id: event.id,
      event_name: event.type,
      repository: { full_name: event.repo },
      received_at: event.createdAt,
      item: classified.item,
      pull_request:
        classified.pullRequest === null
          ? null
          : {
              draft: classified.pullRequest.draft,
              head_sha: classified.pullRequest.headSha,
            },
    },
  };
}

interface GitHubStoredReactionTarget {
  readonly target: GitHubTriggerContext["target"];
  readonly subject: GitHubReactionSubject;
}

interface GitHubStoredNoticeTarget {
  readonly target: GitHubTriggerContext["target"];
  readonly organizationId: string;
  readonly issueNumber: number;
}

async function reactToLifecycle(
  reactions: GitHubReactionClient,
  triggerContext: unknown,
  content: GitHubReactionContent,
  reactionState?: TriggerProviderReactionState,
): Promise<GitHubReactionState | null> {
  const reactionTarget = readGitHubReactionTarget(triggerContext);
  if (reactionTarget === undefined) {
    return null;
  }

  await deletePreviousReaction(reactions, reactionTarget, githubReactionId(reactionState));

  const reaction = await reactions.createReaction({
    installationId: reactionTarget.target.installationId,
    repo: reactionTarget.target.repository,
    subject: reactionTarget.subject,
    content,
  });
  return reaction === null ? null : ({ reactionId: reaction.id } satisfies GitHubReactionState);
}

async function deletePreviousReaction(
  reactions: GitHubReactionClient,
  reactionTarget: GitHubStoredReactionTarget | undefined,
  reactionId: number | undefined,
): Promise<void> {
  if (reactionTarget === undefined || reactionId === undefined) {
    return;
  }

  await reactions.deleteReaction({
    installationId: reactionTarget.target.installationId,
    repo: reactionTarget.target.repository,
    subject: reactionTarget.subject,
    reactionId,
  });
}

function readGitHubTarget(triggerContext: unknown): GitHubTriggerContext["target"] | undefined {
  if (typeof triggerContext !== "object" || triggerContext === null) {
    return undefined;
  }
  const target: unknown = Reflect.get(triggerContext, "target");
  if (typeof target !== "object" || target === null) {
    return undefined;
  }
  const installationId: unknown = Reflect.get(target, "installationId");
  const repository: unknown = Reflect.get(target, "repository");
  if (typeof installationId !== "number" || typeof repository !== "string") {
    return undefined;
  }
  return { installationId, repository };
}

function readGitHubReactionTarget(triggerContext: unknown): GitHubStoredReactionTarget | undefined {
  const target = readGitHubTarget(triggerContext);
  if (target === undefined || typeof triggerContext !== "object" || triggerContext === null) {
    return undefined;
  }
  const subject = readGitHubReactionSubject(Reflect.get(triggerContext, "reactionSubject"));
  return subject === undefined ? undefined : { target, subject };
}

function readGitHubReactionSubject(value: unknown): GitHubReactionSubject | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const kind: unknown = Reflect.get(value, "kind");
  if (kind === "item") {
    const issueNumber: unknown = Reflect.get(value, "issueNumber");
    return typeof issueNumber === "number" ? { kind, issueNumber } : undefined;
  }
  if (kind === "issue_comment" || kind === "pull_request_review_comment") {
    const commentId: unknown = Reflect.get(value, "commentId");
    return typeof commentId === "number" ? { kind, commentId } : undefined;
  }
  return undefined;
}

function readExecutionLimitNoticeTarget(
  triggerContext: unknown,
): GitHubStoredNoticeTarget | undefined {
  const target = readGitHubTarget(triggerContext);
  if (target === undefined || typeof triggerContext !== "object" || triggerContext === null) {
    return undefined;
  }
  const organizationId: unknown = Reflect.get(triggerContext, "organizationId");
  const event: unknown = Reflect.get(triggerContext, "event");
  const github: unknown =
    typeof event === "object" && event !== null ? Reflect.get(event, "github") : undefined;
  const item: unknown =
    typeof github === "object" && github !== null ? Reflect.get(github, "item") : undefined;
  const issueNumber: unknown =
    typeof item === "object" && item !== null ? Reflect.get(item, "number") : undefined;
  if (typeof organizationId !== "string" || typeof issueNumber !== "number") {
    return undefined;
  }
  return { target, organizationId, issueNumber };
}

function githubReactionId(state: TriggerProviderReactionState | undefined): number | undefined {
  if (typeof state !== "object" || state === null || Array.isArray(state)) return undefined;
  const reactionId = state["reactionId"];
  return typeof reactionId === "number" && Number.isSafeInteger(reactionId)
    ? reactionId
    : undefined;
}

function reactionSubjectForEvent(event: NormalizedGitHubEvent): GitHubReactionSubject | null {
  if (event.type === "issues") {
    const payload = IssuesPayloadSchema.parse(event.payload);
    return payload.issue?.number === undefined
      ? null
      : { kind: "item", issueNumber: payload.issue.number };
  }

  if (event.type === "pull_request") {
    const payload = PullRequestPayloadSchema.parse(event.payload);
    return payload.pull_request?.number === undefined
      ? null
      : { kind: "item", issueNumber: payload.pull_request.number };
  }

  if (event.type === "issue_comment") {
    const payload = IssueCommentPayloadSchema.parse(event.payload);
    return payload.comment?.id === undefined
      ? null
      : { kind: "issue_comment", commentId: payload.comment.id };
  }

  if (event.type === "pull_request_review_comment") {
    const payload = PullRequestReviewCommentPayloadSchema.parse(event.payload);
    return payload.comment?.id === undefined
      ? null
      : { kind: "pull_request_review_comment", commentId: payload.comment.id };
  }

  return null;
}

function splitRepo(fullName: string): [owner: string, repo: string] {
  const [owner, repo] = fullName.split("/");

  if (owner === undefined || repo === undefined || owner.length === 0 || repo.length === 0) {
    throw new Error(`invalid GitHub repo full name: ${fullName}`);
  }

  return [owner, repo];
}

function githubConversation(
  event: NormalizedGitHubEvent,
): import("../continuation.js").Conversation | null {
  const item = event.payload["pull_request"] ?? event.payload["issue"];
  if (typeof item !== "object" || item === null) return null;
  const number: unknown = Reflect.get(item, "number");
  if (typeof number !== "number") return null;
  const url: unknown = Reflect.get(item, "html_url");
  return {
    key: JSON.stringify(["github", event.repositoryId, number]),
    label: `${event.repo}#${String(number)}`,
    ...(typeof url === "string" ? { url } : {}),
  };
}
