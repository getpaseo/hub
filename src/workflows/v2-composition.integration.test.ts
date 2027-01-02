import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { describe, it, onTestFinished } from "vitest";
import { createHubApplication } from "../app.js";
import { OrganizationApiKeys } from "../auth/api-keys.js";
import { OrganizationCliCredentials } from "../auth/cli-credentials.js";
import { PublicCredentialAuthenticator } from "../auth/public-credentials.js";
import { createDaemonModule } from "../daemons/index.js";
import { createDatabase } from "../db/pg.js";
import { postgresDatabaseRuntime } from "../db/runtime/index.js";
import { createDispatcherWithEngine } from "../dispatcher/index.js";
import { createMockWorkflowIntegration } from "../integrations/mock/index.js";
import {
  InstalledTriggerSchema,
  ProblemSchema,
  ValidatedTriggerSchema,
} from "../public-api/contracts.js";
import { authorityWithoutCredentials, fakeDaemonConnection } from "../test-utils/fake-daemon.js";
import { createWorkflowV2Fixture } from "../test-utils/workflow-v2-fixture.js";
import { TriggerDocumentError } from "../triggers/configuration/index.js";
import { OrganizationTriggerStore } from "../triggers/store.js";
import { activityQuery } from "../activity/query-contract.js";

const START = new Date("2026-10-01T12:00:00.000Z");

function hasTriggerIssue(expectedSubstring: string) {
  return (error: unknown): boolean =>
    error instanceof TriggerDocumentError &&
    error.issues.some((issue) => issue.message.includes(expectedSubstring));
}

async function createCompositionHub() {
  const fx = await createWorkflowV2Fixture();
  onTestFinished(() => fx.close());
  const integrations = [createMockWorkflowIntegration()];
  const triggerStore = new OrganizationTriggerStore(
    fx.database,
    fx.organizationId,
    { validateAgentConfiguration: async () => ({ valid: true as const }) },
    { enabledIntegrations: new Set(integrations.map((item) => item.id)) },
  );
  const world = { now: START };
  const clock = { now: () => world.now.getTime(), schedule: () => () => {} };
  const connection = fakeDaemonConnection();
  const launched: { runId: string; stepRunId: string; prompt: string; executionId: string }[] = [];
  const cancelledExecutionIds: string[] = [];
  const executionAuthority = authorityWithoutCredentials();
  const daemonModule = createDaemonModule({
    database: fx.database,
    connectionForDaemon: (daemonId) => (daemonId === fx.daemonId ? connection : undefined),
    executionAuthority,
    publicBaseUrl: "https://hub.test",
    completionTokenSecret: "test-completion-secret",
    providers: [],
    test: { deadlineClock: clock },
  });
  onTestFinished(() => daemonModule.lifecycle.stop());

  const { handler, v2Engine } = createDispatcherWithEngine({
    database: fx.database,
    entitlements: fx.entitlements,
    executionAuthority,
    integrations,
    dispatchableDaemonIds: () => [fx.daemonId],
    now: () => world.now,
    dispatchLaunchMachineIntent: async (intent, secrets) => {
      const result = await daemonModule.lifecycle.handoffLaunchMachineIntent(intent, secrets);
      const exec = await fx.database.findAgentExecutionByWorkflowStepRunId(
        intent.workflowStepRunId!,
      );
      launched.push({
        runId: intent.triggerRunId,
        stepRunId: intent.workflowStepRunId ?? "",
        prompt: intent.prompt,
        executionId: exec!.id,
      });
      return result;
    },
    onCancelExecution: async (execution) => {
      cancelledExecutionIds.push(execution.id);
      await daemonModule.lifecycle.recoverWorkflowDeadlineExecutions([execution.id]);
    },
  });

  const completeAgent = async (
    executionId: string,
    options: {
      outcome?: string;
      output?: Record<string, unknown>;
      status?: "succeeded" | "failed";
    },
  ) => {
    const status = options.status ?? "succeeded";
    await fx.database.completeWorkflowAgentExecution({
      executionId,
      executionStatus: status,
      stepStatus: status,
      ...(options.outcome === undefined ? {} : { outcome: options.outcome }),
      result: {
        ...(options.outcome === undefined ? {} : { outcome: options.outcome }),
        ...(options.output === undefined ? {} : { output: options.output }),
      },
      stepOutput: options.output ?? {},
      observedAt: world.now,
    });
    await v2Engine.processAvailable();
  };

  return {
    fx,
    triggerStore,
    world,
    handler,
    v2Engine,
    launched,
    cancelledExecutionIds,
    completeAgent,
    tick: (ms: number) => {
      world.now = new Date(world.now.getTime() + ms);
    },
    runManual: async (projectId: string, trigger: string, input: Record<string, unknown>) => {
      const accepted = await fx.database.persistManualEvent({
        organizationId: fx.organizationId,
        projectId,
        deliveryId: `manual-${randomUUID()}`,
        source: "manual.run",
        payload: { trigger, input },
        receivedAt: world.now,
      });
      assert.equal(accepted.status, "accepted");
      await handler(accepted.event);
      await v2Engine.processAvailable();
      const [run] = await fx.database.findTriggerRunsByProviderEventReceiptId(
        accepted.event.providerEventReceiptId,
      );
      return run!.id;
    },
  };
}

const REVIEW_CALLEE_YAML = `version: 2
name: pr_review
on:
  - event: workflow.call
    next: check_draft
  - event: manual.run
    next: check_draft
inputs:
  pr_number:
    type: number
    required: true
  head_sha:
    type: string
    required: true
  is_draft:
    type: boolean
    default: false
key: "pr-\${{ inputs.pr_number }}-\${{ inputs.head_sha }}"
on_conflict:
  active: keep
  success: keep
states:
  check_draft:
    kind: branch
    cases:
      - if: "\${{ inputs.is_draft }}"
        finish: skipped
        outcome: draft_pr
        reason: "PR is still draft"
    else:
      next: review
  review:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Review PR #\${{ inputs.pr_number }} at \${{ inputs.head_sha }}"
    outcomes: [approved, changes_requested]
    on:
      approved:
        finish: success
        outcome: approved
        outputs:
          verdict: "ship"
      changes_requested:
        finish: success
        outcome: changes_requested
        outputs:
          verdict: "rework"
    on_error:
      finish: failed
      reason: "review_error"
`;

const ISSUE_CALLER_YAML = `version: 2
name: issue_runner
on:
  - event: manual.run
    next: call_review
inputs:
  pr_number:
    type: number
    required: true
  head_sha:
    type: string
    required: true
  is_draft:
    type: boolean
    default: false
states:
  call_review:
    kind: workflow
    workflow: pr_review
    inputs:
      pr_number: "\${{ inputs.pr_number }}"
      head_sha: "\${{ inputs.head_sha }}"
      is_draft: "\${{ inputs.is_draft }}"
    on:
      approved:
        finish: success
        outcome: shipped
        outputs:
          from_callee: "\${{ steps.call_review.outputs.verdict }}"
      changes_requested:
        finish: success
        outcome: needs_rework
      draft_pr:
        finish: skipped
        outcome: skipped_draft
    on_error:
      finish: success
      outcome: recovered_from_error
`;

const FORCE_REVIEW_CALLER_YAML = `version: 2
name: review_request
on:
  - event: manual.run
    next: force_review
inputs:
  pr_number:
    type: number
    required: true
  head_sha:
    type: string
    required: true
states:
  force_review:
    kind: workflow
    workflow: pr_review
    inputs:
      pr_number: "\${{ inputs.pr_number }}"
      head_sha: "\${{ inputs.head_sha }}"
    on_conflict:
      success: replace
    on:
      "*":
        finish: success
        outcome: done
    on_error:
      finish: failed
      reason: "force_failed"
`;

describe("v2 workflow composition end-to-end (PGlite)", () => {
  it("runs cross-project kind: workflow calls: joins active, reuses succeeded, ignores skipped/failed, and honors success: replace", async () => {
    const hub = await createCompositionHub();
    const { trigger: calleeTrigger } = await hub.triggerStore.save({
      yaml: REVIEW_CALLEE_YAML,
      userId: hub.fx.userId,
    });
    const { trigger: callerTrigger } = await hub.triggerStore.save({
      yaml: ISSUE_CALLER_YAML,
      userId: hub.fx.userId,
    });
    const { trigger: forceTrigger } = await hub.triggerStore.save({
      yaml: FORCE_REVIEW_CALLER_YAML,
      userId: hub.fx.userId,
    });
    assert.notEqual(calleeTrigger.runtimeProjectId, callerTrigger.runtimeProjectId);

    // 1. Caller 1 starts callee run for (PR 42, sha-1); Caller 2 joins the same active run.
    const caller1 = await hub.runManual(callerTrigger.runtimeProjectId, "issue_runner", {
      pr_number: 42,
      head_sha: "sha-1",
    });
    hub.tick(1_000);
    const caller2 = await hub.runManual(callerTrigger.runtimeProjectId, "issue_runner", {
      pr_number: 42,
      head_sha: "sha-1",
    });
    // Only ONE review agent launched across both callers!
    assert.equal(hub.launched.length, 1);
    const firstLaunch = hub.launched[0]!;
    assert.equal(firstLaunch.prompt, "Review PR #42 at sha-1");
    const reviewExec1 = firstLaunch.executionId;

    // Complete review -> both callers wake and finish with callee outcome & outputs.
    hub.tick(5_000);
    await hub.completeAgent(reviewExec1, { outcome: "approved" });

    for (const callerId of [caller1, caller2]) {
      const rec = await hub.fx.database.findTriggerRunById(callerId);
      assert.ok(rec?.outcome === "accepted");
      assert.equal(rec.status, "succeeded");
      assert.equal(rec.finishOutcome, "shipped");
    }

    // 2. Caller 3 calls (PR 42, sha-1) again -> reuses latest succeeded immediately (zero new agent launch!).
    hub.tick(5_000);
    const caller3 = await hub.runManual(callerTrigger.runtimeProjectId, "issue_runner", {
      pr_number: 42,
      head_sha: "sha-1",
    });
    assert.equal(hub.launched.length, 1);
    const rec3 = await hub.fx.database.findTriggerRunById(caller3);
    assert.ok(rec3?.outcome === "accepted");
    assert.equal(rec3.status, "succeeded");
    assert.equal(rec3.finishOutcome, "shipped");

    // 3. Force caller passes `{ success: replace }` -> starts a brand new review run for (PR 42, sha-1)!
    hub.tick(5_000);
    const forceRun = await hub.runManual(forceTrigger.runtimeProjectId, "review_request", {
      pr_number: 42,
      head_sha: "sha-1",
    });
    assert.equal(hub.launched.length, 2);
    hub.tick(5_000);
    await hub.completeAgent(hub.launched[1]!.executionId, { outcome: "changes_requested" });
    const forceRec = await hub.fx.database.findTriggerRunById(forceRun);
    assert.ok(forceRec?.outcome === "accepted");
    assert.equal(forceRec.status, "succeeded");

    // 4. Draft PR finishes `skipped` (notifyTerminal = false), caller routes `draft_pr`, and a
    //    subsequent non-draft call on the same key is NOT blocked by `success: keep`!
    hub.tick(5_000);
    const draftCaller = await hub.runManual(callerTrigger.runtimeProjectId, "issue_runner", {
      pr_number: 99,
      head_sha: "sha-draft",
      is_draft: true,
    });
    assert.equal(hub.launched.length, 2); // branch skipped, zero agent launched
    const draftRec = await hub.fx.database.findTriggerRunById(draftCaller);
    assert.ok(draftRec?.outcome === "accepted");
    assert.equal(draftRec.status, "skipped");
    assert.equal(draftRec.finishOutcome, "skipped_draft");
    assert.equal(draftRec.terminalNotificationPendingAt, null);

    // Non-draft call on same key starts a fresh review!
    hub.tick(5_000);
    const readyCaller = await hub.runManual(callerTrigger.runtimeProjectId, "issue_runner", {
      pr_number: 99,
      head_sha: "sha-draft",
      is_draft: false,
    });
    assert.equal(hub.launched.length, 3);
    hub.tick(5_000);
    await hub.completeAgent(hub.launched[2]!.executionId, { outcome: "approved" });
    const readyRec = await hub.fx.database.findTriggerRunById(readyCaller);
    assert.ok(readyRec?.outcome === "accepted");
    assert.equal(readyRec.status, "succeeded");

    // 5. Failed callee run is also never reused by `success: keep`.
    hub.tick(5_000);
    const failCaller1 = await hub.runManual(callerTrigger.runtimeProjectId, "issue_runner", {
      pr_number: 100,
      head_sha: "sha-fail",
    });
    assert.equal(hub.launched.length, 4);
    hub.tick(5_000);
    await hub.completeAgent(hub.launched[3]!.executionId, { status: "failed" });
    const failRec1 = await hub.fx.database.findTriggerRunById(failCaller1);
    assert.ok(failRec1?.outcome === "accepted");
    assert.equal(failRec1.status, "succeeded");
    assert.equal(failRec1.finishOutcome, "recovered_from_error");

    hub.tick(5_000);
    await hub.runManual(callerTrigger.runtimeProjectId, "issue_runner", {
      pr_number: 100,
      head_sha: "sha-fail",
    });
    assert.equal(hub.launched.length, 5); // started fresh!
  });

  it("routes disabled target, unmapped callee outcome, and deleted target (ON DELETE SET NULL) to on_error", async () => {
    const hub = await createCompositionHub();
    const { trigger: calleeTrigger } = await hub.triggerStore.save({
      yaml: REVIEW_CALLEE_YAML,
      userId: hub.fx.userId,
    });
    const { trigger: callerTrigger } = await hub.triggerStore.save({
      yaml: ISSUE_CALLER_YAML,
      userId: hub.fx.userId,
    });

    // 1. Disable callee (callee-side warn-only, never hard-blocked!) -> caller routes to on_error.
    const disabledSave = await hub.triggerStore.save({
      triggerId: calleeTrigger.id,
      yaml: REVIEW_CALLEE_YAML.replace("name: pr_review", "name: pr_review\nenabled: false"),
      userId: hub.fx.userId,
    });
    assert.ok((disabledSave.warnings?.length ?? 0) > 0);
    assert.match(disabledSave.warnings![0]!, /disabled/u);

    const disabledCallRun = await hub.runManual(callerTrigger.runtimeProjectId, "issue_runner", {
      pr_number: 7,
      head_sha: "sha-disabled",
    });
    const disabledRec = await hub.fx.database.findTriggerRunById(disabledCallRun);
    assert.ok(disabledRec?.outcome === "accepted");
    assert.equal(disabledRec.status, "succeeded");
    assert.equal(disabledRec.finishOutcome, "recovered_from_error");

    // 2. Re-enable callee with a NEW unmapped outcome `stale_pr` (warn-only!) -> caller routes to on_error.
    const updatedCalleeYaml = REVIEW_CALLEE_YAML.replace("outcome: draft_pr", "outcome: stale_pr");
    const updatedSave = await hub.triggerStore.save({
      triggerId: calleeTrigger.id,
      yaml: updatedCalleeYaml,
      userId: hub.fx.userId,
    });
    assert.ok((updatedSave.warnings?.length ?? 0) > 0);
    assert.match(updatedSave.warnings![0]!, /stale_pr/u);

    hub.tick(5_000);
    const unmappedRun = await hub.runManual(callerTrigger.runtimeProjectId, "issue_runner", {
      pr_number: 8,
      head_sha: "sha-unmapped",
      is_draft: true,
    });
    const unmappedRec = await hub.fx.database.findTriggerRunById(unmappedRun);
    assert.ok(unmappedRec?.outcome === "accepted");
    assert.equal(unmappedRec.status, "succeeded");
    assert.equal(unmappedRec.finishOutcome, "recovered_from_error");

    // 3. Target deleted mid-flight (`ON DELETE SET NULL`) + worker recovery wakes caller -> routes to on_error.
    hub.tick(5_000);
    const deletedTargetCaller = await hub.runManual(
      callerTrigger.runtimeProjectId,
      "issue_runner",
      {
        pr_number: 9,
        head_sha: "sha-del",
      },
    );
    assert.equal(hub.launched.length, 1);
    const targetRunId = hub.launched[0]!.runId;

    // Delete target run's agent execution and target run directly in SQL -> workflow_waits.target_run_id becomes NULL.
    await hub.fx.runtime.query(
      `delete from agent_executions where workflow_step_run_id in (select id from workflow_step_runs where trigger_run_id = $1)`,
      [targetRunId],
    );
    await hub.fx.runtime.query(`delete from trigger_runs where id = $1`, [targetRunId]);
    await hub.fx.database.deleteWorkflowWakeup(deletedTargetCaller);

    hub.tick(5_000);
    await hub.v2Engine.processAvailable();
    const deletedRec = await hub.fx.database.findTriggerRunById(deletedTargetCaller);
    assert.ok(deletedRec?.outcome === "accepted");
    assert.equal(deletedRec.status, "succeeded");
    assert.equal(deletedRec.finishOutcome, "recovered_from_error");
  });

  it("migrates waiting callers, cancels old open gates, and stops old agent atomically on replace", async () => {
    const hub = await createCompositionHub();
    const replaceableCalleeYaml = `version: 2
name: pr_review
on:
  - event: workflow.call
    next: review
  - event: manual.run
    next: review
inputs:
  pr_number:
    type: number
    required: true
  head_sha:
    type: string
    required: true
key: "pr-\${{ inputs.pr_number }}-\${{ inputs.head_sha }}"
on_conflict:
  active: replace
  success: keep
states:
  review:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Review PR #\${{ inputs.pr_number }}"
    outcomes: [approved, changes_requested]
    on:
      approved:
        finish: success
        outcome: approved
      changes_requested:
        finish: success
        outcome: changes_requested
`;
    const { trigger: calleeTrigger } = await hub.triggerStore.save({
      yaml: replaceableCalleeYaml,
      userId: hub.fx.userId,
    });
    const { trigger: callerTrigger } = await hub.triggerStore.save({
      yaml: ISSUE_CALLER_YAML.replace(
        "      draft_pr:\n        finish: skipped\n        outcome: skipped_draft\n",
        "",
      ),
      userId: hub.fx.userId,
    });

    // Caller starts target run 1.
    const callerId = await hub.runManual(callerTrigger.runtimeProjectId, "issue_runner", {
      pr_number: 55,
      head_sha: "sha-55",
    });
    assert.equal(hub.launched.length, 1);
    const exec1 = hub.launched[0]!.executionId;
    const targetRun1Id = hub.launched[0]!.runId;

    // Manual trigger replaces target run 1 with target run 2 on the same key.
    hub.tick(2_000);
    const targetRun2Id = await hub.runManual(calleeTrigger.runtimeProjectId, "pr_review", {
      pr_number: 55,
      head_sha: "sha-55",
    });
    assert.notEqual(targetRun1Id, targetRun2Id);
    assert.equal(hub.launched.length, 2);
    assert.ok(hub.cancelledExecutionIds.includes(exec1));

    // Caller is STILL waiting, now pointing at targetRun2Id (NOT failed by targetRun1's cancellation!).
    const callerSnap = await hub.fx.database
      .workflowStore({ organizationId: hub.fx.organizationId })
      .loadRun(callerId);
    assert.equal(callerSnap?.status, "waiting");
    const wait = callerSnap?.attempts[0]?.wait;
    assert.equal(wait?.kind, "workflow");
    assert.equal(wait.targetRunId, targetRun2Id);

    // Completing target run 2 wakes and completes caller!
    hub.tick(2_000);
    await hub.completeAgent(hub.launched[1]!.executionId, { outcome: "approved" });
    const callerFinal = await hub.fx.database.findTriggerRunById(callerId);
    assert.ok(callerFinal?.outcome === "accepted");
    assert.equal(callerFinal.status, "succeeded");
    assert.equal(callerFinal.finishOutcome, "shipped");
  });

  it("recovers a waiting caller via recoverV2WorkflowWakeups if worker crashed after callee finished", async () => {
    const hub = await createCompositionHub();
    await hub.triggerStore.save({ yaml: REVIEW_CALLEE_YAML, userId: hub.fx.userId });
    const { trigger: callerTrigger } = await hub.triggerStore.save({
      yaml: ISSUE_CALLER_YAML,
      userId: hub.fx.userId,
    });

    const callerId = await hub.runManual(callerTrigger.runtimeProjectId, "issue_runner", {
      pr_number: 71,
      head_sha: "sha-71",
    });
    assert.equal(hub.launched.length, 1);
    const calleeRunId = hub.launched[0]!.runId;

    // Simulate worker ending callee directly and losing the wakeup before caller runs.
    await hub.fx.database.workflowStore({ organizationId: hub.fx.organizationId }).transitionState({
      runId: calleeRunId,
      expectedStatus: ["running"],
      next: { kind: "end", end: { status: "succeeded", finishOutcome: "approved" } },
      now: hub.world.now,
    });
    await hub.fx.database.deleteWorkflowWakeup(callerId);

    hub.tick(5_000);
    await hub.v2Engine.processAvailable();

    const callerFinal = await hub.fx.database.findTriggerRunById(callerId);
    assert.ok(callerFinal?.outcome === "accepted");
    assert.equal(callerFinal.status, "succeeded");
    assert.equal(callerFinal.finishOutcome, "shipped");
  });

  it("enforces org-locked deploy validation (caller-hard, callee-warn) and exposes skipped + warnings in Public API & Activity", async () => {
    const hub = await createCompositionHub();

    // 1. Caller referencing missing target -> hard error.
    await assert.rejects(
      () => hub.triggerStore.save({ yaml: ISSUE_CALLER_YAML, userId: hub.fx.userId }),
      hasTriggerIssue('target workflow "pr_review" does not exist'),
    );

    // 2. Target without `workflow.call` -> hard error.
    const noCallTriggerYaml = `version: 2
name: pr_review
on:
  - event: manual.run
    next: check
states:
  check:
    kind: branch
    cases:
      - if: "false"
        finish: failed
    else:
      finish: success
      outcome: approved
`;
    const { trigger: callee } = await hub.triggerStore.save({
      yaml: noCallTriggerYaml,
      userId: hub.fx.userId,
    });
    await assert.rejects(
      () => hub.triggerStore.save({ yaml: ISSUE_CALLER_YAML, userId: hub.fx.userId }),
      hasTriggerIssue("does not declare a workflow.call trigger"),
    );

    // 3. Valid callee deployed.
    await hub.triggerStore.save({
      triggerId: callee.id,
      yaml: REVIEW_CALLEE_YAML,
      userId: hub.fx.userId,
    });

    // 4. Caller missing required input -> hard error.
    const missingInputCaller = ISSUE_CALLER_YAML.replace(
      '      head_sha: "${{ inputs.head_sha }}"\n',
      "",
    );
    await assert.rejects(
      () => hub.triggerStore.save({ yaml: missingInputCaller, userId: hub.fx.userId }),
      hasTriggerIssue('missing required input "head_sha"'),
    );

    // 5. Caller missing an outcome without `*` -> hard error.
    const unmappedOutcomeCaller = ISSUE_CALLER_YAML.replace(
      "      draft_pr:\n        finish: skipped\n        outcome: skipped_draft\n",
      "",
    );
    await assert.rejects(
      () => hub.triggerStore.save({ yaml: unmappedOutcomeCaller, userId: hub.fx.userId }),
      hasTriggerIssue('unhandled outcome "draft_pr"'),
    );

    // 6. Caller overriding `on_conflict` to produce `active: queue` + `success: keep` -> hard error (Gotcha #5).
    const queuedCalleeYaml = `version: 2
name: queued_worker
on:
  - event: workflow.call
    next: done
key: "job-\${{ inputs.id }}"
on_conflict:
  active: queue
  success: replace
inputs:
  id:
    type: string
    required: true
states:
  done:
    kind: branch
    cases:
      - if: "false"
        finish: failed
    else:
      finish: success
      outcome: ok
`;
    await hub.triggerStore.save({ yaml: queuedCalleeYaml, userId: hub.fx.userId });
    const queueKeepCaller = `version: 2
name: bad_conflict_caller
on:
  - event: manual.run
    next: run_job
states:
  run_job:
    kind: workflow
    workflow: queued_worker
    inputs:
      id: "1"
    on_conflict:
      success: keep
    on:
      ok:
        finish: success
`;
    await assert.rejects(
      () => hub.triggerStore.save({ yaml: queueKeepCaller, userId: hub.fx.userId }),
      hasTriggerIssue("active: queue with success: keep"),
    );

    // 7. Cycle detection (`A -> B -> A`) -> hard error.
    const wfB = `version: 2
name: wf_b
on:
  - event: workflow.call
    next: ok
states:
  ok:
    kind: branch
    cases:
      - if: "false"
        finish: failed
    else:
      finish: success
      outcome: ok
`;
    const { trigger: trigB } = await hub.triggerStore.save({
      yaml: wfB,
      userId: hub.fx.userId,
    });
    const wfA = `version: 2
name: wf_a
on:
  - event: workflow.call
    next: call_b
states:
  call_b:
    kind: workflow
    workflow: wf_b
    inputs: {}
    on:
      ok:
        finish: success
        outcome: ok
`;
    await hub.triggerStore.save({ yaml: wfA, userId: hub.fx.userId });
    const cyclicB = `version: 2
name: wf_b
on:
  - event: workflow.call
    next: call_a
states:
  call_a:
    kind: workflow
    workflow: wf_a
    inputs: {}
    on:
      ok:
        finish: success
        outcome: ok
`;
    await assert.rejects(
      () => hub.triggerStore.save({ triggerId: trigB.id, yaml: cyclicB, userId: hub.fx.userId }),
      hasTriggerIssue("workflow call cycle detected"),
    );

    // 7b. Renaming trigger A -> B by ID while calling A must reject (old A is gone) and renaming
    // a callee warns callers targeting the old name.
    const renameSelfCall = `version: 2
name: wf_b_renamed
on:
  - event: manual.run
    next: call_old
states:
  call_old:
    kind: workflow
    workflow: wf_b
    inputs: {}
    on:
      ok:
        finish: success
`;
    await assert.rejects(
      () =>
        hub.triggerStore.save({
          triggerId: trigB.id,
          yaml: renameSelfCall,
          userId: hub.fx.userId,
        }),
      hasTriggerIssue('target workflow "wf_b" does not exist'),
    );
    const renameCalleeValid = `version: 2
name: wf_b_renamed
on:
  - event: workflow.call
    next: ok
states:
  ok:
    kind: branch
    cases:
      - if: "false"
        finish: failed
    else:
      finish: success
      outcome: ok
`;
    const renamedCallee = await hub.triggerStore.validate(renameCalleeValid, {
      triggerId: trigB.id,
    });
    assert.ok(
      "warnings" in renamedCallee &&
        renamedCallee.warnings?.some((w) => w.includes("wf_a") && w.includes("wf_b")),
      `expected rename warning for wf_a calling wf_b, got: ${JSON.stringify(renamedCallee)}`,
    );

    // 8. Manual run trigger.inputs mapping is owned solely by resolveWorkflowStart:
    // - CLI omitted flag lets trigger.inputs mapping win over declared default
    // - explicit CLI override wins over trigger.inputs mapping
    // - missing mapping value falls back to declared default
    const mappedChoiceYaml = `version: 2
name: mapped_choice_wf
on:
  - event: manual.run
    next: done_step
    inputs:
      tier: "\${{ event.actor }}"
inputs:
  tier:
    type: string
    default: silver
    choices: [gold, silver]
states:
  done_step:
    kind: branch
    cases:
      - if: "inputs.tier == 'gold'"
        finish: success
    else:
      finish: skipped
`;
    const { trigger: mappedTrigger } = await hub.triggerStore.save({
      yaml: mappedChoiceYaml,
      userId: hub.fx.userId,
    });

    // 8a. CLI omitted flag -> uses trigger.inputs mapping ("gold"), NOT declared default ("silver").
    const cliMapped = await hub.fx.database.persistManualEvent({
      organizationId: hub.fx.organizationId,
      projectId: mappedTrigger.runtimeProjectId,
      deliveryId: "manual-cli-mapped",
      source: "manual.run",
      payload: { trigger: "mapped_choice_wf", actor: "gold", input: "" },
      receivedAt: hub.world.now,
    });
    assert.equal(cliMapped.status, "accepted");
    await hub.handler(cliMapped.event);
    await hub.v2Engine.processAvailable();
    const [cliMappedRun] = await hub.fx.database.findTriggerRunsByProviderEventReceiptId(
      cliMapped.event.providerEventReceiptId,
    );
    assert.equal(cliMappedRun?.outcome, "accepted");
    assert.equal(cliMappedRun.status, "succeeded");
    assert.deepEqual(cliMappedRun.inputs, { tier: "gold" });

    // 8b. Explicit CLI flag ("tier=silver") overrides trigger.inputs mapping ("gold").
    const cliOverride = await hub.fx.database.persistManualEvent({
      organizationId: hub.fx.organizationId,
      projectId: mappedTrigger.runtimeProjectId,
      deliveryId: "manual-cli-override",
      source: "manual.run",
      payload: { trigger: "mapped_choice_wf", actor: "gold", input: "tier=silver" },
      receivedAt: hub.world.now,
    });
    assert.equal(cliOverride.status, "accepted");
    await hub.handler(cliOverride.event);
    await hub.v2Engine.processAvailable();
    const [cliOverrideRun] = await hub.fx.database.findTriggerRunsByProviderEventReceiptId(
      cliOverride.event.providerEventReceiptId,
    );
    assert.equal(cliOverrideRun?.outcome, "accepted");
    assert.equal(cliOverrideRun.status, "skipped");
    assert.deepEqual(cliOverrideRun.inputs, { tier: "silver" });

    // 8c. Missing mapping value (event.actor omitted -> null) falls back to declared default ("silver").
    const cliFallback = await hub.fx.database.persistManualEvent({
      organizationId: hub.fx.organizationId,
      projectId: mappedTrigger.runtimeProjectId,
      deliveryId: "manual-cli-default-fallback",
      source: "manual.run",
      payload: { trigger: "mapped_choice_wf", input: "" },
      receivedAt: hub.world.now,
    });
    assert.equal(cliFallback.status, "accepted");
    await hub.handler(cliFallback.event);
    await hub.v2Engine.processAvailable();
    const [cliFallbackRun] = await hub.fx.database.findTriggerRunsByProviderEventReceiptId(
      cliFallback.event.providerEventReceiptId,
    );
    assert.equal(cliFallbackRun?.outcome, "accepted");
    assert.equal(cliFallbackRun.status, "skipped");
    assert.deepEqual(cliFallbackRun.inputs, { tier: "silver" });

    // 9. Exercise real HTTP POST /api/v1/triggers/{validate,install} and /api/v1/manual-runs
    // through createHubApplication, scoping app.hub's lifecycle strictly to the HTTP requests so
    // its background worker never competes with fixture-driven hub.v2Engine runs.
    const { trigger: callerTrigger } = await hub.triggerStore.save({
      yaml: ISSUE_CALLER_YAML,
      userId: hub.fx.userId,
    });
    const apiKeys = new OrganizationApiKeys(hub.fx.runtime, hub.fx.locks);
    const cliCredentials = new OrganizationCliCredentials(hub.fx.runtime);
    const authenticator = new PublicCredentialAuthenticator(apiKeys, cliCredentials);
    const key = await apiKeys.create(hub.fx.organizationId, hub.fx.userId, "comp-key", [
      "configuration:validate",
      "configuration:install",
      "runs:dispatch",
    ]);
    const app = createHubApplication({
      database: hub.fx.database,
      entitlements: hub.fx.entitlements,
      enableTestWorkflowIntegration: true,
      publicApi: { status: "enabled", authenticator },
    });
    const postPublic = (path: string, body: unknown) =>
      app.publicApi.handle(
        new Request(`https://hub.test${path}`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${key.secret}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        }),
      );

    await app.hub.start();
    try {
      const warnYaml = wfB.replace("outcome: ok", "outcome: changed_ok");
      const validateRes = await postPublic("/api/v1/triggers/validate", { yaml: warnYaml });
      assert.equal(validateRes.status, 200, await validateRes.clone().text());
      const validatedBody = ValidatedTriggerSchema.parse(await validateRes.json());
      assert.ok(
        validatedBody.warnings?.some((w) => w.includes("wf_a") && w.includes("changed_ok")),
        `expected caller warning from /api/v1/triggers/validate, got: ${JSON.stringify(validatedBody)}`,
      );

      const installRes = await postPublic("/api/v1/triggers/install", { yaml: warnYaml });
      assert.equal(installRes.status, 201, await installRes.clone().text());
      const installedBody = InstalledTriggerSchema.parse(await installRes.json());
      assert.ok(
        installedBody.warnings?.some((w) => w.includes("wf_a") && w.includes("changed_ok")),
        `expected caller warning from /api/v1/triggers/install, got: ${JSON.stringify(installedBody)}`,
      );

      // Invalid object or mapped inputs return HTTP 400 invalid_input (never retryable 409) and
      // replays stay 400.
      const badObjectRes = await postPublic("/api/v1/manual-runs", {
        projectSlug: "ignored",
        trigger: "mapped_choice_wf",
        actor: "gold",
        deliveryKey: "http-bad-object-input",
        input: { tier: "bronze" },
      });
      assert.equal(badObjectRes.status, 400, await badObjectRes.clone().text());
      const badObjectProblem = ProblemSchema.parse(await badObjectRes.json());
      assert.equal(badObjectProblem.code, "invalid_input");

      const badMappedRes = await postPublic("/api/v1/manual-runs", {
        projectSlug: "ignored",
        trigger: "mapped_choice_wf",
        actor: "bronze",
        deliveryKey: "http-bad-mapped-input",
        input: {},
      });
      assert.equal(badMappedRes.status, 400, await badMappedRes.clone().text());
      const badMappedProblem = ProblemSchema.parse(await badMappedRes.json());
      assert.equal(badMappedProblem.code, "invalid_input");

      const badMappedReplay = await postPublic("/api/v1/manual-runs", {
        projectSlug: "ignored",
        trigger: "mapped_choice_wf",
        actor: "bronze",
        deliveryKey: "http-bad-mapped-input",
        input: {},
      });
      assert.equal(badMappedReplay.status, 400, await badMappedReplay.clone().text());
      assert.equal(ProblemSchema.parse(await badMappedReplay.json()).code, "invalid_input");
    } finally {
      await app.hub.stop();
    }

    // Trigger a skipped run and verify Activity repository lists & counts it as `skipped` (not failed).
    await hub.triggerStore.save({
      triggerId: callee.id,
      yaml: REVIEW_CALLEE_YAML,
      userId: hub.fx.userId,
    });
    const skippedRunId = await hub.runManual(callerTrigger.runtimeProjectId, "issue_runner", {
      pr_number: 201,
      head_sha: "sha-201",
      is_draft: true,
    });
    const page = await hub.fx.database.activity.listRuns(
      hub.fx.organizationId,
      activityQuery({ status: "skipped", range: "all" }),
      hub.world.now,
    );
    assert.ok(page.rows.some((row) => row.id === skippedRunId && row.status === "skipped"));
    const summary = await hub.fx.database.activity.summarize(
      hub.fx.organizationId,
      new Date(START.getTime() - 60_000),
      10,
    );
    assert.ok(summary.statuses.skipped >= 2);
    assert.equal(summary.statuses.failed, 0);
  });

  it("pins a called workflow run to the exact revision whose inputs were resolved even if the callee is redeployed or renamed mid-advance", async () => {
    const hub = await createCompositionHub();
    const calleeV1 = `version: 2
name: pin_callee
on:
  - event: workflow.call
    next: step_v1
states:
  step_v1:
    kind: mock.step
    input:
      outcome: ok
      output:
        ver: 1
    on:
      ok:
        finish: success
        outcome: done
      "*":
        finish: failed
`;
    const callerYaml = `version: 2
name: pin_caller
on:
  - event: manual.run
    next: call_pin
states:
  call_pin:
    kind: workflow
    workflow: pin_callee
    inputs: {}
    on:
      done:
        finish: success
`;
    const { trigger: calleeTrigger } = await hub.triggerStore.save({
      yaml: calleeV1,
      userId: hub.fx.userId,
    });
    const { trigger: callerTrigger } = await hub.triggerStore.save({
      yaml: callerYaml,
      userId: hub.fx.userId,
    });
    const v1Project = await hub.fx.database.findProjectForOrganization(
      hub.fx.organizationId,
      calleeTrigger.runtimeProjectId,
    );
    const v1RevisionId = v1Project!.activeConfigurationRevisionId!;

    // Redeploy and rename pin_callee (removing step_v1) right before callWorkflow executes.
    const calleeV2Renamed = `version: 2
name: pin_callee_renamed
on:
  - event: workflow.call
    next: step_v2
states:
  step_v2:
    kind: mock.step
    input:
      outcome: ok
    on:
      ok:
        finish: success
        outcome: done
      "*":
        finish: failed
`;
    let redeployed = false;
    const origWorkflowStore = hub.fx.database.workflowStore.bind(hub.fx.database);
    hub.fx.database.workflowStore = ((scope) => {
      const store = origWorkflowStore(scope);
      const origCall = store.callWorkflow.bind(store);
      store.callWorkflow = async (input) => {
        if (!redeployed && input.target.workflowId === "pin_callee") {
          redeployed = true;
          await hub.triggerStore.save({
            triggerId: calleeTrigger.id,
            yaml: calleeV2Renamed,
            userId: hub.fx.userId,
          });
        }
        return origCall(input);
      };
      return store;
    }) as typeof hub.fx.database.workflowStore;

    const callerRunId = await hub.runManual(callerTrigger.runtimeProjectId, "pin_caller", {});
    assert.equal(redeployed, true);

    const callerRun = await hub.fx.database.findTriggerRunById(callerRunId);
    assert.equal(callerRun?.outcome, "accepted");
    assert.equal(callerRun.status, "succeeded");

    const calleeRows = await hub.fx.runtime.query<{
      project_id: string;
      configuration_revision_id: string;
      status: string;
    }>(
      `select project_id, configuration_revision_id, status
         from trigger_runs
        where configured_trigger_name = 'pin_callee'`,
    );
    assert.equal(calleeRows.rows.length, 1);
    assert.equal(calleeRows.rows[0]?.project_id, calleeTrigger.runtimeProjectId);
    assert.equal(calleeRows.rows[0]?.configuration_revision_id, v1RevisionId);
    assert.equal(calleeRows.rows[0]?.status, "succeeded");
  });
});

describe("org-locked deploy validation on PostgreSQL under pool concurrency", () => {
  it("serializes concurrent cycle-creating saves and validations on one transaction connection without exhausting the pool", async () => {
    const postgres = await new PostgreSqlContainer("postgres:17-alpine").start();
    onTestFinished(async () => {
      await postgres.stop();
    });
    const bundle = await postgresDatabaseRuntime(postgres.getConnectionUri());
    onTestFinished(() => bundle.runtime.close());
    await bundle.runtime.migrate();
    const database = createDatabase(bundle.runtime, bundle.locks);
    const organizationId = `org_${randomUUID()}`;
    const userId = `user_${randomUUID()}`;
    await bundle.runtime.query(
      `insert into organization (id, name, slug) values ($1, 'Acme', $2)`,
      [organizationId, `acme-${randomUUID().slice(0, 8)}`],
    );
    await bundle.runtime.query(
      `insert into "user" (id, name, email, email_verified) values ($1, 'Tester', $2, true)`,
      [userId, `${userId}@example.test`],
    );
    const store = new OrganizationTriggerStore(database, organizationId, {
      validateAgentConfiguration: async () => ({ valid: true as const }),
    });

    const leaf = (name: string) => `version: 2
name: ${name}
on:
  - event: workflow.call
    next: ok
states:
  ok:
    kind: branch
    cases:
      - if: "false"
        finish: failed
    else:
      finish: success
      outcome: ok
`;
    const calls = (name: string, target: string) => `version: 2
name: ${name}
on:
  - event: workflow.call
    next: call_peer
states:
  call_peer:
    kind: workflow
    workflow: ${target}
    inputs: {}
    on:
      ok:
        finish: success
        outcome: ok
`;

    const { trigger: trigA } = await store.save({ yaml: leaf("race_a"), userId });
    const { trigger: trigB } = await store.save({ yaml: leaf("race_b"), userId });

    // Fire 12 concurrent validations (> default pg pool max=10) alongside two racing saves
    // (race_a -> race_b and race_b -> race_a) that together would introduce a cycle.
    const validations = Array.from({ length: 12 }, () => store.validate(leaf("race_reader")));
    const saveAtoB = store.save({ triggerId: trigA.id, yaml: calls("race_a", "race_b"), userId });
    const saveBtoA = store.save({ triggerId: trigB.id, yaml: calls("race_b", "race_a"), userId });

    const [validationResults, saveResults] = await Promise.all([
      Promise.all(validations),
      Promise.allSettled([saveAtoB, saveBtoA]),
    ]);
    assert.equal(validationResults.length, 12);
    const fulfilled = saveResults.filter((r) => r.status === "fulfilled");
    const rejected = saveResults.filter((r) => r.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.ok(hasTriggerIssue("workflow call cycle detected")(rejected[0]!.reason));
  }, 60_000);
});
