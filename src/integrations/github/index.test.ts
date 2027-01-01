import assert from "node:assert/strict";
import { Ajv } from "ajv";
import { Octokit } from "octokit";
import { describe, it } from "vitest";
import type {
  IntegrationConnectionRecord,
  IntegrationContext,
  JsonObject,
  JsonValue,
  NormalizedIntegrationEvent,
} from "@getpaseo/workflows";
import {
  createGitHubWorkflowIntegration,
  createOctokitGitHubWorkflowApiClient,
  GitHubPullRequestNotFoundError,
  type GitHubCheckRun,
  type GitHubCombinedStatus,
  type GitHubMergePullRequestResult,
  type GitHubPullRequestState,
  type GitHubWorkflowApiClient,
} from "./index.js";
import { buildWaitCiKey, GITHUB_WAIT_CI_POLL_EVENT } from "./internal/webhook-match.js";

function createTestContext(
  connections: readonly IntegrationConnectionRecord[] = [
    {
      id: "conn-1",
      name: "getpaseo",
      integration: "github",
      config: { installationId: 42, accountLogin: "getpaseo", status: "active" },
    },
  ],
): IntegrationContext {
  const storageMap = new Map<string, JsonValue>();
  return {
    scopeId: "org-1",
    storage: {
      async get() {
        return undefined;
      },
      async set(key: string, value: JsonValue) {
        storageMap.set(key, value);
      },
      async delete(key: string) {
        storageMap.delete(key);
      },
      async list(prefix = "") {
        return Array.from(storageMap.entries())
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, value]) => ({ key, value }));
      },
      async withLock<T>(_key: string, _ttlMs: number, fn: () => Promise<T>) {
        return fn();
      },
    },
    connections: {
      async get(nameOrId: string) {
        return connections.find((item) => item.name === nameOrId || item.id === nameOrId);
      },
      async list() {
        return connections;
      },
    },
    ingest: async () => {},
    fetch: globalThis.fetch,
    log: { debug() {}, info() {}, warn() {}, error() {} },
    now: () => new Date("2026-10-01T12:00:00.000Z"),
  };
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

class FakeGitHubApiClient implements GitHubWorkflowApiClient {
  pr: Mutable<GitHubPullRequestState> = {
    number: 42,
    state: "open",
    merged: false,
    headSha: "sha-111",
    headRef: "feat/fix-issue-42",
    baseRef: "main",
    headRepoFullName: "getpaseo/paseo",
    baseRepoFullName: "getpaseo/paseo",
    mergeable: true,
    mergeableState: "clean",
  };
  checkRuns: GitHubCheckRun[] = [
    { id: 1, name: "test", status: "completed", conclusion: "success" },
  ];
  combinedStatus: GitHubCombinedStatus = { state: "pending", statuses: [] };
  mergeResult: GitHubMergePullRequestResult = { status: "merged", sha: "merge-sha-999" };
  calls: string[] = [];
  mergeCalls: Array<{ expectedHeadSha: string; method: string; prNumber: number }> = [];
  deletedBranches: Array<{ owner: string; repo: string; branch: string }> = [];
  getPullRequestError?: unknown;

  async getPullRequest(input: Parameters<GitHubWorkflowApiClient["getPullRequest"]>[0]) {
    this.calls.push(`getPullRequest:${input.owner}/${input.repo}#${String(input.prNumber)}`);
    if (this.getPullRequestError !== undefined) {
      throw this.getPullRequestError;
    }
    return { ...this.pr };
  }

  async listCheckRuns(input: Parameters<GitHubWorkflowApiClient["listCheckRuns"]>[0]) {
    this.calls.push(`listCheckRuns:${input.ref}`);
    return [...this.checkRuns];
  }

  async getCombinedStatus(input: Parameters<GitHubWorkflowApiClient["getCombinedStatus"]>[0]) {
    this.calls.push(`getCombinedStatus:${input.ref}`);
    return {
      state: this.combinedStatus.state,
      statuses: [...this.combinedStatus.statuses],
    };
  }

  async mergePullRequest(input: Parameters<GitHubWorkflowApiClient["mergePullRequest"]>[0]) {
    this.calls.push(`mergePullRequest:${input.expectedHeadSha}:${input.method}`);
    this.mergeCalls.push({
      expectedHeadSha: input.expectedHeadSha,
      method: input.method,
      prNumber: input.prNumber,
    });
    return this.mergeResult;
  }

  async deleteBranch(input: Parameters<GitHubWorkflowApiClient["deleteBranch"]>[0]) {
    this.calls.push(`deleteBranch:${input.branch}`);
    this.deletedBranches.push({ owner: input.owner, repo: input.repo, branch: input.branch });
  }
}

describe("GitHub workflow integration (github.wait_ci, github.merge_pr, github.get_pr)", () => {
  it("wait_ci returns green immediately on start() when CI already passed (even with empty legacy statuses)", async () => {
    const client = new FakeGitHubApiClient();
    const integration = createGitHubWorkflowIntegration({ client });
    const waitCi = integration.steps!["wait_ci"]!;

    const result = await waitCi.execute(
      {
        connection: "getpaseo",
        repo: "getpaseo/paseo",
        pr_number: "42",
        head_sha: "sha-111",
      },
      createTestContext(),
    );

    assert.deepEqual(result, {
      status: "completed",
      outcome: "green",
      output: {
        head_sha: "sha-111",
        mergeable_state: "clean",
        failed_checks: [],
      },
    });
  });

  it("wait_ci deduplicates re-run check runs by latest id and treats unknown mergeable_state as pending", async () => {
    const client = new FakeGitHubApiClient();
    client.pr.mergeable = null;
    client.pr.mergeableState = "unknown";
    client.checkRuns = [
      { id: 10, name: "ci", status: "completed", conclusion: "failure" },
      { id: 11, name: "ci", status: "completed", conclusion: "success" },
    ];
    const integration = createGitHubWorkflowIntegration({ client });
    const waitCi = integration.steps!["wait_ci"]!;

    const pending = await waitCi.execute(
      {
        connection: "getpaseo",
        repo: "getpaseo/paseo",
        pr_number: 42,
        head_sha: "sha-111",
      },
      createTestContext(),
    );
    assert.deepEqual(pending, {
      status: "suspended",
      waitKey: buildWaitCiKey("getpaseo/paseo", 42),
    });

    // Once GitHub finishes computing mergeability -> green.
    client.pr.mergeable = true;
    client.pr.mergeableState = "clean";
    const woken = await waitCi.onEvent!(
      {
        id: "poll-1",
        type: GITHUB_WAIT_CI_POLL_EVENT,
        payload: { waitKey: buildWaitCiKey("getpaseo/paseo", 42) },
        occurredAt: new Date("2026-10-01T12:10:00.000Z"),
      },
      {
        connection: "getpaseo",
        repo: "getpaseo/paseo",
        pr_number: 42,
        head_sha: "sha-111",
      },
      createTestContext(),
    );
    assert.equal(woken.status, "completed");
    if (woken.status === "completed") {
      assert.equal(woken.outcome, "green");
    }
  });

  it("wait_ci returns dirty_or_behind for dirty/behind and red with concise failure_summary on failed checks", async () => {
    const client = new FakeGitHubApiClient();
    client.pr.mergeable = false;
    client.pr.mergeableState = "dirty";
    const integration = createGitHubWorkflowIntegration({ client });
    const waitCi = integration.steps!["wait_ci"]!;

    const dirty = await waitCi.execute(
      {
        connection: "getpaseo",
        repo: "getpaseo/paseo",
        pr_number: 42,
        head_sha: "sha-111",
      },
      createTestContext(),
    );
    assert.equal(dirty.status, "completed");
    if (dirty.status === "completed") {
      assert.equal(dirty.outcome, "dirty_or_behind");
      assert.equal(dirty.output?.["mergeable_state"], "dirty");
    }

    client.pr.mergeable = true;
    client.pr.mergeableState = "behind";
    const behind = await waitCi.execute(
      {
        connection: "getpaseo",
        repo: "getpaseo/paseo",
        pr_number: 42,
        head_sha: "sha-111",
      },
      createTestContext(),
    );
    assert.equal(behind.status, "completed");
    if (behind.status === "completed") {
      assert.equal(behind.outcome, "dirty_or_behind");
      assert.equal(behind.output?.["mergeable_state"], "behind");
    }

    client.pr.mergeable = true;
    client.pr.mergeableState = "clean";
    client.checkRuns = [
      {
        id: 21,
        name: "unit-tests",
        status: "completed",
        conclusion: "failure",
        htmlUrl: "https://github.com/getpaseo/paseo/runs/21",
      },
    ];
    client.combinedStatus = {
      state: "failure",
      statuses: [{ context: "deploy/preview", state: "error" }],
    };
    const red = await waitCi.execute(
      {
        connection: "getpaseo",
        repo: "getpaseo/paseo",
        pr_number: 42,
        head_sha: "sha-111",
      },
      createTestContext(),
    );
    assert.equal(red.status, "completed");
    if (red.status === "completed") {
      assert.equal(red.outcome, "red");
      assert.deepEqual(red.output?.["failed_checks"], [
        {
          name: "unit-tests",
          conclusion: "failure",
          url: "https://github.com/getpaseo/paseo/runs/21",
        },
        { name: "deploy/preview", conclusion: "error" },
      ]);
      const failureSummary = red.output?.["failure_summary"];
      assert.equal(typeof failureSummary, "string");
      if (typeof failureSummary === "string") {
        assert.match(failureSummary, /2 checks failed on sha-111/u);
        assert.match(failureSummary, /unit-tests: failure/u);
      }
    }

    // PR head moved away from input.head_sha -> NEVER approve green even if new head has green CI.
    client.pr.headSha = "sha-222";
    client.pr.mergeable = true;
    client.pr.mergeableState = "clean";
    client.checkRuns = [
      { id: 25, appId: 100, name: "ci", status: "completed", conclusion: "success" },
    ];
    client.combinedStatus = { state: "success", statuses: [] };
    const headMoved = await waitCi.execute(
      {
        connection: "getpaseo",
        repo: "getpaseo/paseo",
        pr_number: 42,
        head_sha: "sha-111",
      },
      createTestContext(),
    );
    assert.equal(headMoved.status, "completed");
    if (headMoved.status === "completed") {
      assert.equal(headMoved.outcome, "dirty_or_behind");
      assert.equal(headMoved.output?.["head_sha"], "sha-222");
      assert.equal(headMoved.output?.["mergeable_state"], "head_moved");
      const summary = headMoved.output?.["failure_summary"];
      assert.equal(typeof summary, "string");
      if (typeof summary === "string") {
        assert.match(summary, /sha-111/u);
        assert.match(summary, /sha-222/u);
      }
    }

    // mergeable_state === "blocked" (e.g. awaiting required review) with green CI -> "green".
    client.pr.headSha = "sha-111";
    client.pr.draft = false;
    client.pr.mergeable = true;
    client.pr.mergeableState = "blocked";
    client.checkRuns = [
      { id: 26, appId: 100, name: "ci", status: "completed", conclusion: "success" },
    ];
    const blockedGreen = await waitCi.execute(
      {
        connection: "getpaseo",
        repo: "getpaseo/paseo",
        pr_number: 42,
        head_sha: "sha-111",
      },
      createTestContext(),
    );
    assert.equal(blockedGreen.status, "completed");
    if (blockedGreen.status === "completed") {
      assert.equal(blockedGreen.outcome, "green");
      assert.equal(blockedGreen.output?.["mergeable_state"], "blocked");
    }

    // Open draft PR on a protected branch reports mergeable_state === "blocked" with green CI
    // and must stay waiting until draft is false.
    client.pr.draft = true;
    client.pr.mergeable = true;
    client.pr.mergeableState = "blocked";
    const draftBlocked = await waitCi.execute(
      {
        connection: "getpaseo",
        repo: "getpaseo/paseo",
        pr_number: 42,
        head_sha: "sha-111",
      },
      createTestContext(),
    );
    assert.deepEqual(draftBlocked, {
      status: "suspended",
      waitKey: buildWaitCiKey("getpaseo/paseo", 42),
    });

    // Draft PR with mergeable_state === "clean" and green CI must also stay waiting.
    client.pr.mergeableState = "clean";
    const draftClean = await waitCi.execute(
      {
        connection: "getpaseo",
        repo: "getpaseo/paseo",
        pr_number: 42,
        head_sha: "sha-111",
      },
      createTestContext(),
    );
    assert.deepEqual(draftClean, {
      status: "suspended",
      waitKey: buildWaitCiKey("getpaseo/paseo", 42),
    });

    // Once marked ready for review (draft: false), a wake event resolves green.
    client.pr.draft = false;
    client.pr.mergeableState = "blocked";
    const readyGreen = await waitCi.onEvent!(
      {
        id: "poll-ready",
        type: GITHUB_WAIT_CI_POLL_EVENT,
        payload: { waitKey: buildWaitCiKey("getpaseo/paseo", 42) },
        occurredAt: new Date("2026-10-01T12:10:00.000Z"),
      },
      {
        connection: "getpaseo",
        repo: "getpaseo/paseo",
        pr_number: 42,
        head_sha: "sha-111",
      },
      createTestContext(),
    );
    assert.equal(readyGreen.status, "completed");
    if (readyGreen.status === "completed") {
      assert.equal(readyGreen.outcome, "green");
      assert.equal(readyGreen.output?.["mergeable_state"], "blocked");
    }

    // Two distinct GitHub Apps sharing the same check name ("build") must not clobber each other.
    client.pr.mergeableState = "clean";
    client.checkRuns = [
      { id: 10, appId: 100, name: "build", status: "completed", conclusion: "failure" },
      { id: 20, appId: 200, name: "build", status: "completed", conclusion: "success" },
    ];
    const multiAppRed = await waitCi.execute(
      {
        connection: "getpaseo",
        repo: "getpaseo/paseo",
        pr_number: 42,
        head_sha: "sha-111",
      },
      createTestContext(),
    );
    assert.equal(multiAppRed.status, "completed");
    if (multiAppRed.status === "completed") {
      assert.equal(multiAppRed.outcome, "red");
    }

    // A rerun by the SAME app (appId: 100, id: 30) supersedes its earlier failure -> "green".
    client.checkRuns = [
      { id: 10, appId: 100, name: "build", status: "completed", conclusion: "failure" },
      { id: 20, appId: 200, name: "build", status: "completed", conclusion: "success" },
      { id: 30, appId: 100, name: "build", status: "completed", conclusion: "success" },
    ];
    const multiAppGreen = await waitCi.execute(
      {
        connection: "getpaseo",
        repo: "getpaseo/paseo",
        pr_number: 42,
        head_sha: "sha-111",
      },
      createTestContext(),
    );
    assert.equal(multiAppGreen.status, "completed");
    if (multiAppGreen.status === "completed") {
      assert.equal(multiAppGreen.outcome, "green");
    }
  });

  it("wait_ci ignores unrelated webhooks without calling GitHub and wakes on matching check_suite, workflow_run, check_run, and pull_request synchronize", async () => {
    const client = new FakeGitHubApiClient();
    const integration = createGitHubWorkflowIntegration({ client });
    const waitCi = integration.steps!["wait_ci"]!;
    const input: JsonObject = {
      connection: "getpaseo",
      repo: "getpaseo/paseo",
      pr_number: 42,
      head_sha: "sha-111",
    };

    const ignoredEvents: NormalizedIntegrationEvent[] = [
      {
        id: "ev-other-repo",
        type: "github.check_suite",
        payload: {
          action: "completed",
          repository: { full_name: "getpaseo/hub" },
          check_suite: { head_sha: "sha-111", pull_requests: [{ number: 42 }] },
        },
        occurredAt: new Date(),
      },
      {
        id: "ev-requested",
        type: "github.check_suite",
        payload: {
          action: "requested",
          repository: { full_name: "getpaseo/paseo" },
          check_suite: { head_sha: "sha-111", pull_requests: [{ number: 42 }] },
        },
        occurredAt: new Date(),
      },
      {
        id: "ev-other-pr",
        type: "github.pull_request_synchronized",
        payload: {
          action: "synchronize",
          repository: { full_name: "getpaseo/paseo" },
          pull_request: { number: 99 },
        },
        occurredAt: new Date(),
      },
    ];

    for (const ev of ignoredEvents) {
      const res = await waitCi.onEvent!(ev, input, createTestContext());
      assert.deepEqual(res, { status: "still_waiting" });
    }
    assert.equal(client.calls.length, 0);

    const matchingEvents: NormalizedIntegrationEvent[] = [
      {
        id: "ev-check-suite",
        type: "github.check_suite",
        payload: {
          action: "completed",
          repository: { full_name: "getpaseo/paseo" },
          check_suite: { head_sha: "sha-111", pull_requests: [] },
        },
        occurredAt: new Date(),
      },
      {
        id: "ev-workflow-run",
        type: "github.workflow_run",
        payload: {
          action: "completed",
          repository: { full_name: "getpaseo/paseo" },
          workflow_run: { head_sha: "sha-other", pull_requests: [{ number: 42 }] },
        },
        occurredAt: new Date(),
      },
      {
        id: "ev-check-run",
        type: "github.check_run",
        payload: {
          action: "completed",
          repository: { full_name: "getpaseo/paseo" },
          check_run: { head_sha: "sha-111", pull_requests: [] },
        },
        occurredAt: new Date(),
      },
      {
        id: "ev-pr-sync",
        type: "github.pull_request_synchronized",
        payload: {
          action: "synchronize",
          repository: { full_name: "getpaseo/paseo" },
          pull_request: { number: 42 },
        },
        occurredAt: new Date(),
      },
    ];

    for (const ev of matchingEvents) {
      const res = await waitCi.onEvent!(ev, input, createTestContext());
      assert.equal(res.status, "completed");
      if (res.status === "completed") {
        assert.equal(res.outcome, "green");
      }
    }
  });

  it("merge_pr enforces expected_head_sha, handles 409/conflict, and only deletes same-repo branches (never forks)", async () => {
    const client = new FakeGitHubApiClient();
    const integration = createGitHubWorkflowIntegration({ client });
    const mergePr = integration.steps!["merge_pr"]!;

    // 1. Pre-check head moved -> never calls merge endpoint.
    client.pr.headSha = "sha-222";
    const moved = await mergePr.execute(
      {
        connection: "getpaseo",
        repo: "getpaseo/paseo",
        pr_number: 42,
        expected_head_sha: "sha-111",
        method: "squash",
        delete_branch: true,
      },
      createTestContext(),
    );
    assert.equal(moved.status, "completed");
    if (moved.status === "completed") {
      assert.equal(moved.outcome, "head_moved");
      assert.equal(moved.output?.["actual_head_sha"], "sha-222");
    }
    assert.equal(client.mergeCalls.length, 0);

    // 2. GitHub returns conflict -> conflict outcome, no branch deletion.
    client.pr.headSha = "sha-111";
    client.mergeResult = { status: "conflict", reason: "Pull Request is not mergeable" };
    const conflict = await mergePr.execute(
      {
        connection: "getpaseo",
        repo: "getpaseo/paseo",
        pr_number: 42,
        expected_head_sha: "sha-111",
        method: "squash",
        delete_branch: true,
      },
      createTestContext(),
    );
    assert.equal(conflict.status, "completed");
    if (conflict.status === "completed") {
      assert.equal(conflict.outcome, "conflict");
      assert.equal(conflict.output?.["reason"], "Pull Request is not mergeable");
    }
    assert.equal(client.deletedBranches.length, 0);

    // 3. Fork PR with delete_branch: true -> merges, NEVER deletes contributor's fork branch.
    client.pr.headRepoFullName = "contributor/paseo";
    client.mergeResult = { status: "merged", sha: "merged-fork-sha" };
    const forkMerged = await mergePr.execute(
      {
        connection: "getpaseo",
        repo: "getpaseo/paseo",
        pr_number: 42,
        expected_head_sha: "sha-111",
        method: "squash",
        delete_branch: true,
      },
      createTestContext(),
    );
    assert.deepEqual(forkMerged, {
      status: "completed",
      outcome: "merged",
      output: { merged_sha: "merged-fork-sha" },
    });
    assert.equal(client.deletedBranches.length, 0);

    // 4. Same-repo PR with delete_branch: true -> merges and deletes head branch.
    client.pr.headRepoFullName = "getpaseo/paseo";
    client.mergeResult = { status: "merged", sha: "merged-same-repo-sha" };
    const sameRepoMerged = await mergePr.execute(
      {
        connection: "getpaseo",
        repo: "getpaseo/paseo",
        pr_number: 42,
        expected_head_sha: "sha-111",
        method: "rebase",
        delete_branch: true,
      },
      createTestContext(),
    );
    assert.deepEqual(sameRepoMerged, {
      status: "completed",
      outcome: "merged",
      output: { merged_sha: "merged-same-repo-sha" },
    });
    assert.deepEqual(client.deletedBranches, [
      { owner: "getpaseo", repo: "paseo", branch: "feat/fix-issue-42" },
    ]);

    // Already-merged PR with matching expected_head_sha is idempotent -> returns "merged" without PUT.
    const mergeCountBefore = client.mergeCalls.length;
    client.pr.state = "closed";
    client.pr.merged = true;
    client.pr.mergeCommitSha = "already-merged-sha-777";
    client.pr.headSha = "sha-111";
    const idempotentMerged = await mergePr.execute(
      {
        connection: "getpaseo",
        repo: "getpaseo/paseo",
        pr_number: 42,
        expected_head_sha: "sha-111",
        method: "squash",
      },
      createTestContext(),
    );
    assert.deepEqual(idempotentMerged, {
      status: "completed",
      outcome: "merged",
      output: { merged_sha: "already-merged-sha-777" },
    });
    assert.equal(client.mergeCalls.length, mergeCountBefore);

    // Closed (unmerged) PR still returns "conflict".
    client.pr.merged = false;
    const closedConflict = await mergePr.execute(
      {
        connection: "getpaseo",
        repo: "getpaseo/paseo",
        pr_number: 42,
        expected_head_sha: "sha-111",
        method: "squash",
      },
      createTestContext(),
    );
    assert.equal(closedConflict.status, "completed");
    if (closedConflict.status === "completed") {
      assert.equal(closedConflict.outcome, "conflict");
    }
  });

  it("get_pr returns found with PR metadata, not_found on 404, and propagates transient errors", async () => {
    const client = new FakeGitHubApiClient();
    client.pr = {
      ...client.pr,
      number: 77,
      state: "open",
      draft: true,
      headSha: "head-sha-77",
      headRef: "feat/draft-pr",
      baseRef: "main",
      mergeable: null,
      mergeableState: "unknown",
    };
    const integration = createGitHubWorkflowIntegration({ client });
    const getPr = integration.steps!["get_pr"];
    assert.ok(getPr, "github.get_pr step must be registered");

    const found = await getPr.execute(
      {
        connection: "getpaseo",
        repo: "getpaseo/paseo",
        pr_number: "77",
      },
      createTestContext(),
    );
    const ajv = new Ajv({ allErrors: true, strict: true });
    const validateOutput = ajv.compile(getPr.outputSchema!);
    assert.deepEqual(found, {
      status: "completed",
      outcome: "found",
      output: {
        pr_number: 77,
        head_sha: "head-sha-77",
        state: "open",
        draft: true,
        mergeable: null,
        mergeable_state: "unknown",
        base_ref: "main",
        head_ref: "feat/draft-pr",
      },
    });
    assert.equal(validateOutput(found.output), true, JSON.stringify(validateOutput.errors));
    assert.equal(validateOutput({ draft: false }), false, "partial PR metadata must be rejected");

    client.getPullRequestError = new GitHubPullRequestNotFoundError("getpaseo", "paseo", 999);
    const notFound = await getPr.execute(
      {
        connection: "getpaseo",
        repo: "getpaseo/paseo",
        pr_number: 999,
      },
      createTestContext(),
    );
    assert.deepEqual(notFound, {
      status: "completed",
      outcome: "not_found",
      output: {},
    });
    assert.equal(validateOutput(notFound.output), true, JSON.stringify(validateOutput.errors));

    // A raw HTTP 404 from outside the PR GET (e.g. installation token refresh) must propagate.
    client.getPullRequestError = Object.assign(new Error("Installation not found"), {
      status: 404,
    });
    await assert.rejects(
      () =>
        getPr.execute(
          {
            connection: "getpaseo",
            repo: "getpaseo/paseo",
            pr_number: 77,
          },
          createTestContext(),
        ),
      /Installation not found/u,
    );

    client.getPullRequestError = Object.assign(new Error("Bad Gateway"), { status: 502 });
    await assert.rejects(
      () =>
        getPr.execute(
          {
            connection: "getpaseo",
            repo: "getpaseo/paseo",
            pr_number: 77,
          },
          createTestContext(),
        ),
      /Bad Gateway/u,
    );

    client.getPullRequestError = new TypeError("fetch failed");
    await assert.rejects(
      () =>
        getPr.execute(
          {
            connection: "getpaseo",
            repo: "getpaseo/paseo",
            pr_number: 77,
          },
          createTestContext(),
        ),
      /fetch failed/u,
    );
  });

  it("get_pr maps real Octokit 404 responses to not_found and extracts base_ref and draft", async () => {
    const fakeFetch: typeof fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname === "/repos/getpaseo/paseo/pulls/42" && request.method === "GET") {
        return Response.json({
          number: 42,
          state: "open",
          merged: false,
          draft: false,
          mergeable: true,
          mergeable_state: "blocked",
          head: { sha: "abc123", ref: "feat/my-branch", repo: { full_name: "getpaseo/paseo" } },
          base: { ref: "main", repo: { full_name: "getpaseo/paseo" } },
        });
      }
      return Response.json({ message: "Not Found" }, { status: 404 });
    };

    const client = createOctokitGitHubWorkflowApiClient({
      appAuth: {
        createInstallationOctokit: async () =>
          new Octokit({ auth: "test-token", request: { fetch: fakeFetch } }),
      },
    });
    const getPr = createGitHubWorkflowIntegration({ client }).steps!["get_pr"]!;

    const found = await getPr.execute(
      { connection: "getpaseo", repo: "getpaseo/paseo", pr_number: 42 },
      createTestContext(),
    );
    assert.deepEqual(found, {
      status: "completed",
      outcome: "found",
      output: {
        pr_number: 42,
        head_sha: "abc123",
        state: "open",
        draft: false,
        mergeable: true,
        mergeable_state: "blocked",
        base_ref: "main",
        head_ref: "feat/my-branch",
      },
    });

    const missing = await getPr.execute(
      { connection: "getpaseo", repo: "getpaseo/paseo", pr_number: 404 },
      createTestContext(),
    );
    assert.deepEqual(missing, {
      status: "completed",
      outcome: "not_found",
      output: {},
    });

    // When installation token minting itself fails with HTTP 404, propagate the auth failure
    // instead of routing the workflow down not_found.
    const removedInstallationClient = createOctokitGitHubWorkflowApiClient({
      appAuth: {
        createInstallationOctokit: async () => {
          throw Object.assign(new Error("Not Found"), { status: 404 });
        },
      },
    });
    const removedInstallationGetPr = createGitHubWorkflowIntegration({
      client: removedInstallationClient,
    }).steps!["get_pr"]!;
    await assert.rejects(
      () =>
        removedInstallationGetPr.execute(
          { connection: "getpaseo", repo: "getpaseo/paseo", pr_number: 42 },
          createTestContext(),
        ),
      /Not Found/u,
    );
  });

  it("Octokit API adapter maps HTTP 409/405 responses, paginates check runs, and preserves branch slashes on delete", async () => {
    const requests: Array<{ method: string; path: string; body?: unknown }> = [];
    let mergeStatus = 200;
    let deleteStatus = 204;

    const fakeFetch: typeof fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      const rawBody =
        request.method === "GET" || request.method === "DELETE" ? undefined : await request.text();
      const parsedBody: unknown = rawBody ? JSON.parse(rawBody) : undefined;
      requests.push({
        method: request.method,
        path: `${url.pathname}${url.search}`,
        body: parsedBody,
      });

      if (url.pathname === "/repos/getpaseo/paseo/pulls/42" && request.method === "GET") {
        return Response.json({
          number: 42,
          state: "open",
          merged: false,
          mergeable: true,
          mergeable_state: "clean",
          head: { sha: "abc123", ref: "feat/my-branch", repo: { full_name: "getpaseo/paseo" } },
          base: { ref: "main", repo: { full_name: "getpaseo/paseo" } },
        });
      }
      if (url.pathname === "/repos/getpaseo/paseo/commits/abc123/check-runs") {
        return Response.json({
          total_count: 1,
          check_runs: [
            {
              id: 7,
              app: { id: 15368 },
              name: "build",
              status: "completed",
              conclusion: "success",
              html_url: "https://github.com/getpaseo/paseo/runs/7",
            },
          ],
        });
      }
      if (url.pathname === "/repos/getpaseo/paseo/commits/abc123/status") {
        const page = Number(url.searchParams.get("page") ?? "1");
        if (page === 1) {
          return Response.json({
            state: "failure",
            total_count: 101,
            statuses: Array.from({ length: 100 }, (_, i) => ({
              context: `ctx-${String(i)}`,
              state: "success",
            })),
          });
        }
        return Response.json({
          state: "failure",
          total_count: 101,
          statuses: [{ context: "ctx-page-2", state: "failure", target_url: "https://ci.test/2" }],
        });
      }
      if (url.pathname === "/repos/getpaseo/paseo/pulls/42/merge" && request.method === "PUT") {
        if (mergeStatus === 200) {
          return Response.json({ sha: "merged-999", merged: true });
        }
        return Response.json({ message: `error-${String(mergeStatus)}` }, { status: mergeStatus });
      }
      if (
        url.pathname === "/repos/getpaseo/paseo/git/refs/heads/feat/my-branch" &&
        request.method === "DELETE"
      ) {
        return new Response(null, { status: deleteStatus });
      }
      return Response.json({ message: "Not Found" }, { status: 404 });
    };

    const client = createOctokitGitHubWorkflowApiClient({
      appAuth: {
        createInstallationOctokit: async () =>
          new Octokit({ auth: "test-token", request: { fetch: fakeFetch } }),
      },
    });
    const target = {
      scopeId: "org-1",
      connection: "getpaseo",
      installationId: 42,
      owner: "getpaseo",
      repo: "paseo",
    };

    const pr = await client.getPullRequest({ ...target, prNumber: 42 });
    assert.equal(pr.headSha, "abc123");
    assert.equal(pr.headRef, "feat/my-branch");
    assert.equal(pr.baseRef, "main");

    const checks = await client.listCheckRuns({ ...target, ref: "abc123" });
    assert.equal(checks.length, 1);
    assert.equal(checks[0]?.name, "build");
    assert.equal(checks[0]?.appId, 15368);

    const combined = await client.getCombinedStatus({ ...target, ref: "abc123" });
    assert.equal(combined.state, "failure");
    assert.equal(combined.statuses.length, 101);
    assert.equal(combined.statuses[100]?.context, "ctx-page-2");
    assert.equal(combined.statuses[100]?.state, "failure");

    const merged = await client.mergePullRequest({
      ...target,
      prNumber: 42,
      expectedHeadSha: "abc123",
      method: "squash",
    });
    assert.deepEqual(merged, { status: "merged", sha: "merged-999" });

    mergeStatus = 409;
    const headMoved = await client.mergePullRequest({
      ...target,
      prNumber: 42,
      expectedHeadSha: "abc123",
      method: "squash",
    });
    assert.equal(headMoved.status, "head_moved");

    mergeStatus = 405;
    const conflict = await client.mergePullRequest({
      ...target,
      prNumber: 42,
      expectedHeadSha: "abc123",
      method: "squash",
    });
    assert.equal(conflict.status, "conflict");

    await client.deleteBranch({ ...target, branch: "feat/my-branch" });
    deleteStatus = 422;
    await client.deleteBranch({ ...target, branch: "feat/my-branch" });
    assert.equal(requests.filter((req) => req.method === "PUT").length, 3);
    assert.ok(
      requests.some(
        (req) =>
          req.method === "DELETE" &&
          req.path === "/repos/getpaseo/paseo/git/refs/heads/feat/my-branch",
      ),
    );
  });
});
