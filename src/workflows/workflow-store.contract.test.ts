import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { createWorkflowEngine, type ConflictPolicy, type StepLimitsIR } from "@getpaseo/workflows";
import { compileWorkflowObject } from "@getpaseo/workflows/yaml";
import { afterEach, describe, it } from "vitest";
import { createMemoryDatabase } from "../db/memory.js";
import { createDatabase } from "../db/pg.js";
import {
  type DatabaseRuntime,
  type DatabaseRuntimeBundle,
  embeddedDatabaseRuntime,
  postgresDatabaseRuntime,
} from "../db/runtime/index.js";
import type { Database } from "../db/types.js";

const DEFAULT_CONFLICT: ConflictPolicy = { active: "keep", success: "replace" };
const QUEUE_CONFLICT: ConflictPolicy = { active: "queue", success: "replace" };
const REPLACE_CONFLICT: ConflictPolicy = { active: "replace", success: "replace" };
const REUSE_SUCCESS_CONFLICT: ConflictPolicy = { active: "keep", success: "keep" };

interface ContractFixture {
  readonly database: Database;
  readonly runtime?: DatabaseRuntime;
  readonly organizationId: string;
  readonly projectId: string;
  readonly configurationRevisionId: string;
  readonly persistReceipt: (deliveryId: string, now: Date) => Promise<string>;
  /** Saves and activates another configuration revision of the project, returning its id. */
  readonly saveRevision: () => Promise<string>;
  readonly close: () => Promise<void>;
}

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function saveRevision(database: Database, projectId: string): Promise<string> {
  const revision = await database.insertProjectConfigurationRevision({
    projectId,
    sourceKind: "manual",
    sourceEvidence: { kind: "manual" },
    rawYaml: "version: 2\n",
    normalizedConfiguration: { environments: [], triggers: [] },
    contentHash: randomUUID(),
  });
  await database.activateProjectConfigurationRevision(projectId, revision.id, []);
  return revision.id;
}

async function createMemoryFixture(): Promise<ContractFixture> {
  const organizationId = `org_${randomUUID()}`;
  const database = createMemoryDatabase({ organizationIds: [organizationId] });
  const project = await database.createProject({
    organizationId,
    name: "Mem Project",
    slug: "mem-project",
    createdByUserId: null,
  });
  const configurationRevisionId = await saveRevision(database, project.id);

  return {
    database,
    organizationId,
    projectId: project.id,
    configurationRevisionId,
    saveRevision: () => saveRevision(database, project.id),
    persistReceipt: async (deliveryId, now) => {
      const accepted = await database.persistManualEvent({
        organizationId,
        projectId: project.id,
        deliveryId,
        source: "manual.run",
        payload: { trigger: "wf-contract" },
        receivedAt: now,
      });
      assert.equal(accepted.status, "accepted");
      return accepted.event.providerEventReceiptId;
    },
    close: () => database.close(),
  };
}

async function createPGliteFixture(): Promise<ContractFixture> {
  const dir = await mkdtemp(join(tmpdir(), "paseo-hub-wf-contract-"));
  tempDirs.push(dir);
  return createSqlFixture(await embeddedDatabaseRuntime(dir));
}

async function createSqlFixture({
  runtime,
  locks,
}: DatabaseRuntimeBundle): Promise<ContractFixture> {
  await runtime.migrate();
  const database = createDatabase(runtime, locks);

  const organizationId = `org_${randomUUID()}`;
  await runtime.query(`insert into organization (id, name, slug) values ($1, 'Acme', $2)`, [
    organizationId,
    `acme-${randomUUID().slice(0, 8)}`,
  ]);
  const project = await database.createProject({
    organizationId,
    name: "PG Project",
    slug: "pg-project",
    createdByUserId: null,
  });
  const configurationRevisionId = await saveRevision(database, project.id);

  return {
    database,
    runtime,
    organizationId,
    projectId: project.id,
    configurationRevisionId,
    saveRevision: () => saveRevision(database, project.id),
    persistReceipt: async (deliveryId, now) => {
      const accepted = await database.persistManualEvent({
        organizationId,
        projectId: project.id,
        deliveryId,
        source: "manual.run",
        payload: { trigger: "wf-contract" },
        receivedAt: now,
      });
      assert.equal(accepted.status, "accepted");
      return accepted.event.providerEventReceiptId;
    },
    close: () => database.close(),
  };
}

async function startAttempt(fx: ContractFixture, deliveryId: string, now: Date) {
  const receipt = await fx.persistReceipt(deliveryId, now);
  const store = fx.database.workflowStore({
    organizationId: fx.organizationId,
    projectId: fx.projectId,
    configurationRevisionId: fx.configurationRevisionId,
    defaultReceiptId: receipt,
  });
  const accepted = await store.acceptRun({
    workflowId: "wf-wait",
    initialState: "step_a",
    onConflict: DEFAULT_CONFLICT,
    inputs: {},
    now,
  });
  assert.equal(accepted.action, "started");
  const attempt = await store.beginStepAttempt({
    runId: accepted.run.id,
    stepId: "step_a",
    now,
  });
  return { store, runId: accepted.run.id, attempt };
}

const HOUR_MS = 60 * 60_000;

/**
 * Accepts a run under the fixture's revision, saves a second revision, queues another run on the
 * same key under it, finishes the first atomically, and checks the promoted run's deadline.
 */
async function acceptThenPromoteQueuedRun(
  fx: ContractFixture,
  maxRuntimeMs: { first: number; queued: number },
) {
  const acceptedAt = new Date("2026-10-01T12:00:00.000Z");
  const promotedAt = new Date(acceptedAt.getTime() + 5 * 60_000);
  const acceptWith = async (
    deliveryId: string,
    configurationRevisionId: string,
    limit: number,
    now: Date,
  ) => {
    const store = fx.database.workflowStore({
      organizationId: fx.organizationId,
      projectId: fx.projectId,
      configurationRevisionId,
      defaultReceiptId: await fx.persistReceipt(deliveryId, now),
      runtime: { maxRuntimeMs: limit },
    });
    const accepted = await store.acceptRun({
      workflowId: "wf-limited",
      initialState: "step_a",
      key: "issue-1",
      onConflict: QUEUE_CONFLICT,
      inputs: {},
      now,
    });
    return { store, accepted };
  };
  const deadlineOf = async (runId: string) => {
    const run = await fx.database.findTriggerRunById(runId);
    assert.ok(run?.outcome === "accepted");
    return run.deadlineAt.getTime();
  };

  const first = await acceptWith(
    "limit-1",
    fx.configurationRevisionId,
    maxRuntimeMs.first,
    acceptedAt,
  );
  assert.equal(first.accepted.action, "started");
  const secondRevisionId = await fx.saveRevision();
  const queued = await acceptWith(
    "limit-2",
    secondRevisionId,
    maxRuntimeMs.queued,
    new Date(acceptedAt.getTime() + 1),
  );
  assert.equal(queued.accepted.action, "queued");
  const moved = await first.store.transitionState({
    runId: first.accepted.run.id,
    expectedStatus: ["running"],
    next: { kind: "end", end: { status: "succeeded", finishOutcome: "success" } },
    now: promotedAt,
  });
  assert.equal(moved?.ended?.promotedRun?.id, queued.accepted.run.id);
  return {
    acceptedAt: acceptedAt.getTime(),
    promotedAt: promotedAt.getTime(),
    acceptedDeadlineAt: await deadlineOf(first.accepted.run.id),
    promotedDeadlineAt: await deadlineOf(queued.accepted.run.id),
  };
}

/** A gate whose timeout ends the run `succeeded`; a `failed` run means the timeout was misread. */
const TIMED_GATE = compileWorkflowObject({
  name: "wf-timed",
  on: [{ event: "manual.run", next: "step_a" }],
  states: {
    step_a: {
      kind: "gate",
      title: "Approve?",
      choices: [{ id: "yes", label: "Yes" }],
      timeout: "1h",
      on: { yes: { finish: "failed" } },
      on_timeout: { finish: "success", outcome: "timed_out_ok" },
    },
  },
});

/** A branch workflow that finishes `skipped` with a custom outcome. */
const SKIPPED_BRANCH = compileWorkflowObject({
  name: "wf-skipped",
  on: [{ event: "manual.run", next: "check" }],
  states: {
    check: {
      kind: "branch",
      cases: [{ if: "true", finish: "skipped", outcome: "draft_pr", reason: "PR is draft" }],
      else: { finish: "success", outcome: "done" },
    },
  },
});

/** A run of one limited workflow, under the given revision, with no step started yet. */
async function acceptLimitedRun(
  fx: ContractFixture,
  deliveryId: string,
  now: Date,
  options: { configurationRevisionId?: string; key?: string } = {},
) {
  const store = fx.database.workflowStore({
    organizationId: fx.organizationId,
    projectId: fx.projectId,
    configurationRevisionId: options.configurationRevisionId ?? fx.configurationRevisionId,
    defaultReceiptId: await fx.persistReceipt(deliveryId, now),
  });
  const accepted = await store.acceptRun({
    workflowId: "wf-limits",
    initialState: "step_a",
    ...(options.key === undefined ? {} : { key: options.key }),
    onConflict: REPLACE_CONFLICT,
    inputs: {},
    now,
  });
  assert.ok(accepted.action === "started" || accepted.action === "replaced");
  const runId = accepted.run.id;
  return {
    store,
    runId,
    begin: (limits: StepLimitsIR, at: Date) =>
      store.beginStepAttempt({ runId, stepId: "step_a", limits, now: at }),
  };
}

/** The run a freed place nudged, if any. Claiming it takes it off the queue for a minute. */
async function claimNudged(fx: ContractFixture, at: Date): Promise<string | undefined> {
  return (await fx.database.claimV2WorkflowWakeup(at, 60_000))?.triggerRunId;
}

function registerWorkflowStoreContractSuite(
  name: string,
  createFixture: () => Promise<ContractFixture>,
) {
  describe(`WorkflowStore contract (${name})`, () => {
    it("atomically opens, resolves, and expires gates via openGate and settleStepAttempt", async () => {
      const fx = await createFixture();
      try {
        const t0 = new Date("2026-10-01T12:00:00.000Z");
        const t1 = new Date(t0.getTime() + 5_000);
        const expiresAt = new Date(t0.getTime() + HOUR_MS);

        const first = await startAttempt(fx, "gate-open-1", t0);
        const gate1 = await first.store.openGate({
          runId: first.runId,
          workflowId: "wf-wait",
          stepId: "step_a",
          attemptId: first.attempt.id,
          title: "Approve",
          choices: [{ id: "yes", label: "Yes" }],
          openedAt: t0,
          expiresAt,
        });
        assert.ok(gate1 !== undefined);
        assert.equal(gate1.status, "open");
        assert.equal((await first.store.loadRun(first.runId))?.status, "waiting");
        assert.deepEqual(
          (await first.store.listSuspendedWaits("gate")).map((w) => w.wait),
          [{ kind: "gate", gateId: gate1.id, wakeAt: expiresAt }],
        );

        // Opening a gate on an already-waiting attempt returns undefined.
        const dupGate = await first.store.openGate({
          runId: first.runId,
          workflowId: "wf-wait",
          stepId: "step_a",
          attemptId: first.attempt.id,
          title: "Dup",
          choices: [{ id: "yes", label: "Yes" }],
          openedAt: t0,
        });
        assert.equal(dupGate, undefined);

        // Resolving gate1 via settleStepAttempt atomically updates gate, lastGate, and transitions run.
        const settled = await first.store.settleStepAttempt({
          runId: first.runId,
          attemptId: first.attempt.id,
          gate: {
            gateId: gate1.id,
            status: "resolved",
            resolution: { choice: "yes", note: "LGTM", actor: "mo", resolvedAt: t1 },
          },
          attempt: { status: "completed", outcome: "yes" },
          next: { kind: "end", end: { status: "succeeded", finishOutcome: "approved" } },
          now: t1,
        });
        assert.equal(settled?.gate?.status, "resolved");
        assert.equal(settled?.run.status, "succeeded");
        assert.equal(settled?.run.finishOutcome, "approved");
        assert.deepEqual(settled?.run.lastGate, { choice: "yes", note: "LGTM", actor: "mo" });
        assert.equal((await first.store.getGate(gate1.id))?.status, "resolved");

        // Second gate expires via engine.tick().
        const timedReceipt = await fx.persistReceipt("gate-expire-2", t0);
        const timedStore = fx.database.workflowStore({
          organizationId: fx.organizationId,
          projectId: fx.projectId,
          configurationRevisionId: fx.configurationRevisionId,
          defaultReceiptId: timedReceipt,
        });
        let now = t0;
        const engine = createWorkflowEngine({
          store: timedStore,
          runner: {
            start: () => Promise.reject(new Error("no agent step")),
            cancel: async () => {},
          },
          gates: { onGateOpened: async () => {} },
          integrations: [],
          clock: { now: () => now },
          workflows: [TIMED_GATE],
        });
        const startedTimed = await engine.start({ workflowId: TIMED_GATE.id });
        assert.equal(startedTimed.status, "waiting");
        now = expiresAt;
        const ticked = await engine.tick();
        assert.ok(
          ticked.wokenRuns.some(
            (r) =>
              r.id === startedTimed.id &&
              r.status === "succeeded" &&
              r.finishOutcome === "timed_out_ok",
          ),
        );
      } finally {
        await fx.close();
      }
    });

    it("records skipped runs with finishOutcome and notifyTerminal = false", async () => {
      const fx = await createFixture();
      try {
        const now = new Date("2026-10-01T12:00:00.000Z");
        const receipt = await fx.persistReceipt("contract-skip", now);
        const store = fx.database.workflowStore({
          organizationId: fx.organizationId,
          projectId: fx.projectId,
          configurationRevisionId: fx.configurationRevisionId,
          defaultReceiptId: receipt,
        });
        const engine = createWorkflowEngine({
          store,
          runner: {
            start: () => Promise.reject(new Error("no agent step")),
            cancel: async () => {},
          },
          gates: { onGateOpened: async () => {} },
          integrations: [],
          clock: { now: () => now },
          workflows: [SKIPPED_BRANCH],
        });

        const run = await engine.start({ workflowId: SKIPPED_BRANCH.id });
        assert.equal(run.status, "skipped");
        assert.equal(run.finishOutcome, "draft_pr");
        assert.equal(run.terminalReason, "PR is draft");

        const persisted = await fx.database.findTriggerRunById(run.id);
        assert.ok(persisted?.outcome === "accepted");
        assert.equal(persisted.status, "skipped");
        assert.equal(persisted.finishOutcome, "draft_pr");
        // Skipped runs never enqueue failure/terminal notifications.
        assert.equal(persisted.terminalNotificationPendingAt, null);
      } finally {
        await fx.close();
      }
    });

    it("enforces idempotent receipt acceptance, conflict policies (keep/queue/replace + success: keep), and queue promotion safety", async () => {
      const fx = await createFixture();
      try {
        const t0 = new Date("2026-10-01T12:00:00.000Z");
        const receipt1 = await fx.persistReceipt("contract-r1", t0);
        const store1 = fx.database.workflowStore({
          organizationId: fx.organizationId,
          projectId: fx.projectId,
          configurationRevisionId: fx.configurationRevisionId,
          defaultReceiptId: receipt1,
        });

        // 1. Accept Run 1 and verify indexed lookup by receipt ID.
        const first = await store1.acceptRun({
          workflowId: "wf-contract",
          initialState: "step_a",
          key: "issue-1",
          onConflict: REPLACE_CONFLICT,
          inputs: {},
          now: t0,
        });
        assert.equal(first.action, "started");
        const byReceipt = await fx.database.findTriggerRunsByProviderEventReceiptId(receipt1);
        assert.deepEqual(
          byReceipt.map((r) => r.id),
          [first.run.id],
        );

        // 2. Replaying the exact same receipt is idempotent and does NOT cancel Run 1.
        const replay = await store1.acceptRun({
          workflowId: "wf-contract",
          initialState: "step_a",
          key: "issue-1",
          onConflict: REPLACE_CONFLICT,
          inputs: {},
          now: new Date(t0.getTime() + 1_000),
        });
        assert.equal(replay.action, "kept");
        assert.equal(replay.run.id, first.run.id);
        assert.equal((await store1.loadRun(first.run.id))?.status, "running");

        // 3. Queue two runs behind Run 1; cancelling a queued run while Run 1 is active MUST NOT
        //    promote the other queued run or violate the active-key unique index.
        const receipt2 = await fx.persistReceipt("contract-r2", new Date(t0.getTime() + 2_000));
        const store2 = fx.database.workflowStore({
          organizationId: fx.organizationId,
          projectId: fx.projectId,
          configurationRevisionId: fx.configurationRevisionId,
          defaultReceiptId: receipt2,
        });
        const queued2 = await store2.acceptRun({
          workflowId: "wf-contract",
          initialState: "step_a",
          key: "issue-1",
          onConflict: QUEUE_CONFLICT,
          inputs: {},
          now: new Date(t0.getTime() + 2_000),
        });
        assert.equal(queued2.action, "queued");

        const receipt2b = await fx.persistReceipt("contract-r2b", new Date(t0.getTime() + 3_000));
        const store2b = fx.database.workflowStore({
          organizationId: fx.organizationId,
          projectId: fx.projectId,
          configurationRevisionId: fx.configurationRevisionId,
          defaultReceiptId: receipt2b,
        });
        const queued2b = await store2b.acceptRun({
          workflowId: "wf-contract",
          initialState: "step_a",
          key: "issue-1",
          onConflict: QUEUE_CONFLICT,
          inputs: {},
          now: new Date(t0.getTime() + 3_000),
        });
        assert.equal(queued2b.action, "queued");

        const cancelledQueued = await store2.cancelRun({
          runId: queued2.run.id,
          reason: "operator_cancelled_queued",
          now: new Date(t0.getTime() + 4_000),
        });
        assert.equal(cancelledQueued?.run.status, "cancelled");
        assert.equal(cancelledQueued?.promotedRun, undefined);
        assert.equal((await store1.loadRun(first.run.id))?.status, "running");
        assert.equal((await store2b.loadRun(queued2b.run.id))?.status, "queued");

        // 4. Ending Run 1 atomically promotes queued2b with a fresh 24h deadline and nudges it.
        const t1 = new Date(t0.getTime() + 60_000);
        const ended1 = await store1.transitionState({
          runId: first.run.id,
          expectedStatus: ["running"],
          next: { kind: "end", end: { status: "succeeded", finishOutcome: "done" } },
          now: t1,
        });
        assert.equal(ended1?.ended?.promotedRun?.id, queued2b.run.id);
        assert.equal(ended1?.ended?.promotedRun?.status, "running");
        assert.equal(await claimNudged(fx, t1), queued2b.run.id);
        const dequeuedRecord = await fx.database.findTriggerRunById(queued2b.run.id);
        assert.ok(dequeuedRecord?.outcome === "accepted");
        assert.equal(dequeuedRecord.deadlineAt.getTime(), t1.getTime() + 24 * 60 * 60_000);

        // 5. replace cancels active Run 2b + its running attempt & open gate, returns cancelledExecutions,
        //    and CAS guards reject stale settleStepAttempt/transitionState writes.
        const attempt = await store2b.beginStepAttempt({
          runId: queued2b.run.id,
          stepId: "step_a",
          now: t1,
        });
        const receipt3 = await fx.persistReceipt("contract-r3", new Date(t1.getTime() + 1_000));
        const store3 = fx.database.workflowStore({
          organizationId: fx.organizationId,
          projectId: fx.projectId,
          configurationRevisionId: fx.configurationRevisionId,
          defaultReceiptId: receipt3,
        });
        const replaced = await store3.acceptRun({
          workflowId: "wf-contract",
          initialState: "step_a",
          key: "issue-1",
          onConflict: REPLACE_CONFLICT,
          inputs: {},
          now: new Date(t1.getTime() + 1_000),
        });
        assert.equal(replaced.action, "replaced");
        assert.equal(replaced.cancelledRun.id, queued2b.run.id);
        assert.equal(replaced.cancelledRun.status, "cancelled");
        assert.deepEqual(replaced.cancelledExecutions, [attempt.executionId]);

        assert.equal(
          await store2b.settleStepAttempt({
            runId: queued2b.run.id,
            attemptId: attempt.id,
            attempt: { status: "completed", outcome: "ok" },
            next: { kind: "continue", stateId: "step_b" },
            now: new Date(t1.getTime() + 2_000),
          }),
          undefined,
        );
        assert.equal(
          await store2b.transitionState({
            runId: queued2b.run.id,
            expectedStatus: ["running", "waiting"],
            next: { kind: "continue", stateId: "step_b" },
            now: new Date(t1.getTime() + 2_000),
          }),
          undefined,
        );

        // 6. success: keep reuses latest succeeded, ignores skipped/failed/cancelled.
        const t2 = new Date(t1.getTime() + 5_000);
        await store3.transitionState({
          runId: replaced.run.id,
          expectedStatus: ["running"],
          next: { kind: "end", end: { status: "succeeded", finishOutcome: "approved" } },
          now: t2,
        });
        const receipt4 = await fx.persistReceipt("contract-r4", new Date(t2.getTime() + 1_000));
        const store4 = fx.database.workflowStore({
          organizationId: fx.organizationId,
          projectId: fx.projectId,
          configurationRevisionId: fx.configurationRevisionId,
          defaultReceiptId: receipt4,
        });
        const reused = await store4.acceptRun({
          workflowId: "wf-contract",
          initialState: "step_a",
          key: "issue-1",
          onConflict: REUSE_SUCCESS_CONFLICT,
          inputs: {},
          now: new Date(t2.getTime() + 1_000),
        });
        assert.equal(reused.action, "kept");
        assert.equal(reused.run.id, replaced.run.id);

        // Start a new run with success: replace and finish it as `skipped` -> subsequent `success: keep` starts fresh.
        const receipt5 = await fx.persistReceipt("contract-r5", new Date(t2.getTime() + 2_000));
        const store5 = fx.database.workflowStore({
          organizationId: fx.organizationId,
          projectId: fx.projectId,
          configurationRevisionId: fx.configurationRevisionId,
          defaultReceiptId: receipt5,
        });
        const freshAfterReuse = await store5.acceptRun({
          workflowId: "wf-contract",
          initialState: "step_a",
          key: "issue-1",
          onConflict: DEFAULT_CONFLICT,
          inputs: {},
          now: new Date(t2.getTime() + 2_000),
        });
        assert.equal(freshAfterReuse.action, "started");
        await store5.transitionState({
          runId: freshAfterReuse.run.id,
          expectedStatus: ["running"],
          next: { kind: "end", end: { status: "skipped", finishOutcome: "draft_pr" } },
          now: new Date(t2.getTime() + 3_000),
        });

        const receipt6 = await fx.persistReceipt("contract-r6", new Date(t2.getTime() + 4_000));
        const store6 = fx.database.workflowStore({
          organizationId: fx.organizationId,
          projectId: fx.projectId,
          configurationRevisionId: fx.configurationRevisionId,
          defaultReceiptId: receipt6,
        });
        const notReusedAfterSkipped = await store6.acceptRun({
          workflowId: "wf-contract",
          initialState: "step_a",
          key: "issue-1",
          onConflict: REUSE_SUCCESS_CONFLICT,
          inputs: {},
          now: new Date(t2.getTime() + 4_000),
        });
        assert.equal(notReusedAfterSkipped.action, "started");
      } finally {
        await fx.close();
      }
    });

    it("bounds a run by the max runtime of the revision it was accepted under, even when promoted later", async () => {
      const fx = await createFixture();
      try {
        const run = await acceptThenPromoteQueuedRun(fx, { first: 10 * 60_000, queued: HOUR_MS });
        assert.equal(run.acceptedDeadlineAt, run.acceptedAt + 10 * 60_000);
        assert.equal(run.promotedDeadlineAt, run.promotedAt + HOUR_MS);
      } finally {
        await fx.close();
      }
    });

    it("handles callWorkflow, replace waiter migration, expectedTargetRunId guards, and pendingEnd on pause/resume", async () => {
      const fx = await createFixture();
      try {
        const t0 = new Date("2026-10-01T12:00:00.000Z");
        const t1 = new Date(t0.getTime() + 1_000);
        const t2 = new Date(t0.getTime() + 2_000);
        const t3 = new Date(t0.getTime() + 3_000);

        const {
          store,
          runId: callerRunId,
          attempt: callerAttempt,
        } = await startAttempt(fx, "caller-1", t0);

        // 1. callWorkflow atomically starts target and suspends caller on kind: 'workflow'.
        const called = await store.callWorkflow({
          runId: callerRunId,
          attemptId: callerAttempt.id,
          target: {
            workflowId: "wf-callee",
            initialState: "review",
            key: "pr-42-sha1",
            inputs: { pr: 42 },
            onConflict: DEFAULT_CONFLICT,
            now: t0,
          },
        });
        assert.equal(called?.action, "started");
        const oldTargetId = called.run.id;
        assert.equal(await claimNudged(fx, t0), oldTargetId);

        // 2. Replacing target migrates caller's workflow wait target_run_id from oldTargetId -> newTargetId.
        const receiptReplace = await fx.persistReceipt("replace-target", t1);
        const replaceStore = fx.database.workflowStore({
          organizationId: fx.organizationId,
          projectId: fx.projectId,
          configurationRevisionId: fx.configurationRevisionId,
          defaultReceiptId: receiptReplace,
        });
        const replaced = await replaceStore.acceptRun({
          workflowId: "wf-callee",
          initialState: "review",
          key: "pr-42-sha1",
          inputs: { pr: 42 },
          onConflict: REPLACE_CONFLICT,
          now: t1,
        });
        assert.equal(replaced.action, "replaced");
        const newTargetId = replaced.run.id;

        const callerAfterReplace = await store.loadRun(callerRunId);
        const callerWait = callerAfterReplace?.attempts[0]?.wait;
        assert.equal(callerWait?.kind, "workflow");
        assert.equal(callerWait.targetRunId, newTargetId);

        // Stale expectedTargetRunId (oldTargetId) is rejected.
        const staleSettle = await store.settleStepAttempt({
          runId: callerRunId,
          attemptId: callerAttempt.id,
          expectedTargetRunId: oldTargetId,
          allowPaused: false,
          attempt: { status: "completed", outcome: "approved" },
          next: { kind: "end", end: { status: "succeeded", finishOutcome: "done" } },
          now: t2,
        });
        assert.equal(staleSettle, undefined);

        // 3. Finishing newTargetId returns waitingCallers and nudges callerRunId.
        const finishedTarget = await replaceStore.transitionState({
          runId: newTargetId,
          expectedStatus: ["running"],
          next: { kind: "end", end: { status: "succeeded", finishOutcome: "approved" } },
          now: t2,
        });
        assert.deepEqual(
          finishedTarget?.ended?.waitingCallers.map((w) => w.runId),
          [callerRunId],
        );

        // 4. Pause/resume pendingEnd semantics + clearing pendingEnd on transitionState(continue).
        const pausedCaller = await store.pauseRun(callerRunId, t2);
        assert.equal(pausedCaller?.run.status, "paused");
        // Settle with allowPaused: true and next: end holds paused + persists pendingEnd.
        const heldEnd = await store.settleStepAttempt({
          runId: callerRunId,
          attemptId: callerAttempt.id,
          expectedTargetRunId: newTargetId,
          allowPaused: true,
          attempt: { status: "completed", outcome: "approved" },
          next: { kind: "end", end: { status: "succeeded", finishOutcome: "caller_done" } },
          now: t2,
        });
        assert.equal(heldEnd?.run.status, "paused");
        assert.equal(heldEnd?.ended, undefined);

        // resumeRun commits pendingEnd atomically.
        const resumedEnded = await store.resumeRun(callerRunId, t3);
        assert.equal(resumedEnded?.action, "ended");
        assert.equal(resumedEnded.finished.run.status, "succeeded");
        assert.equal(resumedEnded.finished.run.finishOutcome, "caller_done");

        // Verify transitionState(continue) clears pendingEnd on a paused run.
        const second = await startAttempt(fx, "pending-end-clear", t0);
        await second.store.pauseRun(second.runId, t1);
        await second.store.settleStepAttempt({
          runId: second.runId,
          attemptId: second.attempt.id,
          allowPaused: true,
          attempt: { status: "completed", outcome: "ok" },
          next: { kind: "end", end: { status: "succeeded", finishOutcome: "done" } },
          now: t1,
        });
        // Even if pause cancelled the running attempt, test with a waiting attempt:
        const third = await startAttempt(fx, "pending-end-clear-waiting", t0);
        await third.store.suspendStepAttempt(
          third.attempt.id,
          { kind: "sleep", wakeAt: new Date(t0.getTime() + HOUR_MS) },
          t0,
        );
        await third.store.pauseRun(third.runId, t1);
        const settledPaused = await third.store.settleStepAttempt({
          runId: third.runId,
          attemptId: third.attempt.id,
          allowPaused: true,
          attempt: { status: "completed", outcome: "ok" },
          next: { kind: "end", end: { status: "succeeded", finishOutcome: "done" } },
          now: t1,
        });
        assert.equal(settledPaused?.run.status, "paused");
        const movedContinue = await third.store.transitionState({
          runId: third.runId,
          expectedStatus: ["paused"],
          next: { kind: "continue", stateId: "step_b" },
          now: t2,
        });
        assert.equal(movedContinue?.run.status, "paused");
        assert.equal(movedContinue?.run.currentState, "step_b");
        const resumedContinued = await third.store.resumeRun(third.runId, t3);
        assert.equal(resumedContinued?.action, "resumed");
        assert.equal(resumedContinued.run.status, "running");
        assert.equal(resumedContinued.run.currentState, "step_b");
      } finally {
        await fx.close();
      }
    });

    it("implements setAttemptExecutionId fast no-write path and active/cancelled locking parity", async () => {
      const fx = await createFixture();
      try {
        const t0 = new Date("2026-10-01T12:00:00.000Z");
        const { store, runId, attempt } = await startAttempt(fx, "exec-id-1", t0);

        // Same ID while running -> active: true.
        assert.deepEqual(await store.setAttemptExecutionId(attempt.id, attempt.executionId), {
          active: true,
        });
        // Changed ID while running -> updates executionId and returns active: true.
        assert.deepEqual(await store.setAttemptExecutionId(attempt.id, "exec-custom-1"), {
          active: true,
        });
        assert.equal((await store.loadRun(runId))?.attempts[0]?.executionId, "exec-custom-1");

        // Pause cancels the running attempt -> setAttemptExecutionId persists new ID and returns active: false with reason.
        await store.pauseRun(runId, t0);
        assert.deepEqual(await store.setAttemptExecutionId(attempt.id, "exec-real-after-pause"), {
          active: false,
          reason: "paused",
        });
        assert.equal(
          (await store.loadRun(runId))?.attempts[0]?.executionId,
          "exec-real-after-pause",
        );
      } finally {
        await fx.close();
      }
    });

    it("suspends and resumes an attempt and leaves paused/cancelled runs untouched", async () => {
      const fx = await createFixture();
      try {
        const t0 = new Date("2026-10-01T12:00:00.000Z");
        const t1 = new Date(t0.getTime() + 1_000);
        const wakeAt = new Date(t0.getTime() + 30_000);
        const { store, attempt } = await startAttempt(fx, "wait-r1", t0);
        const wait = { kind: "pending", reason: "target_unavailable", wakeAt } as const;

        const suspended = await store.suspendStepAttempt(attempt.id, wait, t1);
        assert.equal(suspended?.status, "waiting");
        assert.deepEqual(suspended.wait, wait);
        assert.equal(await store.suspendStepAttempt(attempt.id, wait, t1), undefined);

        const resumed = await store.resumeStepAttempt(attempt.id);
        assert.equal(resumed?.status, "running");
        assert.equal(resumed.wait, undefined);
        assert.equal(await store.resumeStepAttempt(attempt.id), undefined);

        // Paused run cannot be resumed via resumeStepAttempt.
        const parked = await startAttempt(fx, "wait-parked-paused", t0);
        await parked.store.suspendStepAttempt(parked.attempt.id, wait, t0);
        await parked.store.pauseRun(parked.runId, t0);
        assert.equal(await parked.store.resumeStepAttempt(parked.attempt.id), undefined);
        assert.equal((await parked.store.loadRun(parked.runId))?.attempts[0]?.status, "waiting");

        // Cancelled run cancels live attempts and cannot be suspended/resumed.
        const cancelled = await startAttempt(fx, "wait-cancelled", t0);
        await cancelled.store.cancelRun({ runId: cancelled.runId, reason: "stop", now: t0 });
        assert.equal(
          await cancelled.store.suspendStepAttempt(cancelled.attempt.id, wait, t0),
          undefined,
        );
        assert.equal((await cancelled.store.loadRun(cancelled.runId))?.status, "cancelled");
      } finally {
        await fx.close();
      }
    });

    it("enforces concurrency, pace, ephemeral paused refusal, and excludes ended runs from concurrency slots", async () => {
      const fx = await createFixture();
      try {
        const limits = { concurrency: 1 };
        const t0 = new Date("2026-10-01T12:00:00.000Z");
        const t1 = new Date(t0.getTime() + 1_000);
        const t2 = new Date(t0.getTime() + 2_000);
        const first = await acceptLimitedRun(fx, "limit-first", t0);
        const running = await first.begin(limits, t0);
        assert.equal(running.status, "running");

        const revision = await fx.saveRevision();
        const second = await acceptLimitedRun(fx, "limit-second", t1, {
          configurationRevisionId: revision,
        });
        const held = await second.begin(limits, t1);
        assert.equal(held.status, "waiting");
        assert.equal(held.wait?.kind, "pending");
        assert.equal(held.wait.reason, "step_concurrency_limit");

        await first.store.settleStepAttempt({
          runId: first.runId,
          attemptId: running.id,
          attempt: { status: "completed", outcome: "ok" },
          next: { kind: "end", end: { status: "succeeded", finishOutcome: "done" } },
          now: t2,
        });
        assert.equal(await claimNudged(fx, t2), second.runId);
        const admitted = await second.store.resumeStepAttempt(held.id, { limits, now: t2 });
        assert.equal(admitted?.status, "running");

        // Ephemeral refusal on paused/ended runs: no row inserted, no loop count incremented.
        const paused = await acceptLimitedRun(fx, "place-paused", t2);
        await paused.store.pauseRun(paused.runId, t2);
        const refused = await paused.begin(limits, t2);
        assert.equal(refused.status, "cancelled");
        assert.equal(refused.attempt, 0);
        const reloadedPaused = await paused.store.loadRun(paused.runId);
        assert.equal(reloadedPaused?.status, "paused");
        assert.deepEqual(reloadedPaused.loopCounts, {});
        assert.equal(reloadedPaused.attempts.length, 0);

        // Retry settlement keeps the same logical visit number and parks without consuming concurrency.
        const retryRun = await acceptLimitedRun(fx, "retry-park-first", t2);
        await second.store.settleStepAttempt({
          runId: second.runId,
          attemptId: admitted.id,
          attempt: { status: "completed", outcome: "ok" },
          next: { kind: "end", end: { status: "succeeded", finishOutcome: "done" } },
          now: t2,
        });
        const r1 = await retryRun.begin(limits, t2);
        assert.equal(r1.status, "running");
        assert.equal(r1.attempt, 1);
        const retrySettled = await retryRun.store.settleStepAttempt({
          runId: retryRun.runId,
          attemptId: r1.id,
          attempt: { status: "failed", error: "transient" },
          next: {
            kind: "retry",
            wait: {
              kind: "pending",
              reason: "step_retry_backoff",
              wakeAt: new Date(t2.getTime() + 30_000),
            },
          },
          now: t2,
        });
        assert.equal(retrySettled?.run.status, "waiting");
        assert.deepEqual(
          retrySettled?.run.attempts.map((a) => ({ attempt: a.attempt, status: a.status })),
          [
            { attempt: 1, status: "failed" },
            { attempt: 1, status: "waiting" },
          ],
        );

        // Ended runs never hold concurrency slots, even if an orphaned step row remained `running`.
        const endedWithStaleStep = await acceptLimitedRun(fx, "stale-ended", t2);
        const staleAttempt = await endedWithStaleStep.begin(limits, t2);
        assert.equal(staleAttempt.status, "running");
        if (fx.runtime !== undefined) {
          await fx.runtime.query(`update trigger_runs set status = 'failed' where id = $1`, [
            endedWithStaleStep.runId,
          ]);
        } else {
          const rec = await fx.database.findTriggerRunById(endedWithStaleStep.runId);
          assert.ok(rec?.outcome === "accepted");
          await endedWithStaleStep.store.cancelRun({
            runId: endedWithStaleStep.runId,
            reason: "forced",
            now: t2,
          });
        }
        const unblocked = await acceptLimitedRun(fx, "unblocked-after-ended", t2);
        const unblockedAttempt = await unblocked.begin(limits, t2);
        assert.equal(unblockedAttempt.status, "running");
      } finally {
        await fx.close();
      }
    });
  });
}

registerWorkflowStoreContractSuite("MemoryWorkflowStore", createMemoryFixture);
registerWorkflowStoreContractSuite("HubWorkflowStore / PGlite", createPGliteFixture);

describe("HubWorkflowStore Postgres NULL target_run_id and org deletion safety", () => {
  it("handles ON DELETE SET NULL cleanly on deleted target run and allows org deletion with active workflow wait", async () => {
    const fx = await createPGliteFixture();
    try {
      const t0 = new Date("2026-10-01T12:00:00.000Z");
      const t1 = new Date(t0.getTime() + 1_000);
      const {
        store,
        runId: callerRunId,
        attempt: callerAttempt,
      } = await startAttempt(fx, "caller-delete-target", t0);
      const called = await store.callWorkflow({
        runId: callerRunId,
        attemptId: callerAttempt.id,
        target: {
          workflowId: "wf-callee-del",
          initialState: "step_a",
          inputs: {},
          onConflict: DEFAULT_CONFLICT,
          now: t0,
        },
      });
      assert.equal(called?.action, "started");

      // Delete target run directly -> FK ON DELETE SET NULL sets workflow_waits.target_run_id = NULL.
      await fx.runtime!.query(`delete from trigger_runs where id = $1`, [called.run.id]);
      const callerAfterDelete = await store.loadRun(callerRunId);
      const wait = callerAfterDelete?.attempts[0]?.wait;
      assert.equal(wait?.kind, "workflow");
      assert.equal(wait.targetRunId, null);

      // recoverV2WorkflowWakeups wakes the waiting caller whose target_run_id is NULL.
      await fx.database.deleteWorkflowWakeup(callerRunId);
      await fx.database.recoverV2WorkflowWakeups(t1);
      assert.equal(await claimNudged(fx, t1), callerRunId);

      // settleStepAttempt with expectedTargetRunId: null succeeds via IS NOT DISTINCT FROM.
      const settled = await store.settleStepAttempt({
        runId: callerRunId,
        attemptId: callerAttempt.id,
        expectedTargetRunId: null,
        allowPaused: false,
        attempt: { status: "failed", error: "its run no longer exists" },
        next: { kind: "end", end: { status: "failed", terminalReason: "target_deleted" } },
        now: t1,
      });
      assert.equal(settled?.run.status, "failed");

      // Now create a fresh active workflow wait and delete the entire organization -> must succeed!
      const caller2 = await startAttempt(fx, "caller-org-del", t1);
      const called2 = await caller2.store.callWorkflow({
        runId: caller2.runId,
        attemptId: caller2.attempt.id,
        target: {
          workflowId: "wf-callee-org-del",
          initialState: "step_a",
          inputs: {},
          onConflict: DEFAULT_CONFLICT,
          now: t1,
        },
      });
      assert.equal(called2?.action, "started");
      await fx.runtime!.query(`delete from organization where id = $1`, [fx.organizationId]);
      const remaining = await fx.runtime!.query(`select count(*)::int as c from trigger_runs`);
      assert.equal(remaining.rows[0]?.["c"], 0);
    } finally {
      await fx.close();
    }
  });
});

// PGlite runs one transaction at a time, so only Postgres can show two admissions racing.
describe("WorkflowStore step limits across Postgres connections", () => {
  it("admits no more than the limit when runs reach a step at the same moment", async () => {
    const postgres = await new PostgreSqlContainer("postgres:17-alpine").start();
    try {
      const fx = await createSqlFixture(await postgresDatabaseRuntime(postgres.getConnectionUri()));
      try {
        /** How many of eight runs that reach the step together are admitted. */
        const race = async (name: string, limits: StepLimitsIR, at: Date) => {
          const runs = [];
          for (let index = 0; index < 8; index += 1) {
            runs.push(await acceptLimitedRun(fx, `${name}-${index}`, at));
          }
          const attempts = await Promise.all(runs.map((run) => run.begin(limits, at)));
          return attempts.filter((attempt) => attempt.status === "running").length;
        };
        const t0 = new Date("2026-10-01T12:00:00.000Z");
        // Later than the first race's window, so its start no longer counts.
        const t1 = new Date(t0.getTime() + 2 * HOUR_MS);

        assert.equal(await race("race-concurrency", { concurrency: 1 }, t0), 1);
        assert.equal(await race("race-pace", { pace: { max: 2, windowMs: HOUR_MS } }, t1), 2);
      } finally {
        await fx.close();
      }
    } finally {
      await postgres.stop();
    }
  }, 180_000);
});
