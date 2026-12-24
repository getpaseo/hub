import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkflowEngine } from "@getpaseo/workflows";
import { compileWorkflowObject } from "@getpaseo/workflows/yaml";
import { afterEach, describe, it } from "vitest";
import { createMemoryDatabase } from "../db/memory.js";
import { createDatabase } from "../db/pg.js";
import { embeddedDatabaseRuntime } from "../db/runtime/index.js";
import type { Database } from "../db/types.js";

interface ContractFixture {
  readonly database: Database;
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
  const { runtime, locks } = await embeddedDatabaseRuntime(dir);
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
    subjectData: {},
    onConflict: "ignore",
    inputs: {},
    now,
  });
  assert.equal(accepted.action, "started");
  const attempt = await store.beginStepAttempt({
    runId: accepted.run.id,
    stepId: "step_a",
    incrementLoop: false,
    now,
  });
  return { store, runId: accepted.run.id, attempt };
}

const HOUR_MS = 60 * 60_000;

/**
 * Accepts a run under the fixture's revision, saves a second revision, queues another run on the
 * same subject under it, finishes the first, and promotes the second through the first run's
 * store. `first` and `queued` are each revision's workflow `max_runtime`.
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
      subjectKey: "issue-1",
      subjectData: {},
      onConflict: "queue",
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
  await first.store.transitionRun({
    runId: first.accepted.run.id,
    status: "done",
    now: promotedAt,
  });
  const promoted = await first.store.dequeueNextRun("wf-limited", "issue-1", promotedAt);
  assert.equal(promoted?.id, queued.accepted.run.id);
  return {
    acceptedAt: acceptedAt.getTime(),
    promotedAt: promotedAt.getTime(),
    acceptedDeadlineAt: await deadlineOf(first.accepted.run.id),
    promotedDeadlineAt: await deadlineOf(queued.accepted.run.id),
  };
}

/** A gate whose timeout ends the run `done`; a `failed` run means the timeout was misread. */
const TIMED_GATE = compileWorkflowObject({
  name: "wf-timed",
  on: { "manual.run": {} },
  initial: "step_a",
  states: {
    step_a: {
      kind: "gate",
      title: "Approve?",
      choices: [{ id: "yes", label: "Yes" }],
      timeout: "1h",
      on: { yes: { terminal: "failed" } },
      on_timeout: { terminal: "done" },
    },
  },
});

/** A step whose condition never holds, so the engine records it as skipped. */
const SKIPPED_STEP = compileWorkflowObject({
  name: "wf-skipped",
  on: { "manual.run": {} },
  initial: "step_a",
  states: {
    step_a: {
      kind: "gate",
      title: "Approve?",
      choices: [{ id: "yes", label: "Yes" }],
      when: "false",
      on: { yes: { terminal: "failed" } },
      on_skipped: { terminal: "done" },
    },
  },
});

function registerWorkflowStoreContractSuite(
  name: string,
  createFixture: () => Promise<ContractFixture>,
) {
  describe(`WorkflowStore contract (${name})`, () => {
    it("reads a timed-out attempt back as timed_out, so resuming takes the timeout route", async () => {
      const fx = await createFixture();
      try {
        const now = new Date("2026-10-01T12:00:00.000Z");
        const receipt = await fx.persistReceipt("contract-timeout", now);
        const store = fx.database.workflowStore({
          organizationId: fx.organizationId,
          projectId: fx.projectId,
          configurationRevisionId: fx.configurationRevisionId,
          defaultReceiptId: receipt,
        });
        const accepted = await store.acceptRun({
          workflowId: TIMED_GATE.id,
          initialState: "step_a",
          subjectData: {},
          onConflict: "ignore",
          inputs: {},
          now,
        });
        assert.equal(accepted.action, "started");
        const runId = accepted.run.id;
        const attempt = await store.beginStepAttempt({
          runId,
          stepId: "step_a",
          incrementLoop: false,
          now,
        });
        // The process stopped after the timeout was recorded and before the run moved on.
        await store.completeStepAttempt({
          runId,
          attemptId: attempt.id,
          status: "timed_out",
          now,
        });
        await store.transitionRun({
          runId,
          status: "paused",
          pausedFromStatus: "waiting",
          now,
        });
        const [stored] = (await store.loadRun(runId))?.attempts ?? [];
        assert.equal(stored?.status, "timed_out");
        assert.equal(stored?.outcome, undefined);

        const engine = createWorkflowEngine({
          store,
          runner: {
            start: () => Promise.reject(new Error("no agent step")),
            cancel: async () => {},
          },
          gates: { onGateOpened: async () => {} },
          integrations: [],
          clock: { now: () => now },
          workflows: [TIMED_GATE],
        });
        const resumed = await engine.resume(runId);

        assert.equal(resumed.status, "done");
      } finally {
        await fx.close();
      }
    });

    it("stores a skipped attempt without an outcome", async () => {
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
          workflows: [SKIPPED_STEP],
        });

        const run = await engine.start({ workflowId: SKIPPED_STEP.id });

        assert.equal(run.status, "done");
        const [stored] = (await store.loadRun(run.id))?.attempts ?? [];
        assert.equal(stored?.status, "skipped");
        assert.equal(stored?.outcome, undefined);
      } finally {
        await fx.close();
      }
    });

    it("enforces idempotent receipt acceptance, indexed receipt lookup, and subject conflict policies", async () => {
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
          subjectKey: "issue-1",
          subjectData: {},
          onConflict: "cancel_previous",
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
          subjectKey: "issue-1",
          subjectData: {},
          onConflict: "cancel_previous",
          inputs: {},
          now: new Date(t0.getTime() + 1_000),
        });
        assert.equal(replay.action, "ignored");
        assert.equal(replay.existingRun.id, first.run.id);
        assert.equal((await store1.loadRun(first.run.id))?.status, "running");

        // 3. Queue policy queues Run 2 behind Run 1; dequeueNextRun promotes Run 2 with fresh deadline.
        const receipt2 = await fx.persistReceipt("contract-r2", new Date(t0.getTime() + 2_000));
        const store2 = fx.database.workflowStore({
          organizationId: fx.organizationId,
          projectId: fx.projectId,
          configurationRevisionId: fx.configurationRevisionId,
          defaultReceiptId: receipt2,
        });
        const queued = await store2.acceptRun({
          workflowId: "wf-contract",
          initialState: "step_a",
          subjectKey: "issue-1",
          subjectData: {},
          onConflict: "queue",
          inputs: {},
          now: new Date(t0.getTime() + 2_000),
        });
        assert.equal(queued.action, "queued");
        assert.equal(queued.run.status, "queued");

        // Finish Run 1 and dequeue Run 2.
        const t1 = new Date(t0.getTime() + 60_000);
        await store1.transitionRun({ runId: first.run.id, status: "done", now: t1 });
        const dequeued = await store2.dequeueNextRun("wf-contract", "issue-1", t1);
        assert.equal(dequeued?.id, queued.run.id);
        assert.equal(dequeued?.status, "running");
        const dequeuedRecord = await fx.database.findTriggerRunById(queued.run.id);
        assert.ok(dequeuedRecord?.outcome === "accepted");
        assert.equal(dequeuedRecord.deadlineAt.getTime(), t1.getTime() + 24 * 60 * 60_000);

        // 4. cancel_previous supersedes Run 2, preserves pre-cancel attempts on returned cancelledRun,
        //    and CAS guards prevent stale completions/transitions from overwriting cancelled status.
        const attempt = await store2.beginStepAttempt({
          runId: queued.run.id,
          stepId: "step_a",
          incrementLoop: true,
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
          subjectKey: "issue-1",
          subjectData: {},
          onConflict: "cancel_previous",
          inputs: {},
          now: new Date(t1.getTime() + 1_000),
        });
        assert.equal(replaced.action, "replaced");
        assert.equal(replaced.cancelledRun.id, queued.run.id);
        assert.equal(replaced.cancelledRun.attempts[0]?.status, "running");

        // Racing completeStepAttempt and transitionRun must be no-ops on the cancelled run.
        const staleComplete = await store2.completeStepAttempt({
          runId: queued.run.id,
          attemptId: attempt.id,
          status: "completed",
          outcome: "ok",
          now: new Date(t1.getTime() + 2_000),
        });
        assert.equal(staleComplete.status, "cancelled");
        const staleTransition = await store2.transitionRun({
          runId: queued.run.id,
          status: "running",
          currentState: "step_b",
          now: new Date(t1.getTime() + 2_000),
        });
        assert.equal(staleTransition.status, "cancelled");
        assert.equal(staleTransition.currentState, "step_a");

        // 5. findOverdueV2WorkflowRuns detects Run 3 past its 24h deadline, never touches v1 runs.
        const beforeDeadline = await fx.database.findOverdueV2WorkflowRuns(
          new Date(t1.getTime() + 10_000),
        );
        assert.equal(beforeDeadline.length, 0);
        const afterDeadline = await fx.database.findOverdueV2WorkflowRuns(
          new Date(t1.getTime() + 25 * 60 * 60_000),
        );
        assert.deepEqual(
          afterDeadline.map((item) => ({ id: item.triggerRunId, kind: item.kind })),
          [{ id: replaced.run.id, kind: "whole_run" }],
        );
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

    it("suspends and resumes an attempt and its run together", async () => {
      const fx = await createFixture();
      try {
        const t0 = new Date("2026-10-01T12:00:00.000Z");
        const t1 = new Date(t0.getTime() + 1_000);
        const wakeAt = new Date(t0.getTime() + 30_000);
        const { store, runId, attempt } = await startAttempt(fx, "wait-r1", t0);
        const wait = { kind: "pending", reason: "target_unavailable", wakeAt } as const;

        const suspended = await store.suspendStepAttempt(attempt.id, wait, t1);
        assert.equal(suspended?.status, "waiting");
        assert.deepEqual(suspended.wait, wait);
        const parked = await store.loadRun(runId);
        assert.equal(parked?.status, "waiting");
        assert.equal(parked.currentState, "step_a");
        assert.equal(parked.updatedAt.getTime(), t1.getTime());
        assert.deepEqual(parked.attempts[0]?.wait, wait);
        assert.deepEqual(await store.listSuspendedWaits("pending"), [
          { runId, attemptId: attempt.id, stepId: "step_a", wait },
        ]);
        assert.deepEqual(
          (await store.findExpiredWaits(wakeAt)).map((item) => item.attemptId),
          [attempt.id],
        );
        assert.equal(await store.suspendStepAttempt(attempt.id, wait, t1), undefined);

        const resumed = await store.resumeStepAttempt(attempt.id);
        assert.equal(resumed?.status, "running");
        assert.equal(resumed.wait, undefined);
        assert.equal(resumed.attempt, attempt.attempt);
        assert.equal(resumed.executionId, attempt.executionId);
        assert.equal((await store.loadRun(runId))?.status, "running");
        assert.deepEqual(await store.listSuspendedWaits("pending"), []);
        assert.equal(await store.resumeStepAttempt(attempt.id), undefined);
        assert.equal(await store.resumeStepAttempt(randomUUID()), undefined);
      } finally {
        await fx.close();
      }
    });

    it("leaves paused and cancelled runs untouched by suspend and resume", async () => {
      const fx = await createFixture();
      try {
        const t0 = new Date("2026-10-01T12:00:00.000Z");
        const wait = { kind: "pending", reason: "target_unavailable" } as const;

        const paused = await startAttempt(fx, "wait-paused", t0);
        await paused.store.transitionRun({
          runId: paused.runId,
          status: "paused",
          pausedFromStatus: "running",
          now: t0,
        });
        assert.equal(await paused.store.suspendStepAttempt(paused.attempt.id, wait, t0), undefined);
        const stillPaused = await paused.store.loadRun(paused.runId);
        assert.equal(stillPaused?.status, "paused");
        assert.equal(stillPaused.attempts[0]?.status, "running");
        assert.deepEqual(await paused.store.listSuspendedWaits(), []);

        const parked = await startAttempt(fx, "wait-parked-paused", t0);
        await parked.store.suspendStepAttempt(parked.attempt.id, wait, t0);
        await parked.store.transitionRun({
          runId: parked.runId,
          status: "paused",
          pausedFromStatus: "waiting",
          now: t0,
        });
        assert.equal(await parked.store.resumeStepAttempt(parked.attempt.id), undefined);
        assert.equal((await parked.store.loadRun(parked.runId))?.attempts[0]?.status, "waiting");

        const cancelled = await startAttempt(fx, "wait-cancelled", t0);
        await cancelled.store.transitionRun({
          runId: cancelled.runId,
          status: "cancelled",
          now: t0,
        });
        assert.equal(
          await cancelled.store.suspendStepAttempt(cancelled.attempt.id, wait, t0),
          undefined,
        );
        assert.equal((await cancelled.store.loadRun(cancelled.runId))?.status, "cancelled");

        const doomed = await startAttempt(fx, "wait-parked-cancelled", t0);
        await doomed.store.suspendStepAttempt(doomed.attempt.id, wait, t0);
        await doomed.store.transitionRun({ runId: doomed.runId, status: "cancelled", now: t0 });
        assert.equal((await doomed.store.loadRun(doomed.runId))?.attempts[0]?.status, "waiting");
        assert.equal(await doomed.store.resumeStepAttempt(doomed.attempt.id), undefined);
        assert.equal((await doomed.store.loadRun(doomed.runId))?.status, "cancelled");
      } finally {
        await fx.close();
      }
    });

    it("cancels only the named gate and only while it is open", async () => {
      const fx = await createFixture();
      try {
        const t0 = new Date("2026-10-01T12:00:00.000Z");
        const openGate = async (deliveryId: string) => {
          const { store, runId, attempt } = await startAttempt(fx, deliveryId, t0);
          const gate = await store.openGate({
            runId,
            workflowId: "wf-wait",
            stepId: "step_a",
            attemptId: attempt.id,
            title: "Approve",
            choices: [{ id: "yes", label: "Yes" }],
            openedAt: t0,
          });
          return { store, gate };
        };
        const first = await openGate("gate-r1");
        const second = await openGate("gate-r2");

        assert.equal((await first.store.cancelGate(first.gate.id))?.status, "cancelled");
        assert.equal(await first.store.cancelGate(first.gate.id), undefined);
        assert.deepEqual(
          (await first.store.listOpenGates()).map((gate) => gate.id),
          [second.gate.id],
        );
        await second.store.resolveGate(second.gate.id, { choice: "yes", resolvedAt: t0 });
        assert.equal(await second.store.cancelGate(second.gate.id), undefined);
        assert.equal((await second.store.getGate(second.gate.id))?.status, "resolved");
      } finally {
        await fx.close();
      }
    });
  });
}

registerWorkflowStoreContractSuite("MemoryWorkflowStore", createMemoryFixture);
registerWorkflowStoreContractSuite("HubWorkflowStore / PGlite", createPGliteFixture);
