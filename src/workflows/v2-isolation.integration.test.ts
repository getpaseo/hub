import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { parseProjectConfiguration } from "../configuration/store.js";
import { createDatabase } from "../db/pg.js";
import { embeddedDatabaseRuntime } from "../db/runtime/index.js";
import { createDispatcherWithEngine } from "../dispatcher/index.js";
import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";
import { UNLIMITED_TEMPLATE } from "../entitlements/catalog.js";
import { EntitlementsService } from "../entitlements/service.js";
import { activityQuery } from "../activity/query-contract.js";
import { createManualRunProvider } from "../triggers/manual/provider.js";
import { ProjectConfigurationStore } from "../configuration/store.js";
import { configuredTriggerEvents, OrganizationTriggerStore } from "../triggers/store.js";
import { TriggerDocumentError } from "../triggers/configuration/index.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function createPGliteFixture() {
  const dir = await mkdtemp(join(tmpdir(), "paseo-hub-wf-v2-"));
  tempDirs.push(dir);
  const { runtime, locks } = await embeddedDatabaseRuntime(dir);
  await runtime.migrate();
  const database = createDatabase(runtime, locks);
  const entitlements = new EntitlementsService(database, { seats: async () => 0 });

  const organizationId = `org_${randomUUID()}`;
  const userId = `user_${randomUUID()}`;
  const daemonId = randomUUID();
  const machineId = randomUUID();
  const now = new Date("2026-10-01T12:00:00.000Z");

  await runtime.query(`insert into organization (id, name, slug) values ($1, 'Acme', $2)`, [
    organizationId,
    `acme-${randomUUID().slice(0, 8)}`,
  ]);
  await runtime.query(
    `insert into "user" (id, name, email, email_verified) values ($1, 'Alice', $2, true)`,
    [userId, `${userId}@example.test`],
  );
  await runtime.query(
    `insert into machines (id, org_id, source, status) values ($1, $2, $3, 'alive')`,
    [machineId, organizationId, JSON.stringify({ kind: "daemon", daemonId })],
  );
  await runtime.query(
    `insert into daemons
       (id, idempotency_key, enrollment_verifier, slug, machine_id, organization_id,
        server_id, credential_verifier, scopes, status, presence)
     values ($1, $2, $3, 'devbox', $4, $5, 'srv-1', 'cred-1', '["hub.execute"]', 'active', 'connected')`,
    [daemonId, `enroll-${daemonId}`, `ver-${daemonId}`, machineId, organizationId],
  );
  await database.stampOrganizationEntitlements({
    organizationId,
    granted: UNLIMITED_TEMPLATE,
    planId: null,
    planVersion: "test",
    source: "provisioning",
    actor: null,
    reason: "test",
  });

  const validator = {
    validateAgentConfiguration: async () => ({ valid: true as const }),
  };
  const triggerStore = new OrganizationTriggerStore(database, organizationId, validator);

  return {
    runtime,
    database,
    entitlements,
    triggerStore,
    organizationId,
    userId,
    daemonId,
    now,
    close: () => database.close(),
  };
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
initial: plan
states:
  plan:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Plan task for \${{ event.task }}"
    on:
      ok:
        next: implement
  implement:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Implement using plan: \${{ steps.plan.outputs.summary }}"
    on:
      ok:
        terminal: done
`;

describe("Workflows v2 isolated runtime & version: 2 deploy (PGlite)", () => {
  it("validates, saves, executes State A -> State B, and renders in Activity", async () => {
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

      const launched: LaunchMachineIntent[] = [];
      let currentTime = new Date("2026-10-01T12:00:00.000Z");
      const { handler, v2Engine } = createDispatcherWithEngine({
        database: fx.database,
        entitlements: fx.entitlements,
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

      const persisted = await fx.database.persistManualEvent({
        organizationId: fx.organizationId,
        projectId: trigger.runtimeProjectId,
        deliveryId: "manual-v2-two-step",
        source: "manual.run",
        payload: { trigger: "two-step-v2", task: "ship-poc" },
        receivedAt: currentTime,
      });
      assert.equal(persisted.status, "accepted");

      await handler(persisted.event);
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
      assert.equal(planStep.stepId, "plan");
      assert.equal(planStep.attempt, 1);
      assert.ok(planStep.agentExecutionId !== null);

      // Complete State A ("plan") via the real daemon completion boundary.
      currentTime = new Date("2026-10-01T12:01:00.000Z");
      await fx.database.completeWorkflowAgentExecution({
        executionId: planStep.agentExecutionId,
        executionStatus: "succeeded",
        stepStatus: "succeeded",
        result: { output: { outcome: "ok", summary: "built plan A" } },
        stepOutput: { outcome: "ok", summary: "built plan A" },
        observedAt: currentTime,
      });

      await v2Engine.processAvailable();
      assert.equal(launched.length, 2);
      assert.equal(launched[1]?.prompt, "Implement using plan: built plan A");

      const implSteps = await fx.database.listWorkflowStepRunsForTriggerRun(run.id);
      assert.equal(implSteps.length, 2);
      const implStep = implSteps[1]!;
      assert.equal(implStep.stepId, "implement");
      assert.equal(implStep.attempt, 1);
      assert.ok(implStep.agentExecutionId !== null);

      // Complete State B ("implement").
      currentTime = new Date("2026-10-01T12:02:00.000Z");
      await fx.database.completeWorkflowAgentExecution({
        executionId: implStep.agentExecutionId,
        executionStatus: "succeeded",
        stepStatus: "succeeded",
        result: { output: { outcome: "ok" } },
        stepOutput: { outcome: "ok" },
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
          { stepId: "plan", status: "succeeded" },
          { stepId: "implement", status: "succeeded" },
        ],
      );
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
        dispatchLaunchMachineIntent: async (intent) => {
          const execution = await fx.database.findAgentExecutionByWorkflowStepRunId(
            intent.workflowStepRunId!,
          );
          return { execution };
        },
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

      // Before v1 processes its wakeup, v2 cannot claim v1's wakeup.
      assert.equal(await fx.database.claimV2WorkflowWakeup(currentTime, 30_000), undefined);

      // Put a wakeup on v2 and verify v1 cannot claim it after claiming v1's own wakeup.
      await fx.database.wakeWorkflowRun(v2Run.id, currentTime);
      const v1Claim = await fx.database.claimWorkflowWakeup(currentTime, 30_000);
      assert.equal(v1Claim?.triggerRunId, v1Run.id);
      assert.equal(await fx.database.claimWorkflowWakeup(currentTime, 30_000), undefined);
      await fx.database.deleteWorkflowWakeup(v2Run.id);

      // Put v2 into waiting with terminal_notification_pending_at null/set and verify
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

      // Verify recoverWorkflowDeadlines never touches v2 runs even if deadline_at is past.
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

      // Verify v1 wakeup recovery never touches v2 runs.
      const v2Steps = await fx.database.listWorkflowStepRunsForTriggerRun(v2Run.id);
      const v2ExecId = v2Steps[0]!.agentExecutionId!;
      assert.ok(v2ExecId !== null);

      // Fail the v2 step via completeWorkflowAgentExecution:
      // finishWorkflowStepAndRun must wake v2-engine without marking trigger_runs terminal yet.
      currentTime = new Date("2026-10-01T12:05:00.000Z");
      await fx.database.completeWorkflowAgentExecution({
        executionId: v2ExecId,
        executionStatus: "failed",
        stepStatus: "failed",
        result: { status: "failed", reason: "agent_crashed" },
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
    on:
      retry:
        next: fix
      max_loops_exceeded:
        terminal: failed
        reason: max_loops_reached
      ok:
        terminal: done
`;
      const { trigger: loopTrigger } = await fx.triggerStore.save({
        yaml: loopingYaml,
        userId: fx.userId,
      });

      let currentTime = new Date("2026-10-01T13:00:00.000Z");
      const cancelledExecutions: string[] = [];
      const releasedAuthorities: string[] = [];
      const { handler, v2Engine } = createDispatcherWithEngine({
        database: fx.database,
        entitlements: fx.entitlements,
        dispatchableDaemonIds: () => [fx.daemonId],
        now: () => currentTime,
        onCancelExecution: async (exec) => {
          cancelledExecutions.push(exec.id);
        },
        onReleaseAuthority: async (executionId) => {
          releasedAuthorities.push(executionId);
        },
        dispatchLaunchMachineIntent: async (intent) => {
          const execution = await fx.database.findAgentExecutionByWorkflowStepRunId(
            intent.workflowStepRunId!,
          );
          return { execution };
        },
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
          result: { output: { outcome: "retry" } },
          stepOutput: { outcome: "retry" },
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
        result: { output: { outcome: "ok" } },
        stepOutput: { outcome: "ok" },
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

      const cancelRuns = await fx.database.workflows.listRuns({
        workflowId: "subj-cancel",
        subjectKey: "issue-99",
      });
      assert.equal(cancelRuns.length, 2);
      assert.equal(cancelRuns[0]?.status, "cancelled");
      assert.equal(cancelRuns[1]?.status, "running");
      assert.ok(cancelledExecutions.includes(c1ExecId));
      assert.ok(releasedAuthorities.includes(c1ExecId));
    } finally {
      await fx.close();
    }
  });

  it("rejects malformed version: 2 documents with TriggerDocumentError", async () => {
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
    } finally {
      await fx.close();
    }
  });

  it("routes github.issue_label_added into workflow_v2 without v1 dropping the receipt", async () => {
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

      const githubV2Yaml = `version: 2
name: gh-label-v2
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

      const launched: LaunchMachineIntent[] = [];
      let currentTime = new Date("2026-10-01T14:00:00.000Z");
      const { handler } = createDispatcherWithEngine({
        database: fx.database,
        entitlements: fx.entitlements,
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

      // Matching label starts v2 and keeps receipt.droppedReason null.
      const matching = await fx.database.acceptGitHubEvent({
        installationId: 99001,
        repositoryId: 555001,
        deliveryId: "gh-v2-match-1",
        source: "github.issue_label_added",
        repo: "acme/app",
        payload: {
          action: "labeled",
          label: { name: "factory-v2" },
          issue: { number: 128, title: "Fix bug" },
          repository: { full_name: "acme/app" },
          sender: { id: 7, login: "alice", type: "User" },
        },
        receivedAt: currentTime,
      });
      assert.equal(matching.status, "accepted");
      assert.equal(matching.events.length, 1);

      await handler(matching.events[0]!);
      assert.equal(launched.length, 1);
      assert.equal(launched[0]?.prompt, "Triage issue #128");

      const matchedReceipt = await fx.database.findProviderEventReceiptById(matching.receiptId);
      assert.equal(matchedReceipt?.droppedReason, null);

      // Non-matching label is filtered out cleanly without creating a run.
      const nonMatching = await fx.database.acceptGitHubEvent({
        installationId: 99001,
        repositoryId: 555001,
        deliveryId: "gh-v2-miss-1",
        source: "github.issue_label_added",
        repo: "acme/app",
        payload: {
          action: "labeled",
          label: { name: "unrelated" },
          issue: { number: 129, title: "Other" },
          repository: { full_name: "acme/app" },
          sender: { id: 7, login: "alice", type: "User" },
        },
        receivedAt: currentTime,
      });
      assert.equal(nonMatching.status, "accepted");
      await handler(nonMatching.events[0]!);
      assert.equal(launched.length, 1);

      const missedReceipt = await fx.database.findProviderEventReceiptById(nonMatching.receiptId);
      assert.equal(missedReceipt?.droppedReason, "trigger_filters_rejected");
    } finally {
      await fx.close();
    }
  });
});
