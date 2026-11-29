import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { afterEach, describe, it } from "vitest";
import { createWorkflowEngine } from "@getpaseo/workflows";
import { compileWorkflowYaml } from "@getpaseo/workflows/yaml";
import { createFakeAgentRunner, createFakeClock } from "@getpaseo/workflows/testing";
import { createDatabase } from "../db/pg.js";
import { embeddedDatabaseRuntime } from "../db/runtime/index.js";
import { UNLIMITED_TEMPLATE } from "../entitlements/catalog.js";
import { EntitlementsService } from "../entitlements/service.js";
import { DurableWorkflowEngine } from "./engine.js";
import { HubGateSink } from "./hub-gate-sink.js";
import { durableExecutionId } from "./step-context.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "paseo-hub-wf-store-"));
  tempDirs.push(dir);
  return dir;
}

async function seedOrganizationFixture(
  runtime: Awaited<ReturnType<typeof embeddedDatabaseRuntime>>["runtime"],
) {
  const organizationId = `org_${randomUUID()}`;
  const projectId = randomUUID();
  const revisionId = randomUUID();
  const receiptId = randomUUID();
  const userId = `user_${randomUUID()}`;

  await runtime.query(`insert into organization (id, name, slug) values ($1, $2, $3)`, [
    organizationId,
    "Test Org",
    `slug-${randomUUID().slice(0, 8)}`,
  ]);
  await runtime.query(
    `insert into "user" (id, name, email, email_verified) values ($1, 'Tester', $2, true)`,
    [userId, `${userId}@example.test`],
  );
  await runtime.query(
    `insert into projects (id, organization_id, name, slug, status, created_by_user_id)
     values ($1, $2, 'Test Project', $3, 'active', $4)`,
    [projectId, organizationId, `proj-${randomUUID().slice(0, 8)}`, userId],
  );
  await runtime.query(
    `insert into project_configuration_revisions
       (id, project_id, organization_id, version, source_kind, source_evidence, raw_yaml, normalized_configuration, content_hash)
     values ($1, $2, $3, 1, 'manual', '{}'::jsonb, '', '{"environments":[],"triggers":[]}'::jsonb, $4)`,
    [revisionId, projectId, organizationId, `hash-${randomUUID()}`],
  );
  await runtime.query(
    `insert into provider_event_receipts
       (id, organization_id, provider, delivery_id, source, payload)
     values ($1, $2, 'manual', $3, 'manual.run', '{}'::jsonb)`,
    [receiptId, organizationId, `delivery-${randomUUID()}`],
  );

  return {
    organizationId,
    projectId,
    configurationRevisionId: revisionId,
    defaultReceiptId: receiptId,
  };
}

describe("HubWorkflowStore on PGlite", () => {
  it("upgrades live v0.12.0 trigger_runs and workflow_step_runs rows cleanly without data loss", async () => {
    const dir = await createTempDir();
    const allMigrations = readMigrationFiles({ migrationsFolder: join(process.cwd(), "drizzle") });
    // Apply up through 0054_terminal_notification_retries
    const hasTerminalNotificationCol = (sql: string) =>
      sql.includes("terminal_notification_next_attempt_at");
    const preSlice2Index = allMigrations.findIndex((m) => m.sql.some(hasTerminalNotificationCol));
    assert.ok(preSlice2Index >= 0, "expected 0054 migration in drizzle/");
    const baselineMigrations = allMigrations.slice(0, preSlice2Index + 1);
    assert.ok(
      allMigrations.length > baselineMigrations.length,
      "expected a new Slice 2 migration after 0054",
    );

    const pglite = new PGlite(dir);
    await pglite.waitReady;
    await pglite.exec(`
      create schema if not exists drizzle;
      create table if not exists drizzle.__drizzle_migrations (
        id serial primary key,
        hash text not null,
        created_at bigint
      );
    `);
    for (const migration of baselineMigrations) {
      for (const stmt of migration.sql) await pglite.exec(stmt);
      await pglite.query(
        `insert into drizzle.__drizzle_migrations (hash, created_at) values ($1, $2)`,
        [migration.hash, migration.folderMillis],
      );
    }

    const orgId = `org_${randomUUID()}`;
    const projId = randomUUID();
    const revId = randomUUID();
    const receiptId = randomUUID();
    const runId = randomUUID();
    const stepId = randomUUID();
    const userId = `user_${randomUUID()}`;
    await pglite.query(`insert into organization (id, name, slug) values ($1, 'Prod', $2)`, [
      orgId,
      `prod-${randomUUID().slice(0, 8)}`,
    ]);
    await pglite.query(
      `insert into "user" (id, name, email, email_verified) values ($1, 'User', $2, true)`,
      [userId, `${userId}@example.test`],
    );
    await pglite.query(
      `insert into projects (id, organization_id, name, slug, status, created_by_user_id)
       values ($1, $2, 'Repo', $3, 'active', $4)`,
      [projId, orgId, `repo-${randomUUID().slice(0, 8)}`, userId],
    );
    await pglite.query(
      `insert into project_configuration_revisions
         (id, project_id, organization_id, version, source_kind, source_evidence, raw_yaml, normalized_configuration, content_hash)
       values ($1, $2, $3, 1, 'manual', '{}'::jsonb, '', '{"environments":[],"triggers":[]}'::jsonb, $4)`,
      [revId, projId, orgId, `hash-${randomUUID()}`],
    );
    await pglite.query(
      `insert into provider_event_receipts
         (id, organization_id, provider, delivery_id, source, payload)
       values ($1, $2, 'github', $3, 'github.issue_created', '{}'::jsonb)`,
      [receiptId, orgId, `del-${randomUUID()}`],
    );
    await pglite.query(
      `insert into trigger_runs
         (id, organization_id, project_id, configuration_revision_id, provider_event_receipt_id,
          configured_trigger_name, outcome, status, prompt, inputs, values, trigger_context, output_context, deadline_at)
       values ($1, $2, $3, $4, $5, 'legacy-trigger', 'accepted', 'succeeded', 'hello', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, now())`,
      [runId, orgId, projId, revId, receiptId],
    );
    await pglite.query(
      `insert into workflow_step_runs
         (id, trigger_run_id, step_id, ordinal, status)
       values ($1, $2, 'run', 0, 'succeeded')`,
      [stepId, runId],
    );
    await pglite.close();

    // Now run runtime.migrate() with Slice 2 migration included
    const bundle = await embeddedDatabaseRuntime(dir);
    try {
      await bundle.runtime.migrate();
      const upgradedRun = await bundle.runtime.query<{
        subject_key: string | null;
        current_state: string | null;
        loop_counts: Record<string, number>;
        state_data: Record<string, unknown>;
      }>(
        `select subject_key, current_state, loop_counts, state_data from trigger_runs where id = $1`,
        [runId],
      );
      assert.equal(upgradedRun.rows[0]?.subject_key, null);
      assert.equal(upgradedRun.rows[0]?.current_state, null);
      assert.deepEqual(upgradedRun.rows[0]?.loop_counts, {});
      assert.deepEqual(upgradedRun.rows[0]?.state_data, {});

      const upgradedStep = await bundle.runtime.query<{ attempt: number }>(
        `select attempt from workflow_step_runs where id = $1`,
        [stepId],
      );
      assert.equal(upgradedStep.rows[0]?.attempt, 1);

      // Verify new tables exist and accept valid rows
      const tables = await bundle.runtime.query<{ table_name: string }>(
        `select table_name from information_schema.tables
         where table_schema = 'public'
           and table_name in ('workflow_waits', 'workflow_gates', 'workflow_outputs')
         order by table_name`,
      );
      assert.deepEqual(
        tables.rows.map((r) => r.table_name),
        ["workflow_gates", "workflow_outputs", "workflow_waits"],
      );
    } finally {
      await bundle.runtime.close();
    }
  });

  it("enforces subject conflict policies (ignore, signal, queue, cancel_previous) and wakeup leases", async () => {
    const dir = await createTempDir();
    const bundle = await embeddedDatabaseRuntime(dir);
    try {
      await bundle.runtime.migrate();
      const scope = await seedOrganizationFixture(bundle.runtime);
      const database = createDatabase(bundle.runtime, bundle.locks);
      const store = database.workflowStore(scope);
      const t0 = new Date("2026-11-29T10:00:00.000Z");

      // 1. Start initial run on subject S1
      const first = await store.acceptRun({
        workflowId: "wf-subject",
        initialState: "triage",
        subjectKey: "repo#1",
        subjectData: { issue: 1 },
        onConflict: "ignore",
        inputs: {},
        now: t0,
      });
      assert.equal(first.action, "started");

      // 2. Ignore policy returns existingRun
      const ignored = await store.acceptRun({
        workflowId: "wf-subject",
        initialState: "triage",
        subjectKey: "repo#1",
        subjectData: {},
        onConflict: "ignore",
        inputs: {},
        now: t0,
      });
      assert.equal(ignored.action, "ignored");
      assert.equal(ignored.existingRun.id, first.run.id);

      // 3. Signal policy returns existingRun
      const signaled = await store.acceptRun({
        workflowId: "wf-subject",
        initialState: "triage",
        subjectKey: "repo#1",
        subjectData: {},
        onConflict: "signal",
        inputs: {},
        now: t0,
      });
      assert.equal(signaled.action, "signal");
      assert.equal(signaled.existingRun.id, first.run.id);

      // 4. Queue policy queues a second run and dequeues once first completes
      const queued = await store.acceptRun({
        workflowId: "wf-subject",
        initialState: "triage",
        subjectKey: "repo#1",
        subjectData: {},
        onConflict: "queue",
        inputs: { n: 2 },
        now: new Date(t0.getTime() + 1_000),
      });
      assert.equal(queued.action, "queued");
      assert.equal(queued.run.status, "queued");

      // While first is running, dequeueNextRun returns undefined
      assert.equal(
        await store.dequeueNextRun("wf-subject", "repo#1", new Date(t0.getTime() + 2_000)),
        undefined,
      );

      // 5. Cancel previous supersedes the active run (including open gates/waits)
      const attempt = await store.beginStepAttempt({
        runId: first.run.id,
        stepId: "triage",
        incrementLoop: true,
        now: t0,
      });
      const gate = await store.openGate({
        runId: first.run.id,
        workflowId: "wf-subject",
        stepId: "triage",
        attemptId: attempt.id,
        title: "Need decision",
        choices: [{ id: "ok", label: "OK" }],
        openedAt: t0,
      });
      const replaced = await store.acceptRun({
        workflowId: "wf-subject",
        initialState: "triage",
        subjectKey: "repo#1",
        subjectData: {},
        onConflict: "cancel_previous",
        inputs: { n: 3 },
        now: new Date(t0.getTime() + 3_000),
      });
      assert.equal(replaced.action, "replaced");
      assert.equal(replaced.cancelledRun.id, first.run.id);
      assert.equal(replaced.cancelledRun.status, "cancelled");
      assert.equal((await store.getGate(gate.id))?.status, "cancelled");

      // Complete replaced run, then dequeue queued run
      await store.transitionRun({
        runId: replaced.run.id,
        status: "done",
        now: new Date(t0.getTime() + 4_000),
      });
      const dequeued = await store.dequeueNextRun(
        "wf-subject",
        "repo#1",
        new Date(t0.getTime() + 5_000),
      );
      assert.ok(dequeued);
      assert.equal(dequeued.id, queued.run.id);
      assert.equal(dequeued.status, "running");

      // 6. Wakeup lease claim with FOR UPDATE SKIP LOCKED
      await database.wakeWorkflowRun(dequeued.id, t0);
      const claimed = await database.claimWorkflowWakeup(t0, 5_000);
      assert.ok(claimed);
      assert.equal(claimed.triggerRunId, dequeued.id);
      assert.equal(
        await database.claimWorkflowWakeup(new Date(t0.getTime() + 1_000), 5_000),
        undefined,
      );
      const reclaimed = await database.claimWorkflowWakeup(new Date(t0.getTime() + 5_001), 5_000);
      assert.equal(reclaimed?.triggerRunId, dequeued.id);
      await database.deleteWorkflowWakeup(dequeued.id);
    } finally {
      await bundle.runtime.close();
    }
  });

  it("runs a multi-state loop -> gate -> publish -> wait.workflow flow end-to-end on PGlite", async () => {
    const dir = await createTempDir();
    const bundle = await embeddedDatabaseRuntime(dir);
    try {
      await bundle.runtime.migrate();
      const scope = await seedOrganizationFixture(bundle.runtime);
      const db = createDatabase(bundle.runtime, bundle.locks);
      const store = db.workflowStore(scope);
      const clock = createFakeClock("2026-11-29T12:00:00.000Z");
      const gateEvents: string[] = [];
      const gateSink = new HubGateSink({
        onOpened: async (gate) => {
          gateEvents.push(`opened:${gate.id}`);
        },
        onResolved: async (gate) => {
          gateEvents.push(`resolved:${gate.id}:${gate.resolution?.choice}`);
        },
        onExpired: async (gate) => {
          gateEvents.push(`expired:${gate.id}`);
        },
      });
      const runner = createFakeAgentRunner((req) => {
        if (req.workflowId === "child-review") {
          return {
            status: "completed",
            outcome: "approved",
            output: { outcome: "approved", sha: "abc123" },
          };
        }
        if (req.stepId === "fix") {
          return {
            status: "completed",
            outcome: "retry",
            output: { outcome: "retry" },
          };
        }
        return { status: "completed", outcome: "ok" };
      });

      const childWorkflow = compileWorkflowYaml(`
name: child-review
on:
  manual.run: {}
initial: review
states:
  review:
    kind: agent
    agent: { provider: codex }
    prompt: Review \${{ inputs.sha }}
    on:
      approved: { terminal: succeeded }
publish:
  key: "review:\${{ inputs.sha }}"
  payload:
    verdict: "\${{ steps.review.outputs.outcome }}"
    sha: "\${{ steps.review.outputs.sha }}"
`);

      const parentWorkflow = compileWorkflowYaml(`
name: parent-flow
on:
  manual.run: {}
subject:
  key: "pr:\${{ inputs.sha }}"
  on_conflict: ignore
initial: fix
states:
  fix:
    kind: agent
    max_loops: 2
    agent: { provider: codex }
    prompt: Fix attempt
    on:
      retry: { next: fix }
      max_loops_exceeded: { next: approval }
  approval:
    kind: gate
    title: "Approve retry?"
    recommended: dispatch_review
    choices:
      - { id: dispatch_review, label: "Dispatch review" }
      - { id: abort, label: "Abort" }
    timeout: 1h
    on:
      dispatch_review: { next: wait_review }
      abort: { terminal: cancelled, reason: aborted_by_human }
      timeout: { terminal: cancelled, reason: gate_timed_out }
  wait_review:
    kind: wait.workflow
    workflow: child-review
    correlation_key: "review:\${{ inputs.sha }}"
    dispatch_if_missing: true
    inputs:
      sha: "\${{ inputs.sha }}"
    timeout: 1h
    on:
      approved: { terminal: succeeded }
      timeout: { terminal: failed, reason: review_timeout }
`);

      const engine = createWorkflowEngine({
        store,
        runner,
        gates: gateSink,
        integrations: [],
        clock,
        workflows: [childWorkflow, parentWorkflow],
      });

      const parentRun = await engine.start({
        workflowId: "parent-flow",
        inputs: { sha: "abc123" },
      });

      // After 2 loop attempts, fix hits max_loops_exceeded and opens gate
      assert.equal(parentRun.status, "waiting");
      assert.equal(parentRun.currentState, "approval");
      assert.equal(parentRun.loopCounts["fix"], 2);
      const fixAttempts = parentRun.attempts.filter((a) => a.stepId === "fix");
      assert.deepEqual(
        fixAttempts.map((a) => a.attempt),
        [1, 2],
      );

      const openGates = await engine.listOpenGates({ runId: parentRun.id });
      assert.equal(openGates.length, 1);
      assert.equal(gateEvents.length, 1);

      // Resolve gate -> wait_review dispatches child-review -> child publishes -> parent completes
      const completedParent = await engine.resolveGate(openGates[0]!.id, {
        choice: "dispatch_review",
        actor: "mo",
        note: "go ahead",
      });
      assert.equal(completedParent.status, "done");
      assert.equal(gateEvents.length, 2);

      // Verify published output exists in workflow_outputs
      const published = await store.findWorkflowOutput("child-review", "review:abc123");
      assert.deepEqual(published?.payload, { verdict: "approved", sha: "abc123" });

      // Verify Activity views can read the migrated/new trigger_runs & workflow_step_runs rows
      const activityDetail = await db.activity.findRun(
        scope.organizationId,
        parentRun.id,
        clock.now(),
      );
      assert.ok(activityDetail);
      assert.equal(activityDetail.steps.filter((s) => s.stepId === "fix").length, 2);
    } finally {
      await bundle.runtime.close();
    }
  });

  it("isolates runs, gates, waits, and outputs across scopes and assigns deterministic step execution ids", async () => {
    const dir = await createTempDir();
    const bundle = await embeddedDatabaseRuntime(dir);
    try {
      await bundle.runtime.migrate();
      const scopeA = await seedOrganizationFixture(bundle.runtime);
      const scopeB = await seedOrganizationFixture(bundle.runtime);
      const db = createDatabase(bundle.runtime, bundle.locks);
      const storeA = db.workflowStore(scopeA);
      const storeB = db.workflowStore(scopeB);
      const t0 = new Date("2026-11-29T13:00:00.000Z");

      const runA = await storeA.acceptRun({
        workflowId: "shared-wf",
        initialState: "step-1",
        subjectKey: "same-key",
        subjectData: {},
        onConflict: "ignore",
        inputs: {},
        now: t0,
      });
      assert.equal(runA.action, "started");

      const attemptA = await storeA.beginStepAttempt({
        runId: runA.run.id,
        stepId: "step-1",
        incrementLoop: true,
        now: t0,
      });
      assert.equal(
        attemptA.executionId,
        durableExecutionId({
          triggerRunId: runA.run.id,
          configurationRevisionId: scopeA.configurationRevisionId,
          triggerName: "shared-wf",
          workflowStepRunId: attemptA.id,
        }),
      );
      await assert.rejects(
        () =>
          storeA.beginStepAttempt({
            runId: runA.run.id,
            stepId: "step-1",
            incrementLoop: true,
            now: t0,
          }),
        /already has an active attempt/,
      );

      const gateA = await storeA.openGate({
        runId: runA.run.id,
        workflowId: "shared-wf",
        stepId: "step-1",
        attemptId: attemptA.id,
        title: "Org A Gate",
        choices: [{ id: "ok", label: "OK" }],
        openedAt: t0,
      });
      await storeA.suspendStepAttempt(attemptA.id, {
        kind: "gate",
        gateId: gateA.id,
        wakeAt: new Date(t0.getTime() + 60_000),
      });
      await storeA.transitionRun({
        runId: runA.run.id,
        status: "waiting",
        currentState: "step-1",
        now: t0,
      });

      const waitersOnB = await storeB.publishWorkflowOutput({
        workflowId: "shared-wf",
        outputKey: "k1",
        payload: { from: "B" },
        publishedAt: t0,
      });
      assert.deepEqual(waitersOnB, []);
      assert.equal(await storeA.findWorkflowOutput("shared-wf", "k1"), undefined);

      assert.equal(await storeB.loadRun(runA.run.id), undefined);
      assert.deepEqual(await storeB.listRuns(), []);
      assert.equal(await storeB.getGate(gateA.id), undefined);
      assert.deepEqual(await storeB.listOpenGates(), []);
      assert.equal(await storeB.resolveGate(gateA.id, { choice: "ok", resolvedAt: t0 }), undefined);
      assert.deepEqual(await storeB.listSuspendedWaits(), []);
      assert.deepEqual(await storeB.findExpiredWaits(new Date(t0.getTime() + 120_000)), []);

      // Tenant B can start and dequeue its own queued run under the exact same workflowId + subjectKey
      const firstB = await storeB.acceptRun({
        workflowId: "shared-wf",
        initialState: "step-1",
        subjectKey: "same-key",
        subjectData: {},
        onConflict: "queue",
        inputs: {},
        now: t0,
      });
      const secondB = await storeB.acceptRun({
        workflowId: "shared-wf",
        initialState: "step-1",
        subjectKey: "same-key",
        subjectData: {},
        onConflict: "queue",
        inputs: {},
        now: new Date(t0.getTime() + 1_000),
      });
      assert.equal(firstB.action, "started");
      assert.equal(secondB.action, "queued");
      await storeB.transitionRun({
        runId: firstB.run.id,
        status: "done",
        now: new Date(t0.getTime() + 2_000),
      });
      const dequeuedB = await storeB.dequeueNextRun(
        "shared-wf",
        "same-key",
        new Date(t0.getTime() + 3_000),
      );
      assert.equal(dequeuedB?.id, secondB.run.id);
    } finally {
      await bundle.runtime.close();
    }
  });

  it("advances multi-state native WorkflowIR runs via DurableWorkflowEngine after completeWorkflowAgentExecution", async () => {
    const dir = await createTempDir();
    const bundle = await embeddedDatabaseRuntime(dir);
    try {
      await bundle.runtime.migrate();
      const scope = await seedOrganizationFixture(bundle.runtime);
      const db = createDatabase(bundle.runtime, bundle.locks);
      const entitlements = new EntitlementsService(db, { seats: async () => 0 });
      await entitlements.stamp(scope.organizationId, UNLIMITED_TEMPLATE, {
        source: "provisioning",
        planId: null,
      });

      const daemonId = randomUUID();
      const tokenVerifier = `ver-${randomUUID()}`;
      await db.issueEnrollmentToken({
        id: randomUUID(),
        verifier: tokenVerifier,
        organizationId: scope.organizationId,
        expiresAt: new Date("2099-01-01T00:00:00.000Z"),
        consumedAt: null,
      });
      const enrolled = await db.enrollDaemon({
        daemonId,
        idempotencyKey: `idem-${randomUUID()}`,
        suggestedSlug: "factory",
        tokenVerifier,
        serverId: "srv-1",
        daemonPublicKey: "pk-1",
        credentialVerifier: "cv-1",
        permissions: [],
        now: new Date(),
      });
      if (enrolled === undefined || !("id" in enrolled)) {
        throw new Error("failed to enroll test daemon");
      }
      const enrolledDaemonId = enrolled.id;

      const twoStepWorkflow = compileWorkflowYaml(`
name: two-step-native
on:
  manual.run: {}
initial: step1
states:
  step1:
    kind: agent
    target: { daemon: factory, cwd: /repo }
    agent: { provider: codex }
    prompt: First step
    on:
      next_step: { next: step2 }
  step2:
    kind: agent
    target: { daemon: factory, cwd: /repo }
    agent: { provider: codex }
    prompt: Second step
    on:
      ok: { terminal: succeeded }
`);

      const store = db.workflowStore(scope);
      const t0 = new Date("2026-11-29T14:00:00.000Z");
      const accepted = await store.acceptRun({
        workflowId: "two-step-native",
        initialState: "step1",
        subjectData: {},
        inputs: {},
        now: t0,
      });
      assert.equal(accepted.action, "started");
      await bundle.runtime.query(
        `update trigger_runs
         set state_data = jsonb_set(coalesce(state_data, '{}'::jsonb), '{workflowIr}', $2::jsonb, true)
         where id = $1`,
        [accepted.run.id, JSON.stringify(twoStepWorkflow)],
      );
      await db.wakeWorkflowRun(accepted.run.id, t0);

      let currentTime = t0;
      const dispatchedSteps: string[] = [];
      const engine = new DurableWorkflowEngine({
        database: db,
        entitlements,
        now: () => currentTime,
        dispatchableDaemonIds: () => [enrolledDaemonId],
        dispatchLaunchMachineIntent: async (intent) => {
          dispatchedSteps.push(`${intent.triggerName}:${intent.prompt}`);
          const execution = await db.findAgentExecutionByWorkflowStepRunId(
            intent.workflowStepRunId!,
          );
          return { execution };
        },
      });

      await engine.processAvailable();
      assert.deepEqual(dispatchedSteps, ["two-step-native:First step"]);

      const stepsAfterStart = await db.listWorkflowStepRunsForTriggerRun(accepted.run.id);
      assert.equal(stepsAfterStart.length, 1);
      const t1 = new Date(t0.getTime() + 1_000);
      await db.completeWorkflowAgentExecution({
        executionId: stepsAfterStart[0]!.agentExecutionId!,
        executionStatus: "succeeded",
        stepStatus: "succeeded",
        result: { outcome: "next_step" },
        stepOutput: { outcome: "next_step" },
        observedAt: t1,
      });

      currentTime = t1;
      await engine.processAvailable();
      assert.deepEqual(dispatchedSteps, [
        "two-step-native:First step",
        "two-step-native:Second step",
      ]);

      const stepsAfterAdvance = await db.listWorkflowStepRunsForTriggerRun(accepted.run.id);
      assert.deepEqual(
        stepsAfterAdvance.map((s) => ({ stepId: s.stepId, status: s.status })),
        [
          { stepId: "step1", status: "succeeded" },
          { stepId: "step2", status: "running" },
        ],
      );

      const t2 = new Date(t0.getTime() + 2_000);
      await db.completeWorkflowAgentExecution({
        executionId: stepsAfterAdvance[1]!.agentExecutionId!,
        executionStatus: "succeeded",
        stepStatus: "succeeded",
        result: { outcome: "ok" },
        stepOutput: { outcome: "ok" },
        observedAt: t2,
      });

      currentTime = t2;
      await engine.processAvailable();
      const finishedRun = await db.findTriggerRunById(accepted.run.id);
      assert.equal(finishedRun?.outcome, "accepted");
      assert.equal(finishedRun.status, "succeeded");
    } finally {
      await bundle.runtime.close();
    }
  });

  it("derives event.prompt and scalar inputs from trigger_runs when state_data.event is absent", async () => {
    const dir = await createTempDir();
    const bundle = await embeddedDatabaseRuntime(dir);
    try {
      await bundle.runtime.migrate();
      const scope = await seedOrganizationFixture(bundle.runtime);
      const db = createDatabase(bundle.runtime, bundle.locks);
      const created = await db.createAcceptedTriggerRun({
        organizationId: scope.organizationId,
        projectId: scope.projectId,
        configurationRevisionId: scope.configurationRevisionId,
        providerEventReceiptId: scope.defaultReceiptId,
        configuredTriggerName: "legacy-prompt-guard",
        prompt: "go",
        inputs: {
          env: "staging",
          retries: 2,
          dryRun: false,
        },
        triggerContext: { provider: "github", deliveryId: "d-1" },
        outputContext: { provider: "github" },
        deadlineAt: new Date("2026-11-29T15:00:00.000Z"),
        stepIds: ["deploy"],
        createdAt: new Date("2026-11-29T14:00:00.000Z"),
      });

      const store = db.workflowStore(scope);
      const snapshot = await store.loadRun(created.run.id);
      assert.ok(snapshot);
      assert.equal(snapshot.event?.prompt, "go");
      assert.deepEqual(snapshot.event?.payload, { provider: "github", deliveryId: "d-1" });
      assert.deepEqual(snapshot.inputs, { env: "staging", retries: 2, dryRun: false });
    } finally {
      await bundle.runtime.close();
    }
  });
});
