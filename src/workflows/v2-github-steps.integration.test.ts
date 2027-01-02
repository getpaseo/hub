import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { ProjectConfigurationStore } from "../configuration/store.js";
import { createMemoryDatabase } from "../db/memory.js";
import { createDispatcherWithEngine } from "../dispatcher/index.js";
import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";
import { createExecutionAuthority } from "../execution-authority/index.js";
import {
  createGitHubWorkflowIntegration,
  GitHubPullRequestNotFoundError,
  type GitHubCheckRun,
  type GitHubCombinedStatus,
  type GitHubMergePullRequestResult,
  type GitHubPullRequestState,
  type GitHubWorkflowApiClient,
} from "../integrations/github/index.js";
import { ReceiptRetention } from "../receipt-retention/index.js";
import { TriggerDocumentError } from "../triggers/configuration/index.js";
import { WORKFLOW_V2_WAIT_SIGNAL_RECEIPT_REASON } from "../triggers/drop-reason.js";
import { createGitHubTriggerProvider } from "../triggers/github/provider.js";
import { connectGitHub, createWorkflowV2Fixture } from "../test-utils/workflow-v2-fixture.js";

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

class InjectableGitHubApiClient implements GitHubWorkflowApiClient {
  pr: Mutable<GitHubPullRequestState> = {
    number: 42,
    state: "open",
    merged: false,
    headSha: "sha-attempt-1",
    headRef: "feat/factory-v2-42",
    baseRef: "main",
    headRepoFullName: "getpaseo/paseo",
    baseRepoFullName: "getpaseo/paseo",
    mergeable: true,
    mergeableState: "clean",
  };
  checkRuns: GitHubCheckRun[] = [];
  combinedStatus: GitHubCombinedStatus = { state: "pending", statuses: [] };
  mergeResult: GitHubMergePullRequestResult = { status: "merged", sha: "merged-sha-final" };
  calls: string[] = [];
  mergeCalls: Array<{ expectedHeadSha: string; method: string; prNumber: number }> = [];
  deletedBranches: Array<{ owner: string; repo: string; branch: string }> = [];
  onGetPullRequest?: () => void;
  getPullRequestError?: unknown;

  private async track<T>(label: string, fn: () => Promise<T>): Promise<T> {
    this.calls.push(label);
    return fn();
  }

  getPullRequest(input: Parameters<GitHubWorkflowApiClient["getPullRequest"]>[0]) {
    return this.track(
      `getPullRequest:${input.owner}/${input.repo}#${String(input.prNumber)}`,
      async () => {
        this.onGetPullRequest?.();
        if (this.getPullRequestError !== undefined) {
          throw this.getPullRequestError;
        }
        return { ...this.pr };
      },
    );
  }

  listCheckRuns(input: Parameters<GitHubWorkflowApiClient["listCheckRuns"]>[0]) {
    return this.track(`listCheckRuns:${input.ref}`, async () => [...this.checkRuns]);
  }

  getCombinedStatus(input: Parameters<GitHubWorkflowApiClient["getCombinedStatus"]>[0]) {
    return this.track(`getCombinedStatus:${input.ref}`, async () => ({
      state: this.combinedStatus.state,
      statuses: [...this.combinedStatus.statuses],
    }));
  }

  mergePullRequest(input: Parameters<GitHubWorkflowApiClient["mergePullRequest"]>[0]) {
    return this.track(`mergePullRequest:${input.expectedHeadSha}:${input.method}`, async () => {
      this.mergeCalls.push({
        expectedHeadSha: input.expectedHeadSha,
        method: input.method,
        prNumber: input.prNumber,
      });
      return this.mergeResult;
    });
  }

  deleteBranch(input: Parameters<GitHubWorkflowApiClient["deleteBranch"]>[0]) {
    return this.track(`deleteBranch:${input.branch}`, async () => {
      this.deletedBranches.push({ owner: input.owner, repo: input.repo, branch: input.branch });
    });
  }
}

async function createGitHubV2Fixture() {
  const fixture = await createWorkflowV2Fixture();
  return { ...fixture, ...(await connectGitHub(fixture)) };
}

const FACTORY_LOOP_YAML = `version: 2
name: paseo-issue-to-pr-v2
on:
  - event: github.issue_label_added
    connection: getpaseo
    filters:
      repo: getpaseo/paseo
      label: factory-v2
      from_users: [boudra]
    next: fix
key: "issue-\${{ event.issue.number }}"
on_conflict:
  active: keep
states:
  fix:
    kind: agent
    max_loops: 3
    target:
      daemon: devbox
      cwd: /workspace/paseo
    agent:
      provider: codex
    prompt: "Fix issue #\${{ event.issue.number }}. Previous CI failure: \${{ steps.wait_ci.outputs.failure_summary ?? 'none' }}"
    on:
      ok:
        next: wait_ci
    on_max_loops_exceeded:
      finish: failed
      reason: max_loops_exceeded
  wait_ci:
    kind: github.wait_ci
    max_loops: 5
    timeout: 90m
    input:
      connection: getpaseo
      repo: getpaseo/paseo
      pr_number: "\${{ steps.fix.outputs.pr_number }}"
      head_sha: "\${{ steps.fix.outputs.head_sha }}"
    on:
      green:
        next: merge
      red:
        next: fix
      dirty_or_behind:
        next: fix
    on_timeout:
      finish: failed
      reason: ci_timeout
    on_max_loops_exceeded:
      finish: failed
      reason: ci_loops_exceeded
  merge:
    kind: github.merge_pr
    input:
      connection: getpaseo
      repo: getpaseo/paseo
      pr_number: "\${{ steps.fix.outputs.pr_number }}"
      expected_head_sha: "\${{ steps.wait_ci.outputs.head_sha }}"
      method: squash
      delete_branch: true
    on:
      merged:
        finish: success
      head_moved:
        next: wait_ci
      conflict:
        next: fix
`;

describe("Workflows v2 GitHub steps (github.wait_ci, github.merge_pr) & webhook signals (PGlite)", () => {
  it("runs full vertical factory loop: issue_label_added -> fix#1 -> suspend wait_ci (0 executions/leases) -> red check_suite -> fix#2 with failure_summary -> green check_suite -> merge_pr -> succeeded", async () => {
    const fx = await createGitHubV2Fixture();
    try {
      const validated = await fx.triggerStore.validate(FACTORY_LOOP_YAML);
      assert.equal(validated.format, "workflow_v2");
      const { trigger } = await fx.triggerStore.save({
        yaml: FACTORY_LOOP_YAML,
        userId: fx.userId,
      });
      assert.equal(trigger.format, "workflow_v2");

      const ghClient = new InjectableGitHubApiClient();
      const launched: LaunchMachineIntent[] = [];
      let currentTime = new Date("2026-10-01T12:00:00.000Z");

      const executionAuthority = createExecutionAuthority({
        database: fx.database,
        connectionsForProject: () => () => {
          throw new Error("unexpected legacy connection lookup");
        },
        isExecutionActive: async (executionId) => {
          const exec = await fx.database.findAgentExecutionById(executionId);
          return exec?.status === "spawning" || exec?.status === "running";
        },
      });

      const { handler, v2Engine } = createDispatcherWithEngine({
        database: fx.database,
        entitlements: fx.entitlements,
        executionAuthority,
        integrations: [createGitHubWorkflowIntegration({ client: ghClient })],
        dispatchableDaemonIds: () => [fx.daemonId],
        now: () => currentTime,
        dispatchLaunchMachineIntent: async (intent) => {
          launched.push(intent);
          const execution = await fx.database.findAgentExecutionByWorkflowStepRunId(
            intent.workflowStepRunId!,
          );
          return { execution };
        },
      });

      // 1. Verified github.issue_label_added webhook starts run.
      const labelPayload = {
        action: "labeled",
        repository: { id: fx.repositoryId, full_name: "getpaseo/paseo" },
        installation: { id: fx.installationId },
        sender: { id: 101, login: "boudra", type: "User" },
        label: { name: "factory-v2" },
        issue: {
          number: 55,
          title: "Fix race condition",
          body: "Details",
          html_url: "https://github.com/getpaseo/paseo/issues/55",
          user: { login: "boudra" },
          labels: [{ name: "factory-v2" }],
        },
      };
      const labelAccepted = await fx.database.acceptGitHubEvent({
        installationId: fx.installationId,
        repositoryId: fx.repositoryId,
        deliveryId: "gh-issue-label-55",
        signatureHash: "sig-issue-label-55",
        source: "github.issues",
        repo: "getpaseo/paseo",
        payload: {
          id: "gh-issue-label-55",
          type: "issues",
          repo: "getpaseo/paseo",
          repositoryId: fx.repositoryId,
          installationId: fx.installationId,
          payload: labelPayload,
          createdAt: currentTime.toISOString(),
        },
        receivedAt: currentTime,
      });
      assert.equal(labelAccepted.status, "accepted");
      await Promise.all(labelAccepted.events.map((ev) => handler(ev)));
      assert.equal(launched.length, 0);

      // Worker launches fix#1.
      await v2Engine.processAvailable();
      assert.equal(launched.length, 1);
      assert.equal(launched[0]?.prompt, "Fix issue #55. Previous CI failure: none");

      const [run] = await fx.database.findTriggerRunsByProviderEventReceiptId(
        labelAccepted.receiptId,
      );
      assert.ok(run?.outcome === "accepted" && run.workflowVersion === 2);

      const fix1Step = (await fx.database.listWorkflowStepRunsForTriggerRun(run.id))[0]!;
      assert.equal(fix1Step.stepId, "fix");
      assert.equal(fix1Step.attempt, 1);

      // 2. fix#1 completes -> wait_ci starts while checks are still in_progress -> suspends!
      ghClient.pr.headSha = "sha-attempt-1";
      ghClient.checkRuns = [{ id: 1, name: "ci-test", status: "in_progress", conclusion: null }];
      currentTime = new Date("2026-10-01T12:05:00.000Z");
      await fx.database.completeWorkflowAgentExecution({
        executionId: fix1Step.agentExecutionId!,
        executionStatus: "succeeded",
        stepStatus: "succeeded",
        result: {
          output: { pr_number: 42, head_sha: "sha-attempt-1" },
        },
        stepOutput: { pr_number: 42, head_sha: "sha-attempt-1" },
        observedAt: currentTime,
      });
      await v2Engine.processAvailable();

      // Assert suspended at wait_ci with 0 active executions and 0 active ExecutionAuthority leases!
      const waitingRun = await fx.database.findTriggerRunById(run.id);
      assert.equal(waitingRun?.outcome, "accepted");
      assert.equal(waitingRun?.status, "waiting");

      const activeExecutions = await fx.runtime.query<{ count: number }>(
        `select count(*)::int as count from agent_executions where status in ('spawning', 'running')`,
      );
      assert.equal(activeExecutions.rows[0]?.count, 0);

      const activeAuthorityLeases = await fx.database.executionAuthority.leases();
      assert.equal(activeAuthorityLeases.length, 0);

      const waitsBeforeSignal = await fx.database.workflows.listSuspendedWaits("integration");
      assert.equal(waitsBeforeSignal.length, 1);
      assert.equal(waitsBeforeSignal[0]?.stepId, "wait_ci");

      // 3. Failing check_suite webhook arrives -> ingress ONLY enqueues (zero inline API calls!).
      const callsBeforeRedWebhook = ghClient.calls.length;
      ghClient.checkRuns = [
        {
          id: 1,
          name: "ci-test",
          status: "completed",
          conclusion: "failure",
          htmlUrl: "https://github.com/getpaseo/paseo/runs/1",
        },
      ];
      currentTime = new Date("2026-10-01T12:08:00.000Z");
      const redCheckSuite = await fx.database.acceptGitHubEvent({
        installationId: fx.installationId,
        repositoryId: fx.repositoryId,
        deliveryId: "gh-check-suite-red-1",
        signatureHash: "sig-check-suite-red-1",
        source: "github.check_suite",
        repo: "getpaseo/paseo",
        payload: {
          id: "gh-check-suite-red-1",
          type: "check_suite",
          repo: "getpaseo/paseo",
          repositoryId: fx.repositoryId,
          installationId: fx.installationId,
          payload: {
            action: "completed",
            repository: { id: fx.repositoryId, full_name: "getpaseo/paseo" },
            installation: { id: fx.installationId },
            check_suite: {
              head_sha: "sha-attempt-1",
              conclusion: "failure",
              pull_requests: [{ number: 42 }],
            },
          },
          createdAt: currentTime.toISOString(),
        },
        receivedAt: currentTime,
      });
      assert.equal(redCheckSuite.status, "accepted");
      await Promise.all(redCheckSuite.events.map((ev) => handler(ev)));

      // Single-worker serialization proof: zero inline GitHub API calls or agent launches on ingress!
      assert.equal(ghClient.calls.length, callsBeforeRedWebhook);
      assert.equal(launched.length, 1);

      // Worker processes queued signal -> wait_ci returns red -> launches fix#2 with failure_summary!
      await v2Engine.processAvailable();
      assert.equal(launched.length, 2);
      assert.match(
        launched[1]!.prompt,
        /Previous CI failure: 1 check failed on sha-att: ci-test: failure/u,
      );

      const redReceipt = await fx.database.findProviderEventReceiptById(redCheckSuite.receiptId);
      assert.equal(redReceipt?.droppedReason, WORKFLOW_V2_WAIT_SIGNAL_RECEIPT_REASON);

      // 4. fix#2 completes with new head_sha -> wait_ci#2 suspends.
      const stepsAfterFix2Start = await fx.database.listWorkflowStepRunsForTriggerRun(run.id);
      const fix2Step = stepsAfterFix2Start.find(
        (step) => step.stepId === "fix" && step.attempt === 2,
      )!;
      assert.ok(fix2Step !== undefined);

      ghClient.pr.headSha = "sha-attempt-2";
      ghClient.checkRuns = [{ id: 2, name: "ci-test", status: "in_progress", conclusion: null }];
      currentTime = new Date("2026-10-01T12:15:00.000Z");
      await fx.database.completeWorkflowAgentExecution({
        executionId: fix2Step.agentExecutionId!,
        executionStatus: "succeeded",
        stepStatus: "succeeded",
        result: {
          output: { pr_number: 42, head_sha: "sha-attempt-2" },
        },
        stepOutput: { pr_number: 42, head_sha: "sha-attempt-2" },
        observedAt: currentTime,
      });
      await v2Engine.processAvailable();
      assert.equal((await fx.database.findTriggerRunById(run.id))?.status, "waiting");

      // 5. Green check_suite webhook arrives -> wait_ci#2 returns green -> merge_pr merges -> succeeded!
      ghClient.checkRuns = [{ id: 2, name: "ci-test", status: "completed", conclusion: "success" }];
      ghClient.pr.mergeable = true;
      ghClient.pr.mergeableState = "clean";
      currentTime = new Date("2026-10-01T12:20:00.000Z");
      const greenCheckSuite = await fx.database.acceptGitHubEvent({
        installationId: fx.installationId,
        repositoryId: fx.repositoryId,
        deliveryId: "gh-check-suite-green-2",
        signatureHash: "sig-check-suite-green-2",
        source: "github.check_suite",
        repo: "getpaseo/paseo",
        payload: {
          id: "gh-check-suite-green-2",
          type: "check_suite",
          repo: "getpaseo/paseo",
          repositoryId: fx.repositoryId,
          installationId: fx.installationId,
          payload: {
            action: "completed",
            repository: { id: fx.repositoryId, full_name: "getpaseo/paseo" },
            installation: { id: fx.installationId },
            check_suite: {
              head_sha: "sha-attempt-2",
              conclusion: "success",
              pull_requests: [{ number: 42 }],
            },
          },
          createdAt: currentTime.toISOString(),
        },
        receivedAt: currentTime,
      });
      assert.equal(greenCheckSuite.status, "accepted");
      await Promise.all(greenCheckSuite.events.map((ev) => handler(ev)));
      await v2Engine.processAvailable();

      const completedRun = await fx.database.findTriggerRunById(run.id);
      assert.equal(completedRun?.outcome, "accepted");
      assert.equal(completedRun?.status, "succeeded");
      assert.deepEqual(ghClient.mergeCalls, [
        { expectedHeadSha: "sha-attempt-2", method: "squash", prNumber: 42 },
      ]);
      assert.deepEqual(ghClient.deletedBranches, [
        { owner: "getpaseo", repo: "paseo", branch: "feat/factory-v2-42" },
      ]);

      // Exact step history and timestamps queryable from workflow_step_runs!
      const allSteps = await fx.database.listWorkflowStepRunsForTriggerRun(run.id);
      assert.deepEqual(
        allSteps.map((s) => ({
          stepId: s.stepId,
          attempt: s.attempt,
          status: s.status,
          outcome: s.outcome,
        })),
        [
          { stepId: "fix", attempt: 1, status: "succeeded", outcome: "ok" },
          { stepId: "wait_ci", attempt: 1, status: "succeeded", outcome: "red" },
          { stepId: "fix", attempt: 2, status: "succeeded", outcome: "ok" },
          { stepId: "wait_ci", attempt: 2, status: "succeeded", outcome: "green" },
          { stepId: "merge", attempt: 1, status: "succeeded", outcome: "merged" },
        ],
      );
      for (const step of allSteps) {
        assert.ok(
          step.startedAt instanceof Date,
          `${step.stepId}#${step.attempt} missing startedAt`,
        );
        assert.ok(
          step.completedAt instanceof Date,
          `${step.stepId}#${step.attempt} missing completedAt`,
        );
        assert.ok(step.completedAt.getTime() >= step.startedAt.getTime());
      }
      await executionAuthority.stop();
    } finally {
      await fx.close();
    }
  });

  it("handles wait_ci immediate-green race, pending unknown mergeable_state, dirty_or_behind, 10m fallback poll without premature 90m timeout, real 90m timeout, and merge_pr head_moved/conflict/fork safety", async () => {
    const fx = await createGitHubV2Fixture();
    try {
      const manualWaitAndMergeYaml = `version: 2
name: wait-merge-edge-cases
on:
  - event: manual.run
    next: wait_ci
states:
  wait_ci:
    kind: github.wait_ci
    timeout: 90m
    input:
      connection: getpaseo
      repo: getpaseo/paseo
      pr_number: "\${{ event.pr_number }}"
      head_sha: "\${{ event.head_sha }}"
    on:
      green:
        next: merge
      red:
        finish: failed
        reason: ci_red
      dirty_or_behind:
        finish: failed
        reason: pr_dirty_or_behind
    on_timeout:
      finish: failed
      reason: ci_timeout
  merge:
    kind: github.merge_pr
    input:
      connection: getpaseo
      repo: getpaseo/paseo
      pr_number: "\${{ event.pr_number }}"
      expected_head_sha: "\${{ steps.wait_ci.outputs.head_sha }}"
      method: squash
      delete_branch: true
    on:
      merged:
        finish: success
      head_moved:
        finish: failed
        reason: merge_head_moved
      conflict:
        finish: failed
        reason: merge_conflict
`;
      const { trigger } = await fx.triggerStore.save({
        yaml: manualWaitAndMergeYaml,
        userId: fx.userId,
      });

      const ghClient = new InjectableGitHubApiClient();
      let currentTime = new Date("2026-10-01T14:00:00.000Z");
      const { handler, v2Engine } = createDispatcherWithEngine({
        database: fx.database,
        entitlements: fx.entitlements,
        integrations: [createGitHubWorkflowIntegration({ client: ghClient })],
        dispatchableDaemonIds: () => [fx.daemonId],
        now: () => currentTime,
      });

      const startManual = async (deliveryId: string, prNumber: number, headSha: string) => {
        const persisted = await fx.database.persistManualEvent({
          organizationId: fx.organizationId,
          projectId: trigger.runtimeProjectId,
          deliveryId,
          source: "manual.run",
          payload: { trigger: "wait-merge-edge-cases", pr_number: prNumber, head_sha: headSha },
          receivedAt: currentTime,
        });
        assert.equal(persisted.status, "accepted");
        await handler(persisted.event);
        const [run] = await fx.database.findTriggerRunsByProviderEventReceiptId(
          persisted.event.providerEventReceiptId,
        );
        assert.ok(run?.outcome === "accepted");
        return run.id;
      };

      // Case 1: Immediate-green race on start() + fork PR delete_branch safety.
      ghClient.pr = {
        number: 101,
        state: "open",
        merged: false,
        headSha: "sha-101",
        headRef: "contrib-branch",
        baseRef: "main",
        headRepoFullName: "external-contributor/paseo",
        baseRepoFullName: "getpaseo/paseo",
        mergeable: true,
        mergeableState: "clean",
      };
      ghClient.checkRuns = [{ id: 1, name: "ci", status: "completed", conclusion: "success" }];
      ghClient.mergeResult = { status: "merged", sha: "merged-101" };
      const run1 = await startManual("edge-immediate-green", 101, "sha-101");
      await v2Engine.processAvailable();
      assert.equal((await fx.database.findTriggerRunById(run1))?.status, "succeeded");
      assert.equal(ghClient.deletedBranches.length, 0);

      // Case 2: mergeable_state === "unknown" stays pending, 10m fallback poll re-checks and
      // re-suspends without firing 90m timeout early, then real 90m timeout fires at 90m!
      ghClient.pr = {
        number: 102,
        state: "open",
        merged: false,
        headSha: "sha-102",
        headRef: "feat/102",
        baseRef: "main",
        headRepoFullName: "getpaseo/paseo",
        baseRepoFullName: "getpaseo/paseo",
        mergeable: null,
        mergeableState: "unknown",
      };
      ghClient.checkRuns = [{ id: 2, name: "ci", status: "completed", conclusion: "success" }];
      const run2 = await startManual("edge-poll-then-timeout", 102, "sha-102");
      await v2Engine.processAvailable();
      assert.equal((await fx.database.findTriggerRunById(run2))?.status, "waiting");

      // At +5m: no fallback poll yet.
      const callsAfterStart = ghClient.calls.length;
      currentTime = new Date(currentTime.getTime() + 5 * 60_000);
      await v2Engine.processAvailable();
      assert.equal(ghClient.calls.length, callsAfterStart);
      assert.equal((await fx.database.findTriggerRunById(run2))?.status, "waiting");

      // At +10m: fallback poll re-checks GitHub, still unknown -> re-suspends (NOT timeout!).
      currentTime = new Date(currentTime.getTime() + 5 * 60_000);
      await v2Engine.processAvailable();
      assert.ok(ghClient.calls.length > callsAfterStart, "expected 10m fallback poll");
      assert.equal((await fx.database.findTriggerRunById(run2))?.status, "waiting");

      // At +20m: second fallback poll still re-suspends.
      const callsAfterFirstPoll = ghClient.calls.length;
      currentTime = new Date(currentTime.getTime() + 10 * 60_000);
      await v2Engine.processAvailable();
      assert.ok(ghClient.calls.length > callsAfterFirstPoll, "expected 20m fallback poll");
      assert.equal((await fx.database.findTriggerRunById(run2))?.status, "waiting");

      // At +90m: real step timeout fires!
      currentTime = new Date(currentTime.getTime() + 70 * 60_000);
      await v2Engine.processAvailable();
      const timedOutRun = await fx.database.findTriggerRunById(run2);
      assert.equal(timedOutRun?.outcome, "accepted");
      assert.equal(timedOutRun?.status, "failed");
      assert.equal(timedOutRun?.failureReason, "ci_timeout");

      // Case 3: dirty_or_behind on start() when PR is conflicting.
      ghClient.pr.number = 103;
      ghClient.pr.headSha = "sha-103";
      ghClient.pr.mergeable = false;
      ghClient.pr.mergeableState = "dirty";
      const run3 = await startManual("edge-dirty", 103, "sha-103");
      await v2Engine.processAvailable();
      const dirtyRun = await fx.database.findTriggerRunById(run3);
      assert.equal(dirtyRun?.outcome, "accepted");
      assert.equal(dirtyRun?.status, "failed");
      assert.equal(dirtyRun?.failureReason, "pr_dirty_or_behind");

      // Case 4: merge_pr head_moved (409 from GitHub merge endpoint).
      ghClient.pr.number = 104;
      ghClient.pr.headSha = "sha-104";
      ghClient.pr.mergeable = true;
      ghClient.pr.mergeableState = "clean";
      ghClient.checkRuns = [{ id: 4, name: "ci", status: "completed", conclusion: "success" }];
      ghClient.mergeResult = { status: "head_moved", reason: "Head branch was modified" };
      const run4 = await startManual("edge-head-moved", 104, "sha-104");
      await v2Engine.processAvailable();
      const movedRun = await fx.database.findTriggerRunById(run4);
      assert.equal(movedRun?.outcome, "accepted");
      assert.equal(movedRun?.status, "failed");
      assert.equal(movedRun?.failureReason, "merge_head_moved");

      // Case 5: merge_pr conflict (405 from GitHub merge endpoint).
      ghClient.pr.number = 105;
      ghClient.pr.headSha = "sha-105";
      ghClient.mergeResult = { status: "conflict", reason: "Merge conflict" };
      const run5 = await startManual("edge-conflict", 105, "sha-105");
      await v2Engine.processAvailable();
      const conflictRun = await fx.database.findTriggerRunById(run5);
      assert.equal(conflictRun?.outcome, "accepted");
      assert.equal(conflictRun?.status, "failed");
      assert.equal(conflictRun?.failureReason, "merge_conflict");

      // Case 6: 10-minute fallback poll recovers a dropped webhook and completes merge -> succeeded!
      ghClient.pr = {
        number: 106,
        state: "open",
        merged: false,
        headSha: "sha-106",
        headRef: "feat/106",
        baseRef: "main",
        headRepoFullName: "getpaseo/paseo",
        baseRepoFullName: "getpaseo/paseo",
        mergeable: true,
        mergeableState: "clean",
      };
      ghClient.checkRuns = [{ id: 6, name: "ci", status: "in_progress", conclusion: null }];
      ghClient.mergeResult = { status: "merged", sha: "merged-106" };
      const run6 = await startManual("edge-dropped-webhook-poll", 106, "sha-106");
      await v2Engine.processAvailable();
      assert.equal((await fx.database.findTriggerRunById(run6))?.status, "waiting");

      // GitHub finishes green at +8m, webhook is dropped, +10m fallback poll completes & merges!
      ghClient.checkRuns = [{ id: 6, name: "ci", status: "completed", conclusion: "success" }];
      currentTime = new Date(currentTime.getTime() + 10 * 60_000);
      await v2Engine.processAvailable();
      assert.equal((await fx.database.findTriggerRunById(run6))?.status, "succeeded");
    } finally {
      await fx.close();
    }
  });

  it("serializes concurrent webhook signals through the single v2 worker and isolates v1 triggers & receipts", async () => {
    const fx = await createGitHubV2Fixture();
    try {
      // Deploy BOTH a v1 GitHub trigger AND a manual-triggered v2 workflow (no GitHub trigger route!)
      const v1Yaml = `name: v1-comment-echo
on:
  github.issue_comment_created:
    connection: getpaseo
    filters:
      repo: getpaseo/paseo
      from_users: [boudra]
run:
  target:
    daemon: devbox
    cwd: /workspace/paseo
  agent:
    provider: codex
  prompt: "Reply to comment"
`;
      await fx.triggerStore.save({ yaml: v1Yaml, userId: fx.userId });

      const manualV2Yaml = `version: 2
name: manual-wait-ci-v2
on:
  - event: manual.run
    next: wait_ci
states:
  wait_ci:
    kind: github.wait_ci
    timeout: 90m
    input:
      connection: getpaseo
      repo: getpaseo/paseo
      pr_number: 88
      head_sha: sha-88
    on:
      green:
        next: merge
      red:
        finish: failed
        reason: ci_red
      dirty_or_behind:
        finish: failed
        reason: dirty
    on_timeout:
      finish: failed
      reason: timeout
  merge:
    kind: github.merge_pr
    input:
      connection: getpaseo
      repo: getpaseo/paseo
      pr_number: 88
      expected_head_sha: "\${{ steps.wait_ci.outputs.head_sha }}"
      method: squash
    on:
      merged:
        finish: success
      head_moved:
        finish: failed
      conflict:
        finish: failed
`;
      const { trigger: v2Trigger } = await fx.triggerStore.save({
        yaml: manualV2Yaml,
        userId: fx.userId,
      });

      const ghClient = new InjectableGitHubApiClient();
      ghClient.pr.number = 88;
      ghClient.pr.headSha = "sha-88";
      ghClient.checkRuns = [{ id: 1, name: "ci", status: "in_progress", conclusion: null }];

      let currentTime = new Date("2026-10-01T15:00:00.000Z");
      const v1Launched: LaunchMachineIntent[] = [];
      const storeForProject = (projectId: string) =>
        new ProjectConfigurationStore(fx.database, projectId);
      const v1GitHubProvider = createGitHubTriggerProvider({
        configurationStoreForProject: storeForProject,
        reactions: {
          createReaction: async () => null,
          deleteReaction: async () => {},
        },
      });

      const {
        handler,
        engine: v1Engine,
        v2Engine,
      } = createDispatcherWithEngine({
        database: fx.database,
        entitlements: fx.entitlements,
        providers: [v1GitHubProvider],
        integrations: [createGitHubWorkflowIntegration({ client: ghClient })],
        dispatchableDaemonIds: () => [fx.daemonId],
        now: () => currentTime,
        dispatchLaunchMachineIntent: async (intent) => {
          v1Launched.push(intent);
          const execution = await fx.database.findAgentExecutionByWorkflowStepRunId(
            intent.workflowStepRunId!,
          );
          return { execution };
        },
      });

      // Start manual v2 run -> suspends in wait_ci on getpaseo/paseo #88.
      const manualEv = await fx.database.persistManualEvent({
        organizationId: fx.organizationId,
        projectId: v2Trigger.runtimeProjectId,
        deliveryId: "manual-v2-isolation-88",
        source: "manual.run",
        payload: { trigger: "manual-wait-ci-v2" },
        receivedAt: currentTime,
      });
      assert.equal(manualEv.status, "accepted");
      await handler(manualEv.event);
      await v2Engine.processAvailable();
      const [v2Run] = await fx.database.findTriggerRunsByProviderEventReceiptId(
        manualEv.event.providerEventReceiptId,
      );
      assert.equal(v2Run?.status, "waiting");

      // First blast 6 check_run webhooks while CI is STILL in_progress -> queued signals
      // coalesce into ONE GitHub evaluation per worker pass (not 6x API calls!).
      const callsBeforePendingBurst = ghClient.calls.length;
      for (let i = 1; i <= 6; i += 1) {
        const pendingAccepted = await fx.database.acceptGitHubEvent({
          installationId: fx.installationId,
          repositoryId: fx.repositoryId,
          deliveryId: `pending-burst-check-run-${String(i)}`,
          signatureHash: `sig-pending-burst-${String(i)}`,
          source: "github.check_run",
          repo: "getpaseo/paseo",
          payload: {
            id: `pending-burst-check-run-${String(i)}`,
            type: "check_run",
            repo: "getpaseo/paseo",
            repositoryId: fx.repositoryId,
            installationId: fx.installationId,
            payload: {
              action: "completed",
              repository: { id: fx.repositoryId, full_name: "getpaseo/paseo" },
              installation: { id: fx.installationId },
              check_run: { head_sha: "sha-88", pull_requests: [{ number: 88 }] },
            },
            createdAt: currentTime.toISOString(),
          },
          receivedAt: currentTime,
        });
        assert.equal(pendingAccepted.status, "accepted");
        await Promise.all(pendingAccepted.events.map(handler));
      }
      await v2Engine.processAvailable();
      const pendingBurstPrGets = ghClient.calls
        .slice(callsBeforePendingBurst)
        .filter((call) => call.startsWith("getPullRequest:"));
      assert.equal(pendingBurstPrGets.length, 1);

      // Now turn CI green and blast 4 concurrent webhooks (check_run, workflow_run, check_suite,
      // pull_request synchronize) into the same org where v1 ALSO has a route on getpaseo/paseo!
      ghClient.checkRuns = [{ id: 1, name: "ci", status: "completed", conclusion: "success" }];
      const callsBeforeBurst = ghClient.calls.length;

      const burstDeliveries = [
        {
          deliveryId: "burst-check-run",
          source: "github.check_run",
          type: "check_run",
          body: {
            action: "completed",
            repository: { id: fx.repositoryId, full_name: "getpaseo/paseo" },
            installation: { id: fx.installationId },
            check_run: { head_sha: "sha-88", pull_requests: [{ number: 88 }] },
          },
        },
        {
          deliveryId: "burst-workflow-run",
          source: "github.workflow_run",
          type: "workflow_run",
          body: {
            action: "completed",
            repository: { id: fx.repositoryId, full_name: "getpaseo/paseo" },
            installation: { id: fx.installationId },
            workflow_run: { head_sha: "sha-88", pull_requests: [{ number: 88 }] },
          },
        },
        {
          deliveryId: "burst-check-suite",
          source: "github.check_suite",
          type: "check_suite",
          body: {
            action: "completed",
            repository: { id: fx.repositoryId, full_name: "getpaseo/paseo" },
            installation: { id: fx.installationId },
            check_suite: { head_sha: "sha-88", pull_requests: [{ number: 88 }] },
          },
        },
        {
          deliveryId: "burst-pr-sync",
          source: "github.pull_request",
          type: "pull_request",
          body: {
            action: "synchronize",
            repository: { id: fx.repositoryId, full_name: "getpaseo/paseo" },
            installation: { id: fx.installationId },
            pull_request: { number: 88, head: { sha: "sha-88" } },
          },
        },
      ] as const;

      const dispatchAll = async (events: Parameters<typeof handler>[0][]) => {
        await Promise.all(events.map(handler));
      };

      const receiptIds: string[] = [];
      await Promise.all(
        burstDeliveries.map(async (item) => {
          const accepted = await fx.database.acceptGitHubEvent({
            installationId: fx.installationId,
            repositoryId: fx.repositoryId,
            deliveryId: item.deliveryId,
            signatureHash: `sig-${item.deliveryId}`,
            source: item.source,
            repo: "getpaseo/paseo",
            payload: {
              id: item.deliveryId,
              type: item.type,
              repo: "getpaseo/paseo",
              repositoryId: fx.repositoryId,
              installationId: fx.installationId,
              payload: item.body,
              createdAt: currentTime.toISOString(),
            },
            receivedAt: currentTime,
          });
          assert.equal(accepted.status, "accepted");
          receiptIds.push(accepted.receiptId);
          await dispatchAll([...accepted.events]);
        }),
      );

      // Zero inline GitHub API calls during concurrent HTTP ingress!
      assert.equal(ghClient.calls.length, callsBeforeBurst);

      // Receipts that woke v2 waits without starting a run record the retention-eligible wait-signal
      // marker (never overwritten to "no_trigger_for_source" by v1, and excluded from unmatched UI).
      for (const receiptId of receiptIds) {
        const receipt = await fx.database.findProviderEventReceiptById(receiptId);
        assert.equal(
          receipt?.droppedReason,
          WORKFLOW_V2_WAIT_SIGNAL_RECEIPT_REASON,
          `receipt ${receiptId} was overwritten by v1`,
        );
      }

      // Single worker drains all queued signals serialized per run and merges ONCE!
      await v2Engine.processAvailable();
      const finishedV2 = await fx.database.findTriggerRunById(v2Run.id);
      assert.equal(finishedV2?.status, "succeeded");
      assert.equal(ghClient.mergeCalls.length, 1);
      // Only 1 wait_ci getPullRequest + 1 merge_pr getPullRequest during drain (burst signals #2-#4
      // saw the completed run and skipped redundant API calls).
      const postBurstPrGets = ghClient.calls
        .slice(callsBeforeBurst)
        .filter((call) => call.startsWith("getPullRequest:"));
      assert.equal(postBurstPrGets.length, 2);

      // Unrelated check_suite (no waiting v2 run) IS still marked dropped cleanly.
      const unrelated = await fx.database.acceptGitHubEvent({
        installationId: fx.installationId,
        repositoryId: fx.repositoryId,
        deliveryId: "unrelated-check-suite",
        signatureHash: "sig-unrelated-check-suite",
        source: "github.check_suite",
        repo: "getpaseo/paseo",
        payload: {
          id: "unrelated-check-suite",
          type: "check_suite",
          repo: "getpaseo/paseo",
          repositoryId: fx.repositoryId,
          installationId: fx.installationId,
          payload: {
            action: "completed",
            repository: { id: fx.repositoryId, full_name: "getpaseo/paseo" },
            installation: { id: fx.installationId },
            check_suite: { head_sha: "sha-other", pull_requests: [{ number: 999 }] },
          },
          createdAt: currentTime.toISOString(),
        },
        receivedAt: currentTime,
      });
      assert.equal(unrelated.status, "accepted");
      await Promise.all(unrelated.events.map((ev) => handler(ev)));
      const unrelatedReceipt = await fx.database.findProviderEventReceiptById(unrelated.receiptId);
      assert.equal(unrelatedReceipt?.droppedReason, "no_trigger_for_source");

      // v1 GitHub trigger continues working untouched!
      const v1Comment = await fx.database.acceptGitHubEvent({
        installationId: fx.installationId,
        repositoryId: fx.repositoryId,
        deliveryId: "v1-comment-1",
        signatureHash: "sig-v1-comment-1",
        source: "github.issue_comment",
        repo: "getpaseo/paseo",
        payload: {
          id: "v1-comment-1",
          type: "issue_comment",
          repo: "getpaseo/paseo",
          repositoryId: fx.repositoryId,
          installationId: fx.installationId,
          payload: {
            action: "created",
            repository: { id: fx.repositoryId, full_name: "getpaseo/paseo" },
            installation: { id: fx.installationId },
            sender: { id: 101, login: "boudra", type: "User" },
            issue: {
              number: 12,
              title: "Hello",
              body: "World",
              html_url: "https://github.com/getpaseo/paseo/issues/12",
              user: { login: "boudra" },
            },
            comment: {
              id: 500,
              body: "ping",
              user: { login: "boudra" },
              html_url: "https://github.com/getpaseo/paseo/issues/12#issuecomment-500",
            },
          },
          createdAt: currentTime.toISOString(),
        },
        receivedAt: currentTime,
      });
      assert.equal(v1Comment.status, "accepted");
      await Promise.all(v1Comment.events.map((ev) => handler(ev)));
      await v1Engine.processAvailable();
      assert.equal(v1Launched.length, 1);
      assert.equal(v1Launched[0]?.prompt, "Reply to comment");
    } finally {
      await fx.close();
    }
  });

  it("preserves a new webhook signal arriving mid-onEvent while the worker holds the wakeup lease", async () => {
    const fx = await createGitHubV2Fixture();
    try {
      const yaml = `version: 2
name: mid-flight-signal-v2
on:
  - event: manual.run
    next: wait_ci
states:
  wait_ci:
    kind: github.wait_ci
    timeout: 90m
    input:
      connection: getpaseo
      repo: getpaseo/paseo
      pr_number: 71
      head_sha: sha-71
    on:
      green:
        finish: success
      red:
        finish: failed
      dirty_or_behind:
        finish: failed
    on_timeout:
      finish: failed
`;
      const { trigger } = await fx.triggerStore.save({ yaml, userId: fx.userId });

      const ghClient = new InjectableGitHubApiClient();
      ghClient.pr.number = 71;
      ghClient.pr.headSha = "sha-71";
      ghClient.checkRuns = [{ id: 1, name: "ci", status: "in_progress", conclusion: null }];

      let currentTime = new Date("2026-10-01T16:00:00.000Z");
      const { handler, v2Engine } = createDispatcherWithEngine({
        database: fx.database,
        entitlements: fx.entitlements,
        integrations: [createGitHubWorkflowIntegration({ client: ghClient })],
        dispatchableDaemonIds: () => [fx.daemonId],
        now: () => currentTime,
      });

      const manualEv = await fx.database.persistManualEvent({
        organizationId: fx.organizationId,
        projectId: trigger.runtimeProjectId,
        deliveryId: "manual-mid-flight-71",
        source: "manual.run",
        payload: { trigger: "mid-flight-signal-v2" },
        receivedAt: currentTime,
      });
      assert.equal(manualEv.status, "accepted");
      await handler(manualEv.event);
      await v2Engine.processAvailable();
      const [run] = await fx.database.findTriggerRunsByProviderEventReceiptId(
        manualEv.event.providerEventReceiptId,
      );
      assert.equal(run?.status, "waiting");

      // Enqueue signal 1 (CI still pending). While the worker is inside getPullRequest for signal 1,
      // CI turns green and signal 2 arrives on ingress!
      const sig1 = await fx.database.acceptGitHubEvent({
        installationId: fx.installationId,
        repositoryId: fx.repositoryId,
        deliveryId: "mid-flight-sig-1",
        signatureHash: "sig-mid-flight-1",
        source: "github.check_run",
        repo: "getpaseo/paseo",
        payload: {
          id: "mid-flight-sig-1",
          type: "check_run",
          repo: "getpaseo/paseo",
          repositoryId: fx.repositoryId,
          installationId: fx.installationId,
          payload: {
            action: "completed",
            repository: { id: fx.repositoryId, full_name: "getpaseo/paseo" },
            installation: { id: fx.installationId },
            check_run: { head_sha: "sha-71", pull_requests: [{ number: 71 }] },
          },
          createdAt: currentTime.toISOString(),
        },
        receivedAt: currentTime,
      });
      assert.equal(sig1.status, "accepted");
      await Promise.all(sig1.events.map((ev) => handler(ev)));

      let injectedSecond = false;
      let midFlightEnqueue: Promise<void> | undefined;
      const enqueueSecondSignal = async () => {
        const accepted = await fx.database.acceptGitHubEvent({
          installationId: fx.installationId,
          repositoryId: fx.repositoryId,
          deliveryId: "mid-flight-sig-2",
          signatureHash: "sig-mid-flight-2",
          source: "github.check_suite",
          repo: "getpaseo/paseo",
          payload: {
            id: "mid-flight-sig-2",
            type: "check_suite",
            repo: "getpaseo/paseo",
            repositoryId: fx.repositoryId,
            installationId: fx.installationId,
            payload: {
              action: "completed",
              repository: { id: fx.repositoryId, full_name: "getpaseo/paseo" },
              installation: { id: fx.installationId },
              check_suite: { head_sha: "sha-71", pull_requests: [{ number: 71 }] },
            },
            createdAt: currentTime.toISOString(),
          },
          receivedAt: currentTime,
        });
        assert.equal(accepted.status, "accepted");
        await Promise.all(accepted.events.map(handler));
      };
      ghClient.onGetPullRequest = () => {
        if (injectedSecond) return;
        injectedSecond = true;
        ghClient.checkRuns = [{ id: 1, name: "ci", status: "completed", conclusion: "success" }];
        // Enqueue signal 2 concurrently while signal 1 is mid-evaluation (still holding the lease).
        midFlightEnqueue = enqueueSecondSignal();
      };

      // Note: make signal 1 return in_progress first, then switch to green for signal 2!
      let callIndex = 0;
      const origListCheckRuns = ghClient.listCheckRuns.bind(ghClient);
      ghClient.listCheckRuns = async (input) => {
        callIndex += 1;
        if (callIndex === 1) {
          await midFlightEnqueue;
          return [{ id: 1, name: "ci", status: "in_progress", conclusion: null }];
        }
        return origListCheckRuns(input);
      };

      await v2Engine.processAvailable();
      assert.equal((await fx.database.findTriggerRunById(run.id))?.status, "succeeded");
    } finally {
      await fx.close();
    }
  });

  it("rejects invalid integration steps at deploy time (unregistered kinds, unknown connection, malformed repo, bad method)", async () => {
    const fx = await createGitHubV2Fixture();
    try {
      const expectValidationError = async (yaml: string): Promise<TriggerDocumentError> => {
        try {
          await fx.triggerStore.validate(yaml);
        } catch (error) {
          assert.ok(error instanceof TriggerDocumentError);
          return error;
        }
        throw new Error("expected TriggerDocumentError");
      };

      // 1. Unregistered integration step kind
      const err1 = await expectValidationError(`version: 2
name: bad-step-kind
on:
  - event: manual.run
    next: s1
states:
  s1:
    kind: github.approve_pr
    input:
      connection: getpaseo
      repo: getpaseo/paseo
    on:
      ok:
        finish: success
`);
      assert.ok(
        err1.issues.some((i) =>
          i.message.includes('unsupported integration step "github.approve_pr"'),
        ),
      );

      // 2. Unknown connection in input.connection
      const err2 = await expectValidationError(`version: 2
name: bad-conn-input
on:
  - event: manual.run
    next: s1
states:
  s1:
    kind: github.wait_ci
    input:
      connection: nonexistent
      repo: getpaseo/paseo
      pr_number: 42
      head_sha: abc123
    on:
      green:
        finish: success
      "*":
        finish: failed
`);
      assert.ok(
        err2.issues.some((i) =>
          i.message.includes('"nonexistent" does not match any GitHub connection'),
        ),
      );

      // 3. Step-level auth blocks on integration steps are rejected at deploy time
      const err3 = await expectValidationError(`version: 2
name: bad-conn-auth
on:
  - event: manual.run
    next: s1
states:
  s1:
    kind: github.merge_pr
    auth:
      github:
        connection: getpaseo
    input:
      repo: getpaseo/paseo
      pr_number: 42
      expected_head_sha: abc123
      method: squash
    on:
      merged:
        finish: success
      "*":
        finish: failed
`);
      assert.ok(
        err3.issues.some(
          (i) =>
            i.path.join(".") === "states.s1.auth" &&
            i.message.includes("does not support step-level auth blocks"),
        ),
      );
      assert.ok(
        err3.issues.some(
          (i) =>
            i.path.join(".") === "states.s1.input.connection" &&
            i.message.includes("requires input.connection"),
        ),
      );

      // 4. Malformed literal repo & invalid literal method
      const err4 = await expectValidationError(`version: 2
name: bad-repo-method
on:
  - event: manual.run
    next: s1
states:
  s1:
    kind: github.merge_pr
    input:
      connection: getpaseo
      repo: invalid-repo-format
      pr_number: 42
      expected_head_sha: abc123
      method: fast_forward
    on:
      merged:
        finish: success
      "*":
        finish: failed
`);
      assert.ok(err4.issues.some((i) => i.path.join(".") === "states.s1.input.repo"));
      assert.ok(err4.issues.some((i) => i.path.join(".") === "states.s1.input.method"));

      // 5. Unsupported auth.github restrictions are rejected even when input.connection is also present
      const err5 = await expectValidationError(`version: 2
name: bad-auth-permissions
on:
  - event: manual.run
    next: s1
states:
  s1:
    kind: github.merge_pr
    auth:
      github:
        connection: getpaseo
        permissions:
          contents: read
    input:
      connection: getpaseo
      repo: getpaseo/paseo
      pr_number: 42
      expected_head_sha: abc123
      method: squash
    on:
      merged:
        finish: success
      "*":
        finish: failed
`);
      assert.ok(
        err5.issues.some(
          (i) =>
            i.path.join(".") === "states.s1.auth" &&
            i.message.includes("does not support step-level auth blocks"),
        ),
      );
    } finally {
      await fx.close();
    }
  });

  it("does not route non-signal webhooks to a stale revision while wait_ci is suspended", async () => {
    const fx = await createGitHubV2Fixture();
    try {
      const v1LabelYaml = `version: 2
name: stale-rev-wait-ci
on:
  - event: github.issue_label_added
    filters:
      repo: getpaseo/paseo
      label: run-ci
      from_users: [boudra]
    next: wait_ci
states:
  wait_ci:
    kind: github.wait_ci
    timeout: 90m
    input:
      connection: getpaseo
      repo: getpaseo/paseo
      pr_number: 99
      head_sha: sha-99
    on:
      green:
        finish: success
      red:
        finish: failed
      dirty_or_behind:
        finish: failed
    on_timeout:
      finish: failed
`;
      const deployed = await fx.triggerStore.save({
        yaml: v1LabelYaml,
        userId: fx.userId,
      });

      const ghClient = new InjectableGitHubApiClient();
      ghClient.pr.number = 99;
      ghClient.pr.headSha = "sha-99";
      ghClient.checkRuns = [{ id: 1, name: "ci", status: "in_progress", conclusion: null }];

      const now = new Date("2026-10-01T16:00:00.000Z");
      const { handler, v2Engine } = createDispatcherWithEngine({
        database: fx.database,
        entitlements: fx.entitlements,
        integrations: [createGitHubWorkflowIntegration({ client: ghClient })],
        dispatchableDaemonIds: () => [fx.daemonId],
        now: () => now,
      });

      // Start run on revision 1 via issue_label_added -> suspends in wait_ci.
      const startAccepted = await fx.database.acceptGitHubEvent({
        installationId: fx.installationId,
        repositoryId: fx.repositoryId,
        deliveryId: "stale-rev-start-1",
        signatureHash: "sig-stale-1",
        source: "github.issues",
        repo: "getpaseo/paseo",
        payload: {
          id: "stale-rev-start-1",
          type: "issues",
          repo: "getpaseo/paseo",
          repositoryId: fx.repositoryId,
          installationId: fx.installationId,
          payload: {
            action: "labeled",
            label: { name: "run-ci" },
            issue: {
              number: 99,
              title: "Test",
              user: { login: "boudra" },
              labels: [{ name: "run-ci" }],
            },
            sender: { id: 101, login: "boudra", type: "User" },
            repository: { id: fx.repositoryId, full_name: "getpaseo/paseo" },
            installation: { id: fx.installationId },
          },
          createdAt: now.toISOString(),
        },
        receivedAt: now,
      });
      assert.equal(startAccepted.status, "accepted");
      for (const ev of startAccepted.events) {
        await handler(ev);
      }
      await v2Engine.processAvailable();
      const [suspendedRun] = await fx.database.findTriggerRunsByProviderEventReceiptId(
        startAccepted.receiptId,
      );
      assert.ok(suspendedRun !== undefined);
      assert.equal(suspendedRun.status, "waiting");

      // Deploy revision 2 removing the github.issue_label_added trigger completely.
      await fx.triggerStore.save({
        triggerId: deployed.trigger.id,
        yaml: `version: 2
name: stale-rev-wait-ci
on:
  - event: manual.run
    next: wait_ci
states:
  wait_ci:
    kind: github.wait_ci
    timeout: 90m
    input:
      connection: getpaseo
      repo: getpaseo/paseo
      pr_number: 99
      head_sha: sha-99
    on:
      green:
        finish: success
      red:
        finish: failed
      dirty_or_behind:
        finish: failed
    on_timeout:
      finish: failed
`,
        userId: fx.userId,
      });

      // A new issue_label_added webhook must drop as no_project_route — never hit stale revision 1.
      const nonSignalAccepted = await fx.database.acceptGitHubEvent({
        installationId: fx.installationId,
        repositoryId: fx.repositoryId,
        deliveryId: "stale-rev-label-after-removal",
        signatureHash: "sig-stale-2",
        source: "github.issues",
        repo: "getpaseo/paseo",
        payload: {
          id: "stale-rev-label-after-removal",
          type: "issues",
          repo: "getpaseo/paseo",
          repositoryId: fx.repositoryId,
          installationId: fx.installationId,
          payload: {
            action: "labeled",
            label: { name: "run-ci" },
            issue: {
              number: 100,
              title: "Test 2",
              user: { login: "boudra" },
              labels: [{ name: "run-ci" }],
            },
            sender: { id: 101, login: "boudra", type: "User" },
            repository: { id: fx.repositoryId, full_name: "getpaseo/paseo" },
            installation: { id: fx.installationId },
          },
          createdAt: now.toISOString(),
        },
        receivedAt: now,
      });
      assert.equal(nonSignalAccepted.status, "dropped");
      assert.equal(nonSignalAccepted.reason, "no_project_route");

      // A check_suite signal webhook STILL routes as signalOnly and wakes the suspended wait_ci.
      ghClient.checkRuns = [{ id: 1, name: "ci", status: "completed", conclusion: "success" }];
      const signalAccepted = await fx.database.acceptGitHubEvent({
        installationId: fx.installationId,
        repositoryId: fx.repositoryId,
        deliveryId: "stale-rev-check-suite-green",
        signatureHash: "sig-stale-3",
        source: "github.check_suite",
        repo: "getpaseo/paseo",
        payload: {
          id: "stale-rev-check-suite-green",
          type: "check_suite",
          repo: "getpaseo/paseo",
          repositoryId: fx.repositoryId,
          installationId: fx.installationId,
          payload: {
            action: "completed",
            repository: { id: fx.repositoryId, full_name: "getpaseo/paseo" },
            installation: { id: fx.installationId },
            check_suite: { head_sha: "sha-99", pull_requests: [{ number: 99 }] },
          },
          createdAt: now.toISOString(),
        },
        receivedAt: now,
      });
      assert.equal(signalAccepted.status, "accepted");
      assert.equal(signalAccepted.events.length, 1);
      assert.equal(signalAccepted.events[0]?.signalOnly, true);

      // Replaying the same deliveryId before completion preserves signalOnly: true.
      const replayedSignal = await fx.database.acceptGitHubEvent({
        installationId: fx.installationId,
        repositoryId: fx.repositoryId,
        deliveryId: "stale-rev-check-suite-green",
        signatureHash: "sig-stale-3",
        source: "github.check_suite",
        repo: "getpaseo/paseo",
        payload: {
          id: "stale-rev-check-suite-green",
          type: "check_suite",
          repo: "getpaseo/paseo",
          repositoryId: fx.repositoryId,
          installationId: fx.installationId,
          payload: {
            action: "completed",
            repository: { id: fx.repositoryId, full_name: "getpaseo/paseo" },
            installation: { id: fx.installationId },
            check_suite: { head_sha: "sha-99", pull_requests: [{ number: 99 }] },
          },
          createdAt: now.toISOString(),
        },
        receivedAt: now,
      });
      assert.equal(replayedSignal.status, "accepted");
      assert.equal(replayedSignal.events[0]?.signalOnly, true);

      for (const ev of signalAccepted.events) {
        await handler(ev);
      }
      await v2Engine.processAvailable();

      const completed = await fx.database.findTriggerRunById(suspendedRun.id);
      assert.equal(completed?.status, "succeeded");
      const runsForSignalReceipt = await fx.database.findTriggerRunsByProviderEventReceiptId(
        signalAccepted.receiptId,
      );
      assert.equal(runsForSignalReceipt.length, 0);

      // Signal-only receipt is marked retention-eligible, still replays as accepted/signalOnly
      // on GitHub redelivery (never blocking a sibling active route), and is reaped after 7 days.
      const signalReceipt = await fx.database.findProviderEventReceiptById(
        signalAccepted.receiptId,
      );
      assert.equal(signalReceipt?.droppedReason, WORKFLOW_V2_WAIT_SIGNAL_RECEIPT_REASON);
      const replayedAfterMarked = await fx.database.acceptGitHubEvent({
        installationId: fx.installationId,
        repositoryId: fx.repositoryId,
        deliveryId: "stale-rev-check-suite-green",
        signatureHash: "sig-stale-3",
        source: "github.check_suite",
        repo: "getpaseo/paseo",
        payload: {
          id: "stale-rev-check-suite-green",
          type: "check_suite",
          repo: "getpaseo/paseo",
          repositoryId: fx.repositoryId,
          installationId: fx.installationId,
          payload: {
            action: "completed",
            repository: { id: fx.repositoryId, full_name: "getpaseo/paseo" },
            installation: { id: fx.installationId },
            check_suite: { head_sha: "sha-99", pull_requests: [{ number: 99 }] },
          },
          createdAt: now.toISOString(),
        },
        receivedAt: now,
      });
      assert.equal(replayedAfterMarked.status, "accepted");
      assert.equal(replayedAfterMarked.events[0]?.signalOnly, true);
      const retention = new ReceiptRetention(fx.runtime);
      const retentionBatch = await retention.runBatch(
        new Date(now.getTime() + 8 * 24 * 60 * 60_000),
      );
      assert.ok(retentionBatch.deleted >= 1);
      assert.equal(
        await fx.database.findProviderEventReceiptById(signalAccepted.receiptId),
        undefined,
      );
    } finally {
      await fx.close();
    }
  });

  it("aligns MemoryDatabase wait routing, due-poll filtering, and terminal signal cleanup with Postgres", async () => {
    let currentTime = new Date("2026-10-01T17:00:00.000Z");
    const orgId = "org-mem-1";
    const db = createMemoryDatabase({
      now: () => currentTime,
      organizationIds: [orgId],
      githubConnections: [
        {
          id: "gh-conn-mem-1",
          organizationId: orgId,
          slug: "getpaseo",
          installationId: 777,
          accountLogin: "getpaseo",
          accountType: "Organization",
          accountId: "1",
          status: "active",
          providerApplicationId: null,
        },
      ],
    });
    const project = await db.createProject({
      organizationId: orgId,
      name: "mem-wait",
      slug: "mem-wait",
      createdByUserId: "user-mem-1",
    });

    const store = db.workflowStore({
      organizationId: orgId,
      projectId: project.id,
      configurationRevisionId: "rev-mem-1",
    });
    const accepted = await store.acceptRun({
      workflowId: "mem-wf",
      initialState: "wait_ci",
      onConflict: { active: "keep", success: "replace" },
      inputs: {},
      now: currentTime,
    });
    assert.equal(accepted.action, "started");
    const runId = accepted.run.id;
    const attempt = await store.beginStepAttempt({
      runId,
      stepId: "wait_ci",
      now: currentTime,
    });
    const wakeAt = new Date(currentTime.getTime() + 90 * 60_000);
    await store.suspendStepAttempt(
      attempt.id,
      {
        kind: "integration",
        integrationId: "github",
        stepName: "wait_ci",
        waitKey: "github:wait_ci:getpaseo/paseo#42",
        input: { connection: "getpaseo", repo: "getpaseo/paseo", pr_number: 42, head_sha: "sha-1" },
        wakeAt,
      },
      currentTime,
    );

    // 1. Wait route emitted only for GitHub wait signal sources with signalOnly: true.
    const nonSignal = await db.acceptGitHubEvent({
      installationId: 777,
      deliveryId: "mem-push-1",
      source: "github.push",
      repo: "getpaseo/paseo",
      payload: {},
      receivedAt: currentTime,
    });
    assert.equal(nonSignal.status, "dropped");

    const waitSignal = await db.acceptGitHubEvent({
      installationId: 777,
      deliveryId: "mem-check-suite-1",
      source: "github.check_suite",
      repo: "getpaseo/paseo",
      payload: {},
      receivedAt: currentTime,
    });
    assert.equal(waitSignal.status, "accepted");
    assert.equal(waitSignal.events.length, 1);
    assert.equal(waitSignal.events[0]?.signalOnly, true);

    // 2. Due-poll filter respects step.startedAt + pollIntervalMs and skips past wakeAt.
    assert.equal((await db.listDueV2IntegrationWaitsForPoll(currentTime, 10 * 60_000)).length, 0);
    currentTime = new Date("2026-10-01T17:10:00.000Z");
    assert.equal((await db.listDueV2IntegrationWaitsForPoll(currentTime, 10 * 60_000)).length, 1);
    assert.equal(
      (await db.listDueV2IntegrationWaitsForPoll(new Date(wakeAt.getTime() + 1_000), 10 * 60_000))
        .length,
      0,
    );

    // 3. Pending signals clear on terminal transition.
    await db.enqueueV2WorkflowSignal(
      runId,
      { id: "sig-1", type: "github.check_suite", payload: {}, occurredAt: currentTime },
      currentTime,
    );
    assert.equal((await db.peekV2WorkflowSignals(runId)).length, 1);
    await store.transitionState({
      runId,
      expectedStatus: ["running", "waiting"],
      next: { kind: "end", end: { status: "succeeded", finishOutcome: "success" } },
      now: currentTime,
    });
    assert.equal((await db.peekV2WorkflowSignals(runId)).length, 0);
  });

  it("executes github.get_pr inside a deployed v2 workflow, passing metadata to the next state and routing 404 to not_found", async () => {
    const fx = await createGitHubV2Fixture();
    try {
      const yaml = `version: 2
name: lookup-pr-workflow
on:
  - event: manual.run
    next: lookup
states:
  lookup:
    kind: github.get_pr
    input:
      connection: getpaseo
      repo: getpaseo/paseo
      pr_number: "\${{ event.pr_number }}"
    on:
      found:
        next: inspect
      not_found:
        finish: failed
        reason: pr_missing
  inspect:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/paseo
    agent:
      provider: codex
    prompt: "sha=\${{ steps.lookup.outputs.head_sha }} base=\${{ steps.lookup.outputs.base_ref }} head=\${{ steps.lookup.outputs.head_ref }} draft=\${{ steps.lookup.outputs.draft }}"
    on:
      ok:
        finish: success
`;
      const { trigger } = await fx.triggerStore.save({ yaml, userId: fx.userId });
      const ghClient = new InjectableGitHubApiClient();
      ghClient.pr = {
        number: 77,
        state: "open",
        merged: false,
        draft: true,
        headSha: "sha-lookup-77",
        headRef: "feat/lookup",
        baseRef: "release/v2",
        headRepoFullName: "getpaseo/paseo",
        baseRepoFullName: "getpaseo/paseo",
        mergeable: null,
        mergeableState: "unknown",
      };
      const launchedPrompts: string[] = [];
      const currentTime = new Date("2026-10-01T18:00:00.000Z");
      const { handler, v2Engine } = createDispatcherWithEngine({
        database: fx.database,
        entitlements: fx.entitlements,
        integrations: [createGitHubWorkflowIntegration({ client: ghClient })],
        dispatchableDaemonIds: () => [fx.daemonId],
        now: () => currentTime,
        dispatchLaunchMachineIntent: async (intent: LaunchMachineIntent) => {
          launchedPrompts.push(intent.prompt);
          const execution = await fx.database.findAgentExecutionByWorkflowStepRunId(
            intent.workflowStepRunId!,
          );
          return { execution };
        },
      });

      const startManual = async (deliveryId: string, prNumber: number) => {
        const persisted = await fx.database.persistManualEvent({
          organizationId: fx.organizationId,
          projectId: trigger.runtimeProjectId,
          deliveryId,
          source: "manual.run",
          payload: { trigger: "lookup-pr-workflow", pr_number: prNumber },
          receivedAt: currentTime,
        });
        assert.equal(persisted.status, "accepted");
        await handler(persisted.event);
        const [run] = await fx.database.findTriggerRunsByProviderEventReceiptId(
          persisted.event.providerEventReceiptId,
        );
        assert.ok(run?.outcome === "accepted");
        return run.id;
      };

      const foundRunId = await startManual("lookup-found", 77);
      await v2Engine.processAvailable();
      assert.equal(
        launchedPrompts[0],
        "sha=sha-lookup-77 base=release/v2 head=feat/lookup draft=true",
      );
      const foundSteps = await fx.database.listWorkflowStepRunsForTriggerRun(foundRunId);
      const foundLookup = foundSteps.find((s) => s.stepId === "lookup");
      assert.equal(foundLookup?.status, "succeeded");
      assert.equal(foundLookup?.outcome, "found");

      ghClient.getPullRequestError = new GitHubPullRequestNotFoundError("getpaseo", "paseo", 999);
      const missingRunId = await startManual("lookup-missing", 999);
      await v2Engine.processAvailable();
      const missingRun = await fx.database.findTriggerRunById(missingRunId);
      assert.equal(missingRun?.outcome, "accepted");
      assert.equal(missingRun?.status, "failed");
      assert.equal(missingRun?.failureReason, "pr_missing");
    } finally {
      await fx.close();
    }
  });
});
