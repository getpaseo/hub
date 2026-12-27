import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it, onTestFinished } from "vitest";
import { activityQuery } from "../activity/query-contract.js";
import { parseProjectConfiguration, ProjectConfigurationStore } from "../configuration/store.js";
import { createDaemonModule } from "../daemons/index.js";
import { createDispatcherWithEngine } from "../dispatcher/index.js";
import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";
import { TriggerDocumentError } from "../triggers/configuration/index.js";
import {
  createGitHubTriggerProvider,
  type GitHubReactionClient,
} from "../triggers/github/provider.js";
import { createManualRunProvider } from "../triggers/manual/provider.js";
import { configuredTriggerEvents } from "../triggers/store.js";
import { authorityWithoutCredentials, fakeDaemonConnection } from "../test-utils/fake-daemon.js";
import {
  connectGitHub,
  createWorkflowV2Fixture,
  type WorkflowV2Fixture,
} from "../test-utils/workflow-v2-fixture.js";

/** Answers each machine launch with the fixture's execution for that step and keeps the intents. */
function recordLaunches(fx: WorkflowV2Fixture) {
  const launched: LaunchMachineIntent[] = [];
  return {
    launched,
    dispatchLaunchMachineIntent: async (intent: LaunchMachineIntent) => {
      assert.ok(intent.workflowStepRunId !== undefined);
      launched.push(intent);
      const execution = await fx.database.findAgentExecutionByWorkflowStepRunId(
        intent.workflowStepRunId,
      );
      return { execution };
    },
  };
}

async function createPGliteFixture() {
  return { ...(await createWorkflowV2Fixture()), now: new Date("2026-10-01T12:00:00.000Z") };
}

const V1_TRIGGER_YAML = `name: legacy-echo
on:
  manual.run: {}
run:
  target:
    daemon: devbox
    cwd: /workspace/app
  agent:
    provider: codex
  prompt: "Run v1: \${{ paseo.prompt }}"
`;

const V2_TWO_STATE_YAML = `version: 2
name: two-step-v2
on:
  manual.run: {}
initial: open_pr
states:
  open_pr:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Plan task for \${{ event.task }}"
    on:
      ok:
        next: rework
  rework:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
      worktree:
        mode: checkout-pr
        prNumber: "\${{ steps.open_pr.outputs.pr_number }}"
    agent:
      provider: codex
    prompt: "Implement using plan: \${{ steps.open_pr.outputs.summary }} (outcome=\${{ steps.open_pr.outcome }}, attempts=\${{ steps.open_pr.attempts }})"
    on:
      ok:
        terminal: done
`;

describe("Workflows v2 isolated runtime & version: 2 deploy (PGlite)", () => {
  it("validates, saves, executes State A -> State B via worker wakeup with step output expressions, and renders in Activity", async () => {
    const fx = await createPGliteFixture();
    try {
      const validated = await fx.triggerStore.validate(V2_TWO_STATE_YAML);
      assert.equal(validated.format, "workflow_v2");
      assert.equal(validated.name, "two-step-v2");

      const { trigger } = await fx.triggerStore.save({
        yaml: V2_TWO_STATE_YAML,
        userId: fx.userId,
      });
      assert.equal(trigger.format, "workflow_v2");
      assert.equal(trigger.name, "two-step-v2");

      const triggerRevision = await fx.triggerStore.activeRevision(trigger);
      assert.ok(triggerRevision.workflowIr !== null);
      assert.equal(triggerRevision.workflowIr.id, "two-step-v2");
      assert.deepEqual(configuredTriggerEvents(trigger.format, triggerRevision), ["manual.run"]);

      const runtimeRevision = await fx.database.findActiveProjectConfiguration(
        trigger.runtimeProjectId,
      );
      assert.ok(runtimeRevision !== undefined);
      assert.ok(runtimeRevision.workflowIr !== null);
      const parsedConfig = parseProjectConfiguration(runtimeRevision);
      assert.deepEqual(parsedConfig.triggers, []);
      assert.equal(parsedConfig.environments.length, 1);

      const { launched, dispatchLaunchMachineIntent } = recordLaunches(fx);
      let currentTime = new Date("2026-10-01T12:00:00.000Z");
      const { handler, v2Engine } = createDispatcherWithEngine({
        database: fx.database,
        entitlements: fx.entitlements,
        dispatchableDaemonIds: () => [fx.daemonId],
        now: () => currentTime,
        dispatchLaunchMachineIntent,
      });

      const persisted = await fx.database.persistManualEvent({
        organizationId: fx.organizationId,
        projectId: trigger.runtimeProjectId,
        deliveryId: "manual-v2-two-step",
        source: "manual.run",
        payload: { trigger: "two-step-v2", task: "ship-poc" },
        receivedAt: currentTime,
      });
      assert.equal(persisted.status, "accepted");

      // Ingress only accepts the run and enqueues a wakeup — no inline agent launch.
      await handler(persisted.event);
      assert.equal(launched.length, 0);

      // Worker loop claims the wakeup and launches State A ("open_pr").
      await v2Engine.processAvailable();
      assert.equal(launched.length, 1);
      assert.equal(launched[0]?.prompt, "Plan task for ship-poc");

      const runsAfterPlanStart = await fx.database.findTriggerRunsByProviderEventReceiptId(
        persisted.event.providerEventReceiptId,
      );
      assert.equal(runsAfterPlanStart.length, 1);
      const run = runsAfterPlanStart[0]!;
      assert.equal(run.outcome, "accepted");
      assert.equal(run.workflowVersion, 2);
      assert.equal(run.status, "running");

      const planSteps = await fx.database.listWorkflowStepRunsForTriggerRun(run.id);
      assert.equal(planSteps.length, 1);
      const planStep = planSteps[0]!;
      assert.equal(planStep.stepId, "open_pr");
      assert.equal(planStep.attempt, 1);
      assert.ok(planStep.agentExecutionId !== null);

      // Complete State A ("open_pr") with pr_number output via the real daemon completion boundary.
      currentTime = new Date("2026-10-01T12:01:00.000Z");
      await fx.database.completeWorkflowAgentExecution({
        executionId: planStep.agentExecutionId,
        executionStatus: "succeeded",
        stepStatus: "succeeded",
        result: { output: { summary: "built plan A", pr_number: 42 } },
        stepOutput: { summary: "built plan A", pr_number: 42 },
        observedAt: currentTime,
      });

      // workflow_step_runs stays 'running' until v2-engine reconciles it natively via completeAgentStep.
      const stepBeforeWake = await fx.database.findWorkflowStepRunById(planStep.id);
      assert.equal(stepBeforeWake?.status, "running");

      await v2Engine.processAvailable();
      assert.equal(launched.length, 2);
      assert.equal(
        launched[1]?.prompt,
        "Implement using plan: built plan A (outcome=ok, attempts=1)",
      );
      // Verify HubAgentRunner resolved `steps.open_pr.outputs.pr_number` into checkout-pr worktree!
      assert.deepEqual(launched[1]?.environment.worktree, {
        mode: "checkout-pr",
        prNumber: 42,
      });

      const implSteps = await fx.database.listWorkflowStepRunsForTriggerRun(run.id);
      assert.equal(implSteps.length, 2);
      const implStep = implSteps[1]!;
      assert.equal(implStep.stepId, "rework");
      assert.equal(implStep.attempt, 1);
      assert.ok(implStep.agentExecutionId !== null);

      // Complete State B ("rework").
      currentTime = new Date("2026-10-01T12:02:00.000Z");
      await fx.database.completeWorkflowAgentExecution({
        executionId: implStep.agentExecutionId,
        executionStatus: "succeeded",
        stepStatus: "succeeded",
        result: { output: {} },
        stepOutput: {},
        observedAt: currentTime,
      });

      await v2Engine.processAvailable();
      const finalRun = await fx.database.findTriggerRunById(run.id);
      assert.equal(finalRun?.outcome, "accepted");
      assert.equal(finalRun?.status, "succeeded");

      // Receipt was never marked dropped.
      const receipt = await fx.database.findProviderEventReceiptById(
        persisted.event.providerEventReceiptId,
      );
      assert.equal(receipt?.droppedReason, null);

      // Activity lists and summarizes the v2 run cleanly.
      const list = await fx.database.activity.listRuns(
        fx.organizationId,
        activityQuery({ range: "all" }),
        currentTime,
      );
      assert.equal(list.total, 1);
      assert.equal(list.rows[0]?.status, "succeeded");
      assert.equal(list.rows[0]?.triggerName, "two-step-v2");

      const detail = await fx.database.activity.findRun(fx.organizationId, run.id, currentTime);
      assert.ok(detail !== undefined);
      assert.deepEqual(
        detail.steps.map((step) => ({ stepId: step.stepId, status: step.status })),
        [
          { stepId: "open_pr", status: "succeeded" },
          { stepId: "rework", status: "succeeded" },
        ],
      );

      // Verify missing pr_number in checkout-pr fails cleanly instead of launching PR 0.
      const badPrEvent = await fx.database.persistManualEvent({
        organizationId: fx.organizationId,
        projectId: trigger.runtimeProjectId,
        deliveryId: "manual-v2-missing-pr-number",
        source: "manual.run",
        payload: { trigger: "two-step-v2", task: "missing-pr" },
        receivedAt: currentTime,
      });
      assert.equal(badPrEvent.status, "accepted");
      await handler(badPrEvent.event);
      await v2Engine.processAvailable();
      const [badPrRun] = await fx.database.findTriggerRunsByProviderEventReceiptId(
        badPrEvent.event.providerEventReceiptId,
      );
      const badPrSteps = await fx.database.listWorkflowStepRunsForTriggerRun(badPrRun!.id);
      await fx.database.completeWorkflowAgentExecution({
        executionId: badPrSteps[0]!.agentExecutionId!,
        executionStatus: "succeeded",
        stepStatus: "succeeded",
        result: { output: { summary: "no pr number" } },
        stepOutput: { summary: "no pr number" },
        observedAt: currentTime,
      });
      await v2Engine.processAvailable();
      const failedPrRun = await fx.database.findTriggerRunById(badPrRun!.id);
      assert.equal(failedPrRun?.outcome, "accepted");
      assert.equal(failedPrRun?.status, "failed");
      assert.match(failedPrRun?.failureReason ?? "", /positive integer prNumber/u);
      // Never launched a rework agent with PR 0.
      assert.equal(launched.length, 3);
    } finally {
      await fx.close();
    }
  });

  it("enforces hard v1/v2 DB and worker isolation and releases ExecutionAuthority on v2 failure", async () => {
    const fx = await createPGliteFixture();
    try {
      const { trigger: v1Trigger } = await fx.triggerStore.save({
        yaml: V1_TRIGGER_YAML,
        userId: fx.userId,
      });
      const { trigger: v2Trigger } = await fx.triggerStore.save({
        yaml: V2_TWO_STATE_YAML,
        userId: fx.userId,
      });

      const releasedAuthority: string[] = [];
      let currentTime = new Date("2026-10-01T12:00:00.000Z");
      const storeForProject = (projectId: string) =>
        new ProjectConfigurationStore(fx.database, projectId);
      const {
        handler,
        engine: v1Engine,
        v2Engine,
      } = createDispatcherWithEngine({
        database: fx.database,
        entitlements: fx.entitlements,
        providers: [createManualRunProvider(storeForProject)],
        dispatchableDaemonIds: () => [fx.daemonId],
        now: () => currentTime,
        onReleaseAuthority: async (executionId) => {
          releasedAuthority.push(executionId);
        },
        dispatchLaunchMachineIntent: recordLaunches(fx).dispatchLaunchMachineIntent,
      });

      // Start a v1 run and a v2 run concurrently.
      const v1Event = await fx.database.persistManualEvent({
        organizationId: fx.organizationId,
        projectId: v1Trigger.runtimeProjectId,
        deliveryId: "manual-v1-concurrent",
        source: "manual.run",
        payload: { trigger: "legacy-echo", actor: "alice", input: {} },
        receivedAt: currentTime,
      });
      assert.equal(v1Event.status, "accepted");
      await handler(v1Event.event);

      const v2Event = await fx.database.persistManualEvent({
        organizationId: fx.organizationId,
        projectId: v2Trigger.runtimeProjectId,
        deliveryId: "manual-v2-concurrent",
        source: "manual.run",
        payload: { trigger: "two-step-v2", task: "concurrent-check" },
        receivedAt: currentTime,
      });
      assert.equal(v2Event.status, "accepted");
      await handler(v2Event.event);

      const [v1Run] = await fx.database.findTriggerRunsByProviderEventReceiptId(
        v1Event.event.providerEventReceiptId,
      );
      const [v2Run] = await fx.database.findTriggerRunsByProviderEventReceiptId(
        v2Event.event.providerEventReceiptId,
      );
      assert.ok(v1Run?.outcome === "accepted" && v1Run.workflowVersion === 1);
      assert.ok(v2Run?.outcome === "accepted" && v2Run.workflowVersion === 2);

      // HubWorkflowStore never exposes v1 runs.
      assert.equal(await fx.database.workflows.loadRun(v1Run.id), undefined);
      assert.ok((await fx.database.workflows.loadRun(v2Run.id)) !== undefined);
      const listedV2 = await fx.database.workflows.listRuns();
      assert.deepEqual(
        listedV2.map((item) => item.id),
        [v2Run.id],
      );

      // v2 receipt was never dropped by v1.
      const v2Receipt = await fx.database.findProviderEventReceiptById(
        v2Event.event.providerEventReceiptId,
      );
      assert.equal(v2Receipt?.droppedReason, null);

      // v1 wakeup claim claims ONLY v1Run, never v2Run.
      const v1Claim = await fx.database.claimWorkflowWakeup(currentTime, 30_000);
      assert.equal(v1Claim?.triggerRunId, v1Run.id);
      assert.equal(await fx.database.claimWorkflowWakeup(currentTime, 30_000), undefined);
      // Release v1 wakeup back so v1Engine can process it later.
      await fx.database.wakeWorkflowRun(v1Run.id, currentTime);

      // v2Engine processes ONLY v2Run (leaving v1Run's wakeup untouched).
      await v2Engine.processAvailable();
      assert.equal(await fx.database.claimV2WorkflowWakeup(currentTime, 30_000), undefined);

      // Put v2 into waiting with terminal_notification_pending_at set and verify
      // claimPendingWorkflowRunTerminalNotification never claims non-terminal statuses.
      await fx.runtime.query(
        `update trigger_runs
         set status = 'waiting', terminal_notification_pending_at = $2
         where id = $1`,
        [v2Run.id, currentTime],
      );
      assert.equal(
        await fx.database.claimPendingWorkflowRunTerminalNotification(currentTime, 30_000),
        undefined,
      );
      await fx.runtime.query(
        `update trigger_runs
         set status = 'running', terminal_notification_pending_at = null
         where id = $1`,
        [v2Run.id],
      );

      // Verify v1 recoverWorkflowDeadlines never touches v2 runs even if deadline_at is past.
      const pastDeadline = new Date("2026-10-01T11:00:00.000Z");
      await fx.runtime.query(`update trigger_runs set deadline_at = $2 where id = $1`, [
        v2Run.id,
        pastDeadline,
      ]);
      const deadlineRecoveries = await fx.database.recoverWorkflowDeadlines(currentTime);
      assert.equal(
        deadlineRecoveries.some((rec) => rec.triggerRunId === v2Run.id),
        false,
      );
      await fx.runtime.query(`update trigger_runs set deadline_at = $2 where id = $1`, [
        v2Run.id,
        new Date("2026-10-02T12:00:00.000Z"),
      ]);

      const v2Steps = await fx.database.listWorkflowStepRunsForTriggerRun(v2Run.id);
      const v2ExecId = v2Steps[0]!.agentExecutionId!;
      assert.ok(v2ExecId !== null);

      // Fail the v2 step via completeWorkflowAgentExecution:
      // finishWorkflowStepAndRun must wake v2-engine without marking trigger_runs or step terminal yet.
      currentTime = new Date("2026-10-01T12:05:00.000Z");
      await fx.database.completeWorkflowAgentExecution({
        executionId: v2ExecId,
        executionStatus: "failed",
        stepStatus: "failed",
        result: { status: "failed", reason: "agent_crashed" },
        stepOutput: { status: "failed", reason: "agent_crashed" },
        failureReason: "agent_crashed",
        observedAt: currentTime,
      });

      const v2BeforeWake = await fx.database.findTriggerRunById(v2Run.id);
      assert.equal(v2BeforeWake?.outcome, "accepted");
      assert.equal(v2BeforeWake?.status, "running");

      // v1 engine processing does not consume v2's wakeup!
      await v1Engine.processAvailable();
      const v2AfterV1Tick = await fx.database.findTriggerRunById(v2Run.id);
      assert.equal(v2AfterV1Tick?.outcome, "accepted");
      assert.equal(v2AfterV1Tick?.status, "running");

      // v2 engine claims the wakeup, releases ExecutionAuthority, and transitions run to failed.
      await v2Engine.processAvailable();
      const v2AfterV2Tick = await fx.database.findTriggerRunById(v2Run.id);
      assert.equal(v2AfterV2Tick?.outcome, "accepted");
      assert.equal(v2AfterV2Tick?.status, "failed");
      assert.equal(v2AfterV2Tick?.failureReason, "agent_crashed");
      assert.deepEqual(releasedAuthority, [v2ExecId]);

      // Meanwhile, v1 run remained completely intact and launched its v1 step!
      const v1Latest = await fx.database.findTriggerRunById(v1Run.id);
      assert.equal(v1Latest?.outcome, "accepted");
      assert.equal(v1Latest?.status, "running");
      const v1Steps = await fx.database.listWorkflowStepRunsForTriggerRun(v1Run.id);
      assert.equal(v1Steps[0]?.status, "running");
    } finally {
      await fx.close();
    }
  });

  it("enforces max_loops and subject.key conflict policies (ignore, queue, cancel_previous) on PGlite", async () => {
    const fx = await createPGliteFixture();
    try {
      const loopingYaml = `version: 2
name: loop-test-v2
on:
  manual.run: {}
initial: fix
states:
  fix:
    kind: agent
    max_loops: 2
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Fix attempt"
    outcomes: [retry, ok]
    on:
      retry:
        next: fix
      ok:
        terminal: done
    on_max_loops_exceeded:
      terminal: failed
      reason: max_loops_reached
`;
      const { trigger: loopTrigger } = await fx.triggerStore.save({
        yaml: loopingYaml,
        userId: fx.userId,
      });

      let currentTime = new Date("2026-10-01T13:00:00.000Z");
      const cancelledExecutions: string[] = [];
      const { handler, v2Engine } = createDispatcherWithEngine({
        database: fx.database,
        entitlements: fx.entitlements,
        dispatchableDaemonIds: () => [fx.daemonId],
        now: () => currentTime,
        onCancelExecution: async (exec) => {
          cancelledExecutions.push(exec.id);
        },
        dispatchLaunchMachineIntent: recordLaunches(fx).dispatchLaunchMachineIntent,
      });

      // 1. max_loops = 2: attempt 1 -> retry -> attempt 2 -> retry -> max_loops_exceeded
      const loopEv = await fx.database.persistManualEvent({
        organizationId: fx.organizationId,
        projectId: loopTrigger.runtimeProjectId,
        deliveryId: "loop-run-1",
        source: "manual.run",
        payload: { trigger: "loop-test-v2" },
        receivedAt: currentTime,
      });
      assert.equal(loopEv.status, "accepted");
      await handler(loopEv.event);
      await v2Engine.processAvailable();
      const [loopRun] = await fx.database.findTriggerRunsByProviderEventReceiptId(
        loopEv.event.providerEventReceiptId,
      );
      assert.ok(loopRun?.outcome === "accepted");

      for (const expectedAttempt of [1, 2]) {
        const steps = await fx.database.listWorkflowStepRunsForTriggerRun(loopRun.id);
        const latest = steps[steps.length - 1]!;
        assert.equal(latest.attempt, expectedAttempt);
        currentTime = new Date(currentTime.getTime() + 10_000);
        await fx.database.completeWorkflowAgentExecution({
          executionId: latest.agentExecutionId!,
          executionStatus: "succeeded",
          stepStatus: "succeeded",
          outcome: "retry",
          result: { outcome: "retry" },
          stepOutput: {},
          observedAt: currentTime,
        });
        await v2Engine.processAvailable();
      }
      const finalLoopRun = await fx.database.findTriggerRunById(loopRun.id);
      assert.equal(finalLoopRun?.outcome, "accepted");
      assert.equal(finalLoopRun?.status, "failed");
      assert.equal(finalLoopRun?.failureReason, "max_loops_reached");
      const allLoopSteps = await fx.database.listWorkflowStepRunsForTriggerRun(loopRun.id);
      assert.deepEqual(
        allLoopSteps.map((s) => ({ stepId: s.stepId, attempt: s.attempt })),
        [
          { stepId: "fix", attempt: 1 },
          { stepId: "fix", attempt: 2 },
        ],
      );

      // 2. subject.key on_conflict policies: ignore, queue, cancel_previous
      const makeSubjectYaml = (
        name: string,
        policy: "ignore" | "queue" | "cancel_previous",
      ) => `version: 2
name: ${name}
on:
  manual.run: {}
subject:
  key: "issue-\${{ event.issue_number }}"
  on_conflict: ${policy}
initial: work
states:
  work:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Work on \${{ subject.key }}"
    on:
      ok:
        terminal: done
`;

      // 2a. ignore
      const { trigger: ignoreTrigger } = await fx.triggerStore.save({
        yaml: makeSubjectYaml("subj-ignore", "ignore"),
        userId: fx.userId,
      });
      for (const deliveryId of ["ign-1", "ign-2"]) {
        const ev = await fx.database.persistManualEvent({
          organizationId: fx.organizationId,
          projectId: ignoreTrigger.runtimeProjectId,
          deliveryId,
          source: "manual.run",
          payload: { trigger: "subj-ignore", issue_number: 42 },
          receivedAt: currentTime,
        });
        assert.equal(ev.status, "accepted");
        await handler(ev.event);
      }
      await v2Engine.processAvailable();
      const ignoreRuns = await fx.database.listTriggerRunsForProject(
        ignoreTrigger.runtimeProjectId,
        10,
      );
      assert.equal(ignoreRuns.length, 1);

      // 2b. queue
      const { trigger: queueTrigger } = await fx.triggerStore.save({
        yaml: makeSubjectYaml("subj-queue", "queue"),
        userId: fx.userId,
      });
      for (const deliveryId of ["q-1", "q-2"]) {
        currentTime = new Date(currentTime.getTime() + 1_000);
        const ev = await fx.database.persistManualEvent({
          organizationId: fx.organizationId,
          projectId: queueTrigger.runtimeProjectId,
          deliveryId,
          source: "manual.run",
          payload: { trigger: "subj-queue", issue_number: 77 },
          receivedAt: currentTime,
        });
        assert.equal(ev.status, "accepted");
        await handler(ev.event);
      }
      await v2Engine.processAvailable();
      const queuedList = await fx.database.workflows.listRuns({
        workflowId: "subj-queue",
        subjectKey: "issue-77",
      });
      assert.equal(queuedList.length, 2);
      assert.equal(queuedList[0]?.status, "running");
      assert.equal(queuedList[1]?.status, "queued");

      // Complete run 1 -> run 2 automatically dequeues and starts!
      const queuedRun1 = queuedList[0];
      assert.ok(queuedRun1 !== undefined);
      const q1Steps = await fx.database.listWorkflowStepRunsForTriggerRun(queuedRun1.id);
      currentTime = new Date(currentTime.getTime() + 10_000);
      await fx.database.completeWorkflowAgentExecution({
        executionId: q1Steps[0]!.agentExecutionId!,
        executionStatus: "succeeded",
        stepStatus: "succeeded",
        result: { output: {} },
        stepOutput: {},
        observedAt: currentTime,
      });
      await v2Engine.processAvailable();
      const afterDequeue = await fx.database.workflows.listRuns({
        workflowId: "subj-queue",
        subjectKey: "issue-77",
      });
      assert.equal(afterDequeue[0]?.status, "done");
      assert.equal(afterDequeue[1]?.status, "running");

      // 2c. cancel_previous
      const { trigger: cancelTrigger } = await fx.triggerStore.save({
        yaml: makeSubjectYaml("subj-cancel", "cancel_previous"),
        userId: fx.userId,
      });
      const c1 = await fx.database.persistManualEvent({
        organizationId: fx.organizationId,
        projectId: cancelTrigger.runtimeProjectId,
        deliveryId: "c-1",
        source: "manual.run",
        payload: { trigger: "subj-cancel", issue_number: 99 },
        receivedAt: currentTime,
      });
      assert.equal(c1.status, "accepted");
      await handler(c1.event);
      await v2Engine.processAvailable();
      const [cancelRun1] = await fx.database.findTriggerRunsByProviderEventReceiptId(
        c1.event.providerEventReceiptId,
      );
      const c1Steps = await fx.database.listWorkflowStepRunsForTriggerRun(cancelRun1!.id);
      const c1ExecId = c1Steps[0]!.agentExecutionId!;

      currentTime = new Date(currentTime.getTime() + 1_000);
      const c2 = await fx.database.persistManualEvent({
        organizationId: fx.organizationId,
        projectId: cancelTrigger.runtimeProjectId,
        deliveryId: "c-2",
        source: "manual.run",
        payload: { trigger: "subj-cancel", issue_number: 99 },
        receivedAt: currentTime,
      });
      assert.equal(c2.status, "accepted");
      await handler(c2.event);
      await v2Engine.processAvailable();

      const cancelRuns = await fx.database.workflows.listRuns({
        workflowId: "subj-cancel",
        subjectKey: "issue-99",
      });
      assert.equal(cancelRuns.length, 2);
      assert.equal(cancelRuns[0]?.status, "cancelled");
      assert.equal(cancelRuns[1]?.status, "running");
      assert.ok(cancelledExecutions.includes(c1ExecId));
    } finally {
      await fx.close();
    }
  });

  it("rejects malformed version: 2 documents, unsupported schedule/webhook triggers, and invalid filter shapes", async () => {
    const fx = await createPGliteFixture();
    try {
      // version: 2 with run: shorthand is refused.
      await assert.rejects(
        () =>
          fx.triggerStore.validate(`version: 2
name: bad-shorthand
on:
  manual.run: {}
run:
  target:
    daemon: devbox
    cwd: /workspace/app
  agent:
    provider: codex
  prompt: "hi"
`),
        TriggerDocumentError,
      );

      // version: 2 with relative cwd is refused.
      await assert.rejects(
        () =>
          fx.triggerStore.validate(`version: 2
name: bad-cwd
on:
  manual.run: {}
initial: a
states:
  a:
    kind: agent
    target:
      daemon: devbox
      cwd: relative/path
    agent:
      provider: codex
    prompt: "hi"
    on:
      ok:
        terminal: done
`),
        TriggerDocumentError,
      );

      // version: 2 with unknown daemon is refused.
      await assert.rejects(
        () =>
          fx.triggerStore.validate(`version: 2
name: bad-daemon
on:
  manual.run: {}
initial: a
states:
  a:
    kind: agent
    target:
      daemon: nonexistent
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "hi"
    on:
      ok:
        terminal: done
`),
        TriggerDocumentError,
      );

      // Unsupported schedule.tick trigger is refused at validate/install time.
      await assert.rejects(
        () =>
          fx.triggerStore.validate(`version: 2
name: bad-schedule
on:
  schedule.tick: {}
initial: a
states:
  a:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "hi"
    on:
      ok:
        terminal: done
`),
        TriggerDocumentError,
      );

      // Unsupported webhook.received trigger is refused at validate/install time.
      await assert.rejects(
        () =>
          fx.triggerStore.validate(`version: 2
name: bad-webhook
on:
  webhook.received: {}
initial: a
states:
  a:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "hi"
    on:
      ok:
        terminal: done
`),
        TriggerDocumentError,
      );

      // Unsupported slack.mention and discord.mention triggers are refused at validate/install time.
      for (const unsupportedEvent of ["slack.mention", "discord.mention"]) {
        await assert.rejects(
          () =>
            fx.triggerStore.validate(`version: 2
name: bad-${unsupportedEvent.replace(".", "-")}
on:
  ${unsupportedEvent}: {}
initial: a
states:
  a:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "hi"
    on:
      ok:
        terminal: done
`),
          TriggerDocumentError,
        );
      }

      // Unknown / typo filter keys (e.g. `lables`) are rejected strictly at validate time.
      await assert.rejects(
        () =>
          fx.triggerStore.validate(`version: 2
name: bad-filter-typo
on:
  github.issue_label_added:
    filters:
      from_users:
        - "*"
      lables:
        - bug
initial: a
states:
  a:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "hi"
    on:
      ok:
        terminal: done
`),
        TriggerDocumentError,
      );

      // Malformed filter shapes (labels as string instead of string[]) are refused at validate time.
      await assert.rejects(
        () =>
          fx.triggerStore.validate(`version: 2
name: bad-filter-shape
on:
  github.issue_label_added:
    filters:
      labels: bug
initial: a
states:
  a:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "hi"
    on:
      ok:
        terminal: done
`),
        TriggerDocumentError,
      );

      // Agent state without agent.provider is refused at validate time (never silently defaults).
      let missingProviderError: unknown;
      try {
        await fx.triggerStore.validate(`version: 2
name: missing-agent-provider
on:
  manual.run: {}
initial: a
states:
  a:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    prompt: "hi"
    on:
      ok:
        terminal: done
`);
      } catch (error) {
        missingProviderError = error;
      }
      assert.ok(missingProviderError instanceof TriggerDocumentError);
      assert.ok(
        missingProviderError.issues.some(
          (issue) => issue.path.join(".") === "states.a.agent.provider",
        ),
      );

      // Unsupported continuation.mode (e.g. "key", whose key field is not carried by @getpaseo/workflows@0.1.0 IR) is refused.
      let badContinuationError: unknown;
      try {
        await fx.triggerStore.validate(`version: 2
name: bad-continuation-mode
on:
  manual.run: {}
initial: a
states:
  a:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    continuation:
      mode: key
      key: "issue-1"
    prompt: "hi"
    on:
      ok:
        terminal: done
`);
      } catch (error) {
        badContinuationError = error;
      }
      assert.ok(badContinuationError instanceof TriggerDocumentError);
      assert.ok(
        badContinuationError.issues.some(
          (issue) => issue.path.join(".") === "states.a.continuation.mode",
        ),
      );
    } finally {
      await fx.close();
    }
  });

  it("routes github.issue_label_added into workflow_v2 with closed-by-default actor gate without v1 dropping the receipt", async () => {
    const fx = await createPGliteFixture();
    try {
      const connectionId = randomUUID();
      await fx.runtime.query(
        `insert into github_connections
           (id, organization_id, slug, installation_id, account_id, account_login, account_type, status)
         values ($1, $2, 'acme-gh', 99001, '12345', 'acme', 'Organization', 'active')`,
        [connectionId, fx.organizationId],
      );
      await fx.runtime.query(
        `insert into github_repositories
           (organization_id, connection_id, repository_id, full_name, default_branch)
         values ($1, $2, 555001, 'acme/app', 'main')`,
        [fx.organizationId, connectionId],
      );

      // Trigger with NO from_users or author_associations is rejected at deploy time (matches v1).
      const closedByDefaultYaml = `version: 2
name: gh-closed-default
on:
  github.issue_label_added:
    connection: acme-gh
    filters:
      repo: acme/app
      label: factory-v2
initial: triage
states:
  triage:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Should not run"
    on:
      ok:
        terminal: done
`;
      await assert.rejects(
        () => fx.triggerStore.save({ yaml: closedByDefaultYaml, userId: fx.userId }),
        TriggerDocumentError,
      );

      const githubV2Yaml = `version: 2
name: gh-label-v2
on:
  github.issue_label_added:
    connection: acme-gh
    filters:
      repo: acme/app
      label: factory-v2
      from_users:
        - alice
initial: triage
states:
  triage:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Triage issue #\${{ event.issue.number }}"
    on:
      ok:
        terminal: done
`;

      const { trigger } = await fx.triggerStore.save({
        yaml: githubV2Yaml,
        userId: fx.userId,
      });
      assert.equal(trigger.format, "workflow_v2");

      const { launched, dispatchLaunchMachineIntent } = recordLaunches(fx);
      let currentTime = new Date("2026-10-01T14:00:00.000Z");
      const { handler, v2Engine } = createDispatcherWithEngine({
        database: fx.database,
        entitlements: fx.entitlements,
        dispatchableDaemonIds: () => [fx.daemonId],
        now: () => currentTime,
        dispatchLaunchMachineIntent,
      });

      // Matching label + allowed actor starts v2; closed-by-default trigger rejects the actor.
      const matching = await fx.database.acceptGitHubEvent({
        installationId: 99001,
        repositoryId: 555001,
        deliveryId: "gh-v2-match-1",
        source: "github.issues",
        repo: "acme/app",
        payload: {
          id: "gh-v2-match-1",
          type: "issues",
          repo: "acme/app",
          repositoryId: 555001,
          installationId: 99001,
          createdAt: currentTime.toISOString(),
          payload: {
            action: "labeled",
            label: { name: "factory-v2" },
            issue: { number: 128, title: "Fix bug" },
            repository: { id: 555001, full_name: "acme/app" },
            sender: { id: 7, login: "alice", type: "User" },
          },
        },
        receivedAt: currentTime,
      });
      assert.equal(matching.status, "accepted");
      const openEvent = matching.events.find((e) => e.projectId === trigger.runtimeProjectId);
      assert.ok(openEvent !== undefined);

      // Trigger with `from_users: [alice]` accepts and runs via worker wakeup.
      await handler(openEvent);
      await v2Engine.processAvailable();
      assert.equal(launched.length, 1);
      assert.equal(launched[0]?.prompt, "Triage issue #128");

      const matchedReceipt = await fx.database.findProviderEventReceiptById(matching.receiptId);
      assert.equal(matchedReceipt?.droppedReason, null);

      // Non-matching label is filtered out cleanly without creating a run.
      const nonMatching = await fx.database.acceptGitHubEvent({
        installationId: 99001,
        repositoryId: 555001,
        deliveryId: "gh-v2-miss-1",
        source: "github.issues",
        repo: "acme/app",
        payload: {
          id: "gh-v2-miss-1",
          type: "issues",
          repo: "acme/app",
          repositoryId: 555001,
          installationId: 99001,
          createdAt: currentTime.toISOString(),
          payload: {
            action: "labeled",
            label: { name: "unrelated" },
            issue: { number: 129, title: "Other" },
            repository: { id: 555001, full_name: "acme/app" },
            sender: { id: 7, login: "alice", type: "User" },
          },
        },
        receivedAt: currentTime,
      });
      assert.equal(nonMatching.status, "accepted");
      const missEvent = nonMatching.events.find((e) => e.projectId === trigger.runtimeProjectId)!;
      await handler(missEvent);
      await v2Engine.processAvailable();
      assert.equal(launched.length, 1);

      const missedReceipt = await fx.database.findProviderEventReceiptById(nonMatching.receiptId);
      assert.equal(missedReceipt?.droppedReason, "trigger_filters_rejected");
    } finally {
      await fx.close();
    }
  });

  it("reuses v1 GitHub author_associations ownership and title+body matching on v2 workflows", async () => {
    const fx = await createPGliteFixture();
    try {
      const connectionId = randomUUID();
      await fx.runtime.query(
        `insert into github_connections
           (id, organization_id, slug, installation_id, account_id, account_login, account_type, status)
         values ($1, $2, 'acme-gh', 99002, '12345', 'acme', 'Organization', 'active')`,
        [connectionId, fx.organizationId],
      );
      await fx.runtime.query(
        `insert into github_repositories
           (organization_id, connection_id, repository_id, full_name, default_branch)
         values ($1, $2, 555002, 'acme/app', 'main')`,
        [fx.organizationId, connectionId],
      );

      const ownerOnlyYaml = `version: 2
name: gh-owner-title-v2
on:
  github.issue_label_added:
    connection: acme-gh
    filters:
      repo: acme/app
      label: factory-v2
      author_associations:
        - OWNER
      pattern: "[paseo]"
      contains: "Ship v2"
initial: triage
states:
  triage:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Triage issue #\${{ event.issue.number }}"
    on:
      ok:
        terminal: done
`;
      const { trigger } = await fx.triggerStore.save({
        yaml: ownerOnlyYaml,
        userId: fx.userId,
      });

      const { launched, dispatchLaunchMachineIntent } = recordLaunches(fx);
      const currentTime = new Date("2026-10-01T14:30:00.000Z");
      const { handler, v2Engine } = createDispatcherWithEngine({
        database: fx.database,
        entitlements: fx.entitlements,
        dispatchableDaemonIds: () => [fx.daemonId],
        now: () => currentTime,
        dispatchLaunchMachineIntent,
      });

      const makeWebhookEnvelope = (deliveryId: string, senderLogin: string) => ({
        id: deliveryId,
        type: "issues",
        repo: "acme/app",
        repositoryId: 555002,
        installationId: 99002,
        createdAt: currentTime.toISOString(),
        payload: {
          action: "labeled",
          label: { name: "factory-v2" },
          issue: {
            number: 201,
            title: "[paseo] Ship v2",
            body: "body without keyword",
            user: { login: "mo" },
            author_association: "OWNER",
          },
          repository: { id: 555002, full_name: "acme/app" },
          sender: { id: 9, login: senderLogin, type: "User" },
        },
      });

      // 1. Non-author `ext` labels owner `mo`'s issue -> MUST be rejected under author_associations: [OWNER].
      const spoofed = await fx.database.acceptGitHubEvent({
        installationId: 99002,
        repositoryId: 555002,
        deliveryId: "gh-v2-ext-label",
        source: "github.issues",
        repo: "acme/app",
        payload: makeWebhookEnvelope("gh-v2-ext-label", "ext"),
        receivedAt: currentTime,
      });
      assert.equal(spoofed.status, "accepted");
      const spoofedEvent = spoofed.events.find((e) => e.projectId === trigger.runtimeProjectId)!;
      await handler(spoofedEvent);
      await v2Engine.processAvailable();
      assert.equal(launched.length, 0);
      assert.equal(
        (await fx.database.findProviderEventReceiptById(spoofed.receiptId))?.droppedReason,
        "trigger_filters_rejected",
      );

      // 2. Owner `mo` labels their own issue -> matches author_association AND title pattern/contains!
      const authentic = await fx.database.acceptGitHubEvent({
        installationId: 99002,
        repositoryId: 555002,
        deliveryId: "gh-v2-owner-label",
        source: "github.issues",
        repo: "acme/app",
        payload: makeWebhookEnvelope("gh-v2-owner-label", "mo"),
        receivedAt: currentTime,
      });
      assert.equal(authentic.status, "accepted");
      const authenticEvent = authentic.events.find(
        (e) => e.projectId === trigger.runtimeProjectId,
      )!;
      await handler(authenticEvent);
      await v2Engine.processAvailable();
      assert.equal(launched.length, 1);
      assert.equal(launched[0]?.prompt, "Triage issue #201");
      assert.equal(
        (await fx.database.findProviderEventReceiptById(authentic.receiptId))?.droppedReason,
        null,
      );
    } finally {
      await fx.close();
    }
  });

  it("wires onCancelExecution through real DaemonDispatchLifecycle without double-releasing ExecutionAuthority or sending workflow_failed", async () => {
    const fx = await createPGliteFixture();
    try {
      const cancelYaml = `version: 2
name: live-cancel-v2
on:
  manual.run: {}
subject:
  key: "pr-\${{ event.pr_number }}"
  on_conflict: cancel_previous
initial: work
states:
  work:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Work on \${{ subject.key }}"
    on:
      ok:
        terminal: done
`;
      const { trigger } = await fx.triggerStore.save({ yaml: cancelYaml, userId: fx.userId });

      const interruptedCalls: { agentId: string; workspaceId: string; action: string }[] = [];
      const releasedAuthorities: string[] = [];
      const failedNotifications: string[] = [];
      const watchedResolvers = new Map<string, () => void>();
      const waitForAgentWatched = (agentId: string) =>
        new Promise<void>((resolve) => {
          watchedResolvers.set(agentId, resolve);
        });
      const agent1Started = waitForAgentWatched("agent-1");
      const agent2Started = waitForAgentWatched("agent-2");

      const daemonConnection = fakeDaemonConnection({
        watched: (agentId) => watchedResolvers.get(agentId)?.(),
        controlled: (agentId, workspaceId, action) => {
          interruptedCalls.push({ agentId, workspaceId, action });
        },
      });
      const fakeAuthority = authorityWithoutCredentials((executionId) => {
        releasedAuthorities.push(executionId);
      });

      let currentTime = new Date("2026-10-01T15:00:00.000Z");
      const daemonModule = createDaemonModule({
        database: fx.database,
        connectionForDaemon: (daemonId) =>
          daemonId === fx.daemonId ? daemonConnection : undefined,
        executionAuthority: fakeAuthority,
        publicBaseUrl: "https://hub.test",
        completionTokenSecret: "test-completion-secret",
        providers: [
          {
            name: "manual",
            eventNames: ["manual.run"],
            match: async () => [],
            onAgentExecutionFailed: async (_ctx, _out, reason) => {
              failedNotifications.push(reason);
              return null;
            },
          },
        ],
        test: {
          deadlineClock: {
            now: () => currentTime.getTime(),
            schedule: () => () => {},
          },
        },
      });

      const { handler, v2Engine } = createDispatcherWithEngine({
        database: fx.database,
        entitlements: fx.entitlements,
        executionAuthority: fakeAuthority,
        dispatchableDaemonIds: () => [fx.daemonId],
        now: () => currentTime,
        dispatchLaunchMachineIntent: (intent) =>
          daemonModule.lifecycle.handoffLaunchMachineIntent(intent),
        onCancelExecution: async (execution) => {
          await daemonModule.lifecycle.recoverWorkflowDeadlineExecutions([execution.id]);
        },
      });

      // Launch Run 1 onto the live fake daemon.
      const ev1 = await fx.database.persistManualEvent({
        organizationId: fx.organizationId,
        projectId: trigger.runtimeProjectId,
        deliveryId: "live-cancel-1",
        source: "manual.run",
        payload: { trigger: "live-cancel-v2", pr_number: 55 },
        receivedAt: currentTime,
      });
      assert.equal(ev1.status, "accepted");
      await handler(ev1.event);
      await v2Engine.processAvailable();
      await agent1Started;

      const [run1] = await fx.database.findTriggerRunsByProviderEventReceiptId(
        ev1.event.providerEventReceiptId,
      );
      const run1Steps = await fx.database.listWorkflowStepRunsForTriggerRun(run1!.id);
      const run1ExecId = run1Steps[0]!.agentExecutionId!;
      const run1Exec = await fx.database.findAgentExecutionById(run1ExecId);
      assert.equal(run1Exec?.status, "running");
      assert.equal(run1Exec?.daemonAgentId, "agent-1");

      // Trigger Run 2 on the same subject -> cancel_previous interrupts the live daemon session!
      currentTime = new Date("2026-10-01T15:01:00.000Z");
      const ev2 = await fx.database.persistManualEvent({
        organizationId: fx.organizationId,
        projectId: trigger.runtimeProjectId,
        deliveryId: "live-cancel-2",
        source: "manual.run",
        payload: { trigger: "live-cancel-v2", pr_number: 55 },
        receivedAt: currentTime,
      });
      assert.equal(ev2.status, "accepted");
      await handler(ev2.event);
      await v2Engine.processAvailable();
      await agent2Started;

      // Live daemon received the archive control command (matching autoArchive default: true) for agent-1!
      assert.deepEqual(interruptedCalls, [
        { agentId: "agent-1", workspaceId: "ws-1", action: "archive" },
      ]);
      // ExecutionAuthority was released EXACTLY ONCE (zero double-release)!
      assert.deepEqual(releasedAuthorities, [run1ExecId]);

      // Superseded run does NOT trigger a "workflow_failed" reaction, whereas whole_run_timeout does.
      const cancelledRun1 = await fx.database.findTriggerRunById(run1!.id);
      assert.ok(cancelledRun1?.outcome === "accepted");
      assert.equal(cancelledRun1.status, "cancelled");
      await daemonModule.lifecycle.notifyWorkflowRunTerminal(cancelledRun1);
      assert.deepEqual(failedNotifications, []);

      await daemonModule.lifecycle.notifyWorkflowRunTerminal({
        ...cancelledRun1,
        failureReason: "whole_run_timeout",
      });
      assert.deepEqual(failedNotifications, ["whole_run_timeout"]);
      await daemonModule.lifecycle.stop();
    } finally {
      await fx.close();
    }
  });

  it("makes v2 intake idempotent on replayed receipts without throwing 23505 or duplicating runs", async () => {
    const fx = await createPGliteFixture();
    try {
      const cancelYaml = `version: 2
name: replay-safe-v2
on:
  manual.run: {}
subject:
  key: "issue-\${{ event.issue_number }}"
  on_conflict: cancel_previous
initial: work
states:
  work:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Work on \${{ subject.key }}"
    on:
      ok:
        terminal: done
`;
      const { trigger } = await fx.triggerStore.save({ yaml: cancelYaml, userId: fx.userId });

      const { launched, dispatchLaunchMachineIntent } = recordLaunches(fx);
      const currentTime = new Date("2026-10-01T16:00:00.000Z");
      const { handler, v2Engine } = createDispatcherWithEngine({
        database: fx.database,
        entitlements: fx.entitlements,
        dispatchableDaemonIds: () => [fx.daemonId],
        now: () => currentTime,
        dispatchLaunchMachineIntent,
      });

      const persisted = await fx.database.persistManualEvent({
        organizationId: fx.organizationId,
        projectId: trigger.runtimeProjectId,
        deliveryId: "replay-delivery-1",
        source: "manual.run",
        payload: { trigger: "replay-safe-v2", issue_number: 88 },
        receivedAt: currentTime,
      });
      assert.equal(persisted.status, "accepted");

      // First delivery creates and runs the workflow.
      await handler(persisted.event);
      await v2Engine.processAvailable();
      assert.equal(launched.length, 1);

      // Replaying the exact same receipt into the handler is a clean no-op (no 23505, no cancel).
      await handler(persisted.event);
      await v2Engine.processAvailable();
      assert.equal(launched.length, 1);

      const runs = await fx.database.findTriggerRunsByProviderEventReceiptId(
        persisted.event.providerEventReceiptId,
      );
      assert.equal(runs.length, 1);
      assert.equal(runs[0]?.outcome, "accepted");
      assert.equal(runs[0]?.status, "running");
    } finally {
      await fx.close();
    }
  });

  it("enforces CAS guards so a racing step completion cannot overwrite a cancelled v2 run back to running", async () => {
    const fx = await createPGliteFixture();
    try {
      const cancelYaml = `version: 2
name: cas-guard-v2
on:
  manual.run: {}
subject:
  key: "issue-\${{ event.issue_number }}"
  on_conflict: cancel_previous
initial: step_a
states:
  step_a:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Step A"
    on:
      ok:
        next: step_b
  step_b:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Step B"
    on:
      ok:
        terminal: done
`;
      const { trigger } = await fx.triggerStore.save({ yaml: cancelYaml, userId: fx.userId });

      let currentTime = new Date("2026-10-01T17:00:00.000Z");
      const { handler, v2Engine } = createDispatcherWithEngine({
        database: fx.database,
        entitlements: fx.entitlements,
        dispatchableDaemonIds: () => [fx.daemonId],
        now: () => currentTime,
        dispatchLaunchMachineIntent: recordLaunches(fx).dispatchLaunchMachineIntent,
      });

      const ev1 = await fx.database.persistManualEvent({
        organizationId: fx.organizationId,
        projectId: trigger.runtimeProjectId,
        deliveryId: "cas-1",
        source: "manual.run",
        payload: { trigger: "cas-guard-v2", issue_number: 11 },
        receivedAt: currentTime,
      });
      assert.equal(ev1.status, "accepted");
      await handler(ev1.event);
      await v2Engine.processAvailable();
      const [run1] = await fx.database.findTriggerRunsByProviderEventReceiptId(
        ev1.event.providerEventReceiptId,
      );
      assert.ok(run1?.outcome === "accepted");
      const [step1] = await fx.database.listWorkflowStepRunsForTriggerRun(run1.id);
      assert.ok(step1 !== undefined);

      // Supersede Run 1 with Run 2 (`cancel_previous`).
      currentTime = new Date("2026-10-01T17:01:00.000Z");
      const ev2 = await fx.database.persistManualEvent({
        organizationId: fx.organizationId,
        projectId: trigger.runtimeProjectId,
        deliveryId: "cas-2",
        source: "manual.run",
        payload: { trigger: "cas-guard-v2", issue_number: 11 },
        receivedAt: currentTime,
      });
      assert.equal(ev2.status, "accepted");
      await handler(ev2.event);

      // Simulate a racing worker calling completeStepAttempt and transitionRun on the now-cancelled Run 1.
      const store = fx.database.workflowStore({
        organizationId: fx.organizationId,
        projectId: trigger.runtimeProjectId,
        configurationRevisionId: run1.configurationRevisionId,
      });
      const afterComplete = await store.completeStepAttempt({
        runId: run1.id,
        attemptId: step1.id,
        status: "completed",
        outcome: "ok",
        output: {},
        now: currentTime,
      });
      assert.equal(afterComplete.status, "cancelled");

      const afterTransition = await store.transitionRun({
        runId: run1.id,
        status: "running",
        currentState: "step_b",
        now: currentTime,
      });
      assert.equal(afterTransition.status, "cancelled");
      assert.equal(afterTransition.currentState, "step_a");

      // Step row itself remained cancelled (not overwritten to succeeded).
      const finalStep1 = await fx.database.findWorkflowStepRunById(step1.id);
      assert.equal(finalStep1?.status, "cancelled");
    } finally {
      await fx.close();
    }
  });

  it("enforces whole-run deadlines on v2 runs, interrupts live executions, and dequeues queued successors", async () => {
    const fx = await createPGliteFixture();
    try {
      const queueYaml = `version: 2
name: deadline-dequeue-v2
on:
  manual.run: {}
subject:
  key: "issue-\${{ event.issue_number }}"
  on_conflict: queue
initial: work
states:
  work:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Work on \${{ event.tag }}"
    on:
      ok:
        terminal: done
`;
      const { trigger } = await fx.triggerStore.save({ yaml: queueYaml, userId: fx.userId });

      const { launched, dispatchLaunchMachineIntent } = recordLaunches(fx);
      const cancelledExecutions: string[] = [];
      let currentTime = new Date("2026-10-01T18:00:00.000Z");
      const { handler, v2Engine } = createDispatcherWithEngine({
        database: fx.database,
        entitlements: fx.entitlements,
        dispatchableDaemonIds: () => [fx.daemonId],
        now: () => currentTime,
        onCancelExecution: async (exec) => {
          cancelledExecutions.push(exec.id);
        },
        dispatchLaunchMachineIntent,
      });

      const enqueueTaggedRun = async (deliveryId: string, tag: string, receivedAt: Date) => {
        const ev = await fx.database.persistManualEvent({
          organizationId: fx.organizationId,
          projectId: trigger.runtimeProjectId,
          deliveryId,
          source: "manual.run",
          payload: { trigger: "deadline-dequeue-v2", issue_number: 303, tag },
          receivedAt,
        });
        assert.equal(ev.status, "accepted");
        await handler(ev.event);
        const [run] = await fx.database.findTriggerRunsByProviderEventReceiptId(
          ev.event.providerEventReceiptId,
        );
        assert.ok(run?.outcome === "accepted");
        return run;
      };

      // Accept Run 1 (running) and Run 2 (queued) on the same subject_key.
      const run1 = await enqueueTaggedRun("dl-1", "first", currentTime);
      const run2 = await enqueueTaggedRun(
        "dl-2",
        "second",
        new Date(currentTime.getTime() + 1_000),
      );
      await v2Engine.processAvailable();
      assert.equal(launched.length, 1);
      assert.equal(launched[0]?.prompt, "Work on first");
      assert.equal(run1.status, "running");
      assert.equal(run2.status, "queued");
      const [step1] = await fx.database.listWorkflowStepRunsForTriggerRun(run1.id);
      const exec1Id = step1!.agentExecutionId!;

      // Advance clock past Run 1's 24h deadline -> v2 deadline recovery cancels Run 1 through
      // @getpaseo/workflows, interrupts Run 1's live execution, and automatically starts Run 2!
      currentTime = new Date("2026-10-02T19:00:00.000Z");
      await v2Engine.processAvailable();

      const afterDeadlineRun1 = await fx.database.findTriggerRunById(run1.id);
      assert.equal(afterDeadlineRun1?.status, "cancelled");
      assert.equal(
        afterDeadlineRun1?.outcome === "accepted" ? afterDeadlineRun1.failureReason : null,
        "whole_run_timeout",
      );
      assert.deepEqual(cancelledExecutions, [exec1Id]);

      // Queued successor Run 2 was automatically dequeued and launched!
      const afterDeadlineRun2 = await fx.database.findTriggerRunById(run2.id);
      assert.equal(afterDeadlineRun2?.status, "running");
      assert.equal(launched.length, 2);
      assert.equal(launched[1]?.prompt, "Work on second");

      // Also verify late completion hitting whole-run deadline routes through v2-engine (never
      // terminating outside the engine without dequeuing Run 3).
      const run3 = await enqueueTaggedRun("dl-3", "third", currentTime);
      assert.equal(run3.status, "queued");

      const [step2] = await fx.database.listWorkflowStepRunsForTriggerRun(run2.id);
      // Advance clock past Run 2's refreshed 24h deadline and send a late completion callback.
      currentTime = new Date("2026-10-03T20:00:00.000Z");
      await fx.database.completeWorkflowAgentExecution({
        executionId: step2!.agentExecutionId!,
        executionStatus: "succeeded",
        stepStatus: "succeeded",
        result: { output: {} },
        stepOutput: {},
        observedAt: currentTime,
      });
      // Run 2 was NOT terminated outside v2-engine; wakeup drives clean engine cancel + dequeue Run 3.
      assert.equal((await fx.database.findTriggerRunById(run2.id))?.status, "running");

      await v2Engine.processAvailable();
      assert.equal((await fx.database.findTriggerRunById(run2.id))?.status, "cancelled");
      assert.equal((await fx.database.findTriggerRunById(run3.id))?.status, "running");
      assert.equal(launched.length, 3);
      assert.equal(launched[2]?.prompt, "Work on third");
    } finally {
      await fx.close();
    }
  });

  describe("manual.run input", () => {
    const MANUAL_INPUTS_YAML = `version: 2
name: manual-inputs-v2
max_runtime: 1h
on:
  manual.run: {}
inputs:
  issue_number:
    type: number
    required: true
  dry_run:
    type: boolean
    default: false
values:
  issue: "\${{ inputs.issue_number }}"
subject:
  key: "issue-\${{ values.issue }}"
  on_conflict: ignore
initial: triage
states:
  triage:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "#\${{ inputs.issue_number }} (\${{ values.issue }}) \${{ subject.key }} dry_run=\${{ inputs.dry_run }} text=\${{ paseo.prompt }}"
    on:
      ok:
        terminal: done
`;

    async function dispatchManualRun(input: unknown) {
      const fx = await createPGliteFixture();
      onTestFinished(() => fx.close());
      const { trigger } = await fx.triggerStore.save({
        yaml: MANUAL_INPUTS_YAML,
        userId: fx.userId,
      });
      const { launched, dispatchLaunchMachineIntent } = recordLaunches(fx);
      let currentTime = new Date("2026-10-01T12:00:00.000Z");
      const startedAt = currentTime;
      const { handler, v2Engine } = createDispatcherWithEngine({
        database: fx.database,
        entitlements: fx.entitlements,
        dispatchableDaemonIds: () => [fx.daemonId],
        now: () => currentTime,
        dispatchLaunchMachineIntent,
      });
      const persisted = await fx.database.persistManualEvent({
        organizationId: fx.organizationId,
        projectId: trigger.runtimeProjectId,
        deliveryId: randomUUID(),
        source: "manual.run",
        payload: { trigger: "manual-inputs-v2", actor: "mo", input },
        receivedAt: startedAt,
      });
      assert.equal(persisted.status, "accepted");
      await handler(persisted.event);
      await v2Engine.processAvailable();
      const [run] = await fx.database.findTriggerRunsByProviderEventReceiptId(
        persisted.event.providerEventReceiptId,
      );
      assert.ok(run !== undefined);
      return {
        fx,
        run,
        launched,
        v2Engine,
        advanceByMs: (ms: number) => {
          currentTime = new Date(currentTime.getTime() + ms);
        },
      };
    }

    it("parses the CLI's invocation string into typed inputs, values, subject, and prompt", async () => {
      const { run, launched } = await dispatchManualRun("issue_number=14346");
      assert.ok(run.outcome === "accepted");
      assert.deepEqual(run.inputs, { issue_number: 14346, dry_run: false });
      assert.equal(run.subjectKey, "issue-14346");
      assert.equal(
        launched[0]?.prompt,
        "#14346 (14346) issue-14346 dry_run=false text=issue_number=14346",
      );
    });

    it("reads flags and the free text that follows them", async () => {
      const { run, launched } = await dispatchManualRun(
        "issue_number=7 dry_run=true look at the logs",
      );
      assert.ok(run.outcome === "accepted");
      assert.deepEqual(run.inputs, { issue_number: 7, dry_run: true });
      assert.equal(
        launched[0]?.prompt,
        "#7 (7) issue-7 dry_run=true text=issue_number=7 dry_run=true look at the logs",
      );
    });

    it("keeps accepting an input object from direct API callers", async () => {
      const { run, launched } = await dispatchManualRun({ issue_number: 9 });
      assert.ok(run.outcome === "accepted");
      assert.deepEqual(run.inputs, { issue_number: 9, dry_run: false });
      assert.equal(run.subjectKey, "issue-9");
      assert.equal(launched.length, 1);
    });

    it.each([
      ["a value of the wrong type", "issue_number=abc", "invalid_type"],
      ["a missing required input", "dry_run=true", "missing_required"],
      ["no input at all", undefined, "missing_required"],
    ])("rejects %s and starts nothing", async (_label, input, code) => {
      const { run, launched } = await dispatchManualRun(input);
      assert.ok(run.outcome === "rejected");
      assert.equal(run.rejection.code, code);
      assert.equal(run.configuredTriggerName, "manual-inputs-v2");
      assert.equal(launched.length, 0);
    });

    it("cancels a v2 run at its max_runtime instead of the 24h default", async () => {
      const { fx, run, launched, v2Engine, advanceByMs } =
        await dispatchManualRun("issue_number=5");
      assert.ok(run.outcome === "accepted");
      assert.equal(run.deadlineAt.getTime(), run.createdAt.getTime() + 60 * 60_000);
      assert.equal(launched.length, 1);
      advanceByMs(61 * 60_000);
      await v2Engine.processAvailable();
      const after = await fx.database.findTriggerRunById(run.id);
      assert.equal(after?.status, "cancelled");
      assert.equal(after?.outcome === "accepted" ? after.failureReason : null, "whole_run_timeout");
    });
  });

  it("delivers GitHub +1 on success and -1 on failure through terminal notification recovery for workflow_v2", async () => {
    const fx = await createPGliteFixture();
    try {
      const { installationId, repositoryId } = await connectGitHub(fx);
      const yaml = `version: 2
name: paseo-issue-triage-v2
on:
  github.issue_label_added:
    connection: getpaseo
    filters:
      repo: getpaseo/paseo
      label: triage
      from_users:
        - alice
initial: triage
states:
  triage:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Triage issue #\${{ event.issue.number }}"
    on:
      ok:
        terminal: done
`;
      const { trigger } = await fx.triggerStore.save({ yaml, userId: fx.userId });

      const createdReactions: Parameters<GitHubReactionClient["createReaction"]>[0][] = [];
      const deletedReactions: Parameters<GitHubReactionClient["deleteReaction"]>[0][] = [];
      const reactions: GitHubReactionClient = {
        async createReaction(input) {
          createdReactions.push(input);
          return { id: createdReactions.length };
        },
        async deleteReaction(input) {
          deletedReactions.push(input);
        },
      };
      const githubProvider = createGitHubTriggerProvider({
        configurationStoreForProject: (projectId) =>
          new ProjectConfigurationStore(fx.database, projectId),
        reactions,
      });
      const daemonModule = createDaemonModule({
        database: fx.database,
        connectionForDaemon: () => undefined,
        providers: [githubProvider],
        publicBaseUrl: "https://hub.test",
        completionTokenSecret: "test-completion-secret",
      });

      const { dispatchLaunchMachineIntent } = recordLaunches(fx);
      let currentTime = new Date("2026-10-01T16:00:00.000Z");
      const { handler, engine, v2Engine } = createDispatcherWithEngine({
        database: fx.database,
        entitlements: fx.entitlements,
        providers: [githubProvider],
        dispatchableDaemonIds: () => [fx.daemonId],
        now: () => currentTime,
        dispatchLaunchMachineIntent,
        onWorkflowRunTerminal: (run) => daemonModule.lifecycle.notifyWorkflowRunTerminal(run),
      });

      const acceptAndFinish = async (
        deliveryId: string,
        issueNumber: number,
        outcome: "succeeded" | "failed",
      ) => {
        const accepted = await fx.database.acceptGitHubEvent({
          installationId,
          repositoryId,
          deliveryId,
          source: "github.issues",
          repo: "getpaseo/paseo",
          payload: {
            id: deliveryId,
            type: "issues",
            repo: "getpaseo/paseo",
            repositoryId,
            installationId,
            createdAt: currentTime.toISOString(),
            payload: {
              action: "labeled",
              label: { name: "triage" },
              issue: {
                number: issueNumber,
                title: "Fix bug",
                body: "Details",
                html_url: `https://github.com/getpaseo/paseo/issues/${String(issueNumber)}`,
                user: { login: "alice" },
              },
              repository: { id: repositoryId, full_name: "getpaseo/paseo" },
              sender: { id: 7, login: "alice", type: "User" },
            },
          },
          receivedAt: currentTime,
        });
        assert.equal(accepted.status, "accepted");
        const ev = accepted.events.find((e) => e.projectId === trigger.runtimeProjectId)!;
        await handler(ev);
        await v2Engine.processAvailable();

        const [run] = await fx.database.findTriggerRunsByProviderEventReceiptId(
          ev.providerEventReceiptId,
        );
        assert.ok(run?.outcome === "accepted");
        const [step] = await fx.database.listWorkflowStepRunsForTriggerRun(run.id);
        assert.ok(step?.agentExecutionId);

        currentTime = new Date(currentTime.getTime() + 60_000);
        await fx.database.completeWorkflowAgentExecution({
          executionId: step.agentExecutionId,
          executionStatus: outcome,
          stepStatus: outcome,
          result: outcome === "succeeded" ? { output: {} } : { reason: "agent_failed" },
          stepOutput: outcome === "succeeded" ? {} : undefined,
          observedAt: currentTime,
        });
        await v2Engine.processAvailable();

        const terminalRun = await fx.database.findTriggerRunById(run.id);
        assert.ok(terminalRun?.outcome === "accepted");
        assert.equal(terminalRun.status, outcome);

        await engine.processAvailable();
        const delivered = await fx.database.findTriggerRunById(run.id);
        assert.ok(delivered?.outcome === "accepted");
        return delivered;
      };

      try {
        const succeededRun = await acceptAndFinish("gh-triage-ok", 128, "succeeded");
        assert.equal(succeededRun.terminalNotificationAttempts, 1);
        assert.equal(succeededRun.terminalNotificationNextAttemptAt, null);
        assert.ok(succeededRun.terminalNotificationDeliveredAt !== null);
        assert.deepEqual(succeededRun.reactionState, { reactionId: 1 });
        assert.ok(
          typeof succeededRun.triggerContext === "object" && succeededRun.triggerContext !== null,
        );
        assert.equal(Reflect.get(succeededRun.triggerContext, "organizationId"), fx.organizationId);

        const failedRun = await acceptAndFinish("gh-triage-fail", 129, "failed");
        assert.equal(failedRun.terminalNotificationAttempts, 1);
        assert.equal(failedRun.terminalNotificationNextAttemptAt, null);
        assert.ok(failedRun.terminalNotificationDeliveredAt !== null);
        assert.deepEqual(failedRun.reactionState, { reactionId: 2 });

        assert.deepEqual(deletedReactions, []);
        assert.deepEqual(createdReactions, [
          {
            installationId,
            repo: "getpaseo/paseo",
            subject: { kind: "item", issueNumber: 128 },
            content: "+1",
          },
          {
            installationId,
            repo: "getpaseo/paseo",
            subject: { kind: "item", issueNumber: 129 },
            content: "-1",
          },
        ]);
      } finally {
        await engine.stop();
        await v2Engine.stop();
        await daemonModule.lifecycle.stop();
      }
    } finally {
      await fx.close();
    }
  });

  it("settles legacy stored workflow_v2 GitHub runs lacking target and reactionSubject without crashing", async () => {
    const fx = await createPGliteFixture();
    try {
      const { installationId, repositoryId } = await connectGitHub(fx);
      const yaml = `version: 2
name: legacy-gh-v2
on:
  github.issue_label_added:
    connection: getpaseo
    filters:
      repo: getpaseo/paseo
      label: triage
      from_users:
        - alice
initial: triage
states:
  triage:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Triage"
    on:
      ok:
        terminal: done
`;
      const { trigger } = await fx.triggerStore.save({ yaml, userId: fx.userId });
      const createdReactions: Parameters<GitHubReactionClient["createReaction"]>[0][] = [];
      const createdComments: unknown[] = [];
      const githubProvider = createGitHubTriggerProvider({
        configurationStoreForProject: (projectId) =>
          new ProjectConfigurationStore(fx.database, projectId),
        reactions: {
          async createReaction(input) {
            createdReactions.push(input);
            return { id: 1 };
          },
          async deleteReaction() {},
        },
        comments: {
          async createIssueComment(input) {
            createdComments.push(input);
          },
        },
      });
      const daemonModule = createDaemonModule({
        database: fx.database,
        connectionForDaemon: () => undefined,
        providers: [githubProvider],
        publicBaseUrl: "https://hub.test",
        completionTokenSecret: "test-completion-secret",
      });

      const currentTime = new Date("2026-10-01T16:10:00.000Z");
      const accepted = await fx.database.acceptGitHubEvent({
        installationId,
        repositoryId,
        deliveryId: "gh-legacy-v2-row",
        source: "github.issues",
        repo: "getpaseo/paseo",
        payload: {
          id: "gh-legacy-v2-row",
          type: "issues",
          repo: "getpaseo/paseo",
          repositoryId,
          installationId,
          createdAt: currentTime.toISOString(),
          payload: {
            action: "labeled",
            label: { name: "triage" },
            issue: { number: 130, title: "Old row" },
            sender: { id: 7, login: "alice", type: "User" },
          },
        },
        receivedAt: currentTime,
      });
      assert.equal(accepted.status, "accepted");
      const ev = accepted.events.find((e) => e.projectId === trigger.runtimeProjectId)!;

      // Seed the exact legacy minimal trigger_context shape persisted before this fix.
      const legacyTriggerContext = {
        provider: "github",
        deliveryId: ev.deliveryId,
        connectionId: ev.connectionId,
        resourceId: ev.resourceId,
        event: ev.payload,
      };
      const { run } = await fx.database.createAcceptedTriggerRun({
        organizationId: fx.organizationId,
        projectId: trigger.runtimeProjectId,
        configurationRevisionId: ev.configurationRevisionId,
        providerEventReceiptId: ev.providerEventReceiptId,
        configuredTriggerName: "legacy-gh-v2",
        prompt: "",
        inputs: {},
        triggerContext: legacyTriggerContext,
        outputContext: {
          provider: "github",
          connectionId: ev.connectionId,
          resourceId: ev.resourceId,
        },
        deadlineAt: new Date(currentTime.getTime() + 60_000),
        stepIds: ["triage"],
        createdAt: currentTime,
      });
      await fx.runtime.query(
        `update trigger_runs
           set workflow_version = 2,
               status = 'succeeded',
               completed_at = $2,
               terminal_notification_pending_at = $2
           where id = $1`,
        [run.id, currentTime],
      );

      const { engine } = createDispatcherWithEngine({
        database: fx.database,
        entitlements: fx.entitlements,
        providers: [githubProvider],
        now: () => currentTime,
        onWorkflowRunTerminal: (terminalRun) =>
          daemonModule.lifecycle.notifyWorkflowRunTerminal(terminalRun),
      });
      try {
        await engine.processAvailable();
        const settled = await fx.database.findTriggerRunById(run.id);
        assert.ok(settled?.outcome === "accepted");
        assert.equal(settled.terminalNotificationAttempts, 1);
        assert.equal(settled.terminalNotificationNextAttemptAt, null);
        assert.ok(settled.terminalNotificationDeliveredAt !== null);
        assert.equal(settled.reactionState, null);
        assert.deepEqual(createdReactions, []);
        assert.deepEqual(createdComments, []);

        // Execution-limit denial on a legacy row must also no-op cleanly instead of throwing.
        const limitResult = await daemonModule.lifecycle.notifyWorkflowRunTerminal({
          ...settled,
          status: "failed",
          failureReason: JSON.stringify({
            error: "entitlement_denied",
            entitlement: "executions.monthly",
            kind: "meter",
            limit: 50,
            current: 50,
          }),
        });
        assert.equal(limitResult, null);
        assert.deepEqual(createdReactions, []);
        assert.deepEqual(createdComments, []);
      } finally {
        await engine.stop();
        await daemonModule.lifecycle.stop();
      }
    } finally {
      await fx.close();
    }
  });
});
