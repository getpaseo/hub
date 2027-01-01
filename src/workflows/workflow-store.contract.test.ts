import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { createWorkflowEngine, type StepLimitsIR } from "@getpaseo/workflows";
import { compileWorkflowObject } from "@getpaseo/workflows/yaml";
import { afterEach, describe, it } from "vitest";
import { createMemoryDatabase } from "../db/memory.js";
import { createDatabase } from "../db/pg.js";
import {
  type DatabaseRuntimeBundle,
  embeddedDatabaseRuntime,
  postgresDatabaseRuntime,
} from "../db/runtime/index.js";
import type { Database, TriggerRunRecord, WorkflowStepRunRecord } from "../db/types.js";
import { HubWorkflowStore } from "./hub-store.js";
import { MemoryWorkflowStore } from "./memory-store.js";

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
  on: [{ event: "manual.run", next: "step_a" }],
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
  on: [{ event: "manual.run", next: "step_a" }],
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

/** A run of one limited workflow, under the given revision, with no step started yet. */
async function acceptLimitedRun(
  fx: ContractFixture,
  deliveryId: string,
  now: Date,
  options: { configurationRevisionId?: string; subjectKey?: string } = {},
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
    ...(options.subjectKey === undefined ? {} : { subjectKey: options.subjectKey }),
    subjectData: {},
    onConflict: "cancel_previous",
    inputs: {},
    now,
  });
  assert.ok(accepted.action === "started" || accepted.action === "replaced");
  const runId = accepted.run.id;
  return {
    store,
    runId,
    begin: (limits: StepLimitsIR, at: Date) =>
      store.beginStepAttempt({ runId, stepId: "step_a", incrementLoop: true, limits, now: at }),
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

    it("holds a concurrency place across revisions until the running attempt leaves running", async () => {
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
        const wait = {
          kind: "pending",
          reason: "step_concurrency_limit",
          wakeAt: new Date(t1.getTime() + 60_000),
        };
        assert.equal(held.status, "waiting");
        assert.deepEqual(held.wait, wait);
        const parked = await second.store.loadRun(second.runId);
        assert.equal(parked?.status, "waiting");
        assert.equal(parked.currentState, "step_a");
        assert.deepEqual(parked.loopCounts, { step_a: 1 });

        const stillHeld = await second.store.resumeStepAttempt(held.id, { limits, now: t2 });
        assert.equal(stillHeld?.status, "waiting");
        assert.equal(await claimNudged(fx, t2), undefined);

        await first.store.completeStepAttempt({
          runId: first.runId,
          attemptId: running.id,
          status: "completed",
          outcome: "ok",
          now: t2,
        });
        assert.equal(await claimNudged(fx, t2), second.runId);

        const admitted = await second.store.resumeStepAttempt(held.id, { limits, now: t2 });
        assert.equal(admitted?.status, "running");
        assert.equal(admitted.wait, undefined);
        assert.equal(admitted.startedAt.getTime(), t2.getTime());
        assert.equal((await second.store.loadRun(second.runId))?.status, "running");
        assert.deepEqual(await second.store.listSuspendedWaits("pending"), []);
      } finally {
        await fx.close();
      }
    });

    it("frees a concurrency place when the running attempt parks or its run is superseded", async () => {
      const fx = await createFixture();
      try {
        const limits = { concurrency: 1 };
        const t0 = new Date("2026-10-01T12:00:00.000Z");
        const first = await acceptLimitedRun(fx, "free-first", t0);
        const running = await first.begin(limits, t0);
        const second = await acceptLimitedRun(fx, "free-second", t0, { subjectKey: "issue-1" });
        const held = await second.begin(limits, t0);
        assert.equal(held.status, "waiting");

        await first.store.suspendStepAttempt(
          running.id,
          { kind: "pending", reason: "target_unavailable" },
          t0,
        );
        assert.equal(await claimNudged(fx, t0), second.runId);
        const admitted = await second.store.resumeStepAttempt(held.id, { limits, now: t0 });
        assert.equal(admitted?.status, "running");

        const third = await acceptLimitedRun(fx, "free-third", t0);
        assert.equal((await third.begin(limits, t0)).status, "waiting");
        await acceptLimitedRun(fx, "free-superseding", t0, { subjectKey: "issue-1" });
        assert.equal(await claimNudged(fx, t0), third.runId);
      } finally {
        await fx.close();
      }
    });

    it("counts a pace start for each admitted attempt, not for parked or skipped ones", async () => {
      const fx = await createFixture();
      try {
        const limits = { pace: { max: 2, windowMs: HOUR_MS } };
        const t0 = new Date("2026-10-01T12:00:00.000Z");
        const after = (ms: number) => new Date(t0.getTime() + ms);

        const first = await acceptLimitedRun(fx, "pace-first", t0);
        assert.equal((await first.begin(limits, t0)).status, "running");

        // Admitted, then found no daemon: the start never happened.
        const unlaunched = await acceptLimitedRun(fx, "pace-unlaunched", after(1));
        const offline = await unlaunched.begin(limits, after(1));
        await unlaunched.store.suspendStepAttempt(
          offline.id,
          { kind: "pending", reason: "target_unavailable" },
          after(2),
        );
        // Cancelled while parked: still not a start.
        await unlaunched.store.completeStepAttempt({
          runId: unlaunched.runId,
          attemptId: offline.id,
          status: "cancelled",
          now: after(3),
        });

        const skipped = await acceptLimitedRun(fx, "pace-skipped", after(4));
        const unstarted = await skipped.store.beginStepAttempt({
          runId: skipped.runId,
          stepId: "step_a",
          incrementLoop: false,
          now: after(4),
        });
        await skipped.store.completeStepAttempt({
          runId: skipped.runId,
          attemptId: unstarted.id,
          status: "skipped",
          now: after(4),
        });

        const second = await acceptLimitedRun(fx, "pace-second", after(60_000));
        assert.equal((await second.begin(limits, after(60_000))).status, "running");

        const third = await acceptLimitedRun(fx, "pace-third", after(120_000));
        const held = await third.begin(limits, after(120_000));
        assert.equal(held.status, "waiting");
        assert.deepEqual(held.wait, {
          kind: "pending",
          reason: "step_pace_limit",
          wakeAt: after(HOUR_MS),
        });

        const admitted = await third.store.resumeStepAttempt(held.id, {
          limits,
          now: after(HOUR_MS),
        });
        assert.equal(admitted?.status, "running");
      } finally {
        await fx.close();
      }
    });

    it("counts a pace start stamped later than the admission that reads it", async () => {
      const fx = await createFixture();
      try {
        const limits = { pace: { max: 1, windowMs: HOUR_MS } };
        const earlier = new Date("2026-10-01T12:00:00.000Z");
        const later = new Date(earlier.getTime() + 1);
        const first = await acceptLimitedRun(fx, "clock-first", earlier);
        const second = await acceptLimitedRun(fx, "clock-second", earlier);

        // Each worker reads its clock before it gets the step, so the order can reverse.
        assert.equal((await first.begin(limits, later)).status, "running");
        assert.equal((await second.begin(limits, earlier)).status, "waiting");
      } finally {
        await fx.close();
      }
    });

    it("passes the nudge down the line while places remain", async () => {
      const fx = await createFixture();
      try {
        const limits = { concurrency: 2 };
        const t0 = new Date("2026-10-01T12:00:00.000Z");
        const holders = [];
        for (const delivery of ["pair-first", "pair-second"]) {
          const run = await acceptLimitedRun(fx, delivery, t0);
          holders.push({ run, attempt: await run.begin(limits, t0) });
        }
        const third = await acceptLimitedRun(fx, "pair-third", t0);
        const thirdAttempt = await third.begin(limits, t0);
        const fourth = await acceptLimitedRun(fx, "pair-fourth", t0);
        await fourth.begin(limits, t0);

        // Both places free up before anyone takes the first nudge.
        for (const { run, attempt } of holders) {
          await run.store.completeStepAttempt({
            runId: run.runId,
            attemptId: attempt.id,
            status: "completed",
            outcome: "ok",
            now: t0,
          });
        }
        assert.equal(await claimNudged(fx, t0), third.runId);
        await third.store.resumeStepAttempt(thirdAttempt.id, { limits, now: t0 });

        assert.equal(await claimNudged(fx, t0), fourth.runId);
      } finally {
        await fx.close();
      }
    });

    it("records a limited attempt on a paused run as cancelled, holding no place", async () => {
      const fx = await createFixture();
      try {
        const limits = { concurrency: 1 };
        const t0 = new Date("2026-10-01T12:00:00.000Z");
        const paused = await acceptLimitedRun(fx, "place-paused", t0);
        await paused.store.transitionRun({
          runId: paused.runId,
          status: "paused",
          pausedFromStatus: "running",
          now: t0,
        });
        assert.equal((await paused.begin(limits, t0)).status, "cancelled");
        assert.equal((await paused.store.loadRun(paused.runId))?.status, "paused");

        const next = await acceptLimitedRun(fx, "place-next", t0);
        assert.equal((await next.begin(limits, t0)).status, "running");
      } finally {
        await fx.close();
      }
    });

    it("finds the longest-parked waiter of a step, passing over paused runs", async () => {
      const fx = await createFixture();
      try {
        const limits = { concurrency: 1 };
        const t0 = new Date("2026-10-01T12:00:00.000Z");
        const holder = await acceptLimitedRun(fx, "line-holder", t0);
        await holder.begin(limits, t0);
        const first = await acceptLimitedRun(fx, "line-first", t0);
        const firstHeld = await first.begin(limits, t0);
        const revision = await fx.saveRevision();
        const second = await acceptLimitedRun(fx, "line-second", t0, {
          configurationRevisionId: revision,
        });
        const secondHeld = await second.begin(limits, t0);
        const next = async () =>
          (
            await holder.store.findNextStepLimitWait?.("wf-limits", "step_a", [
              "step_concurrency_limit",
            ])
          )?.attemptId;

        assert.equal(await next(), firstHeld.id);
        // Parking again keeps the place in line.
        await first.store.resumeStepAttempt(firstHeld.id, { limits, now: t0 });
        assert.equal(await next(), firstHeld.id);

        await first.store.transitionRun({
          runId: first.runId,
          status: "paused",
          pausedFromStatus: "waiting",
          now: t0,
        });
        assert.equal(await next(), secondHeld.id);
        assert.equal(
          await holder.store.findNextStepLimitWait?.("wf-limits", "step_a", ["step_pace_limit"]),
          undefined,
        );
      } finally {
        await fx.close();
      }
    });

    it("declares supportsStepRetry and atomically parks a retry attempt without consuming loops, concurrency, or pace", async () => {
      const fx = await createFixture();
      try {
        const limits = { concurrency: 1, pace: { max: 1, windowMs: HOUR_MS } };
        const t0 = new Date("2026-10-01T12:00:00.000Z");
        const t1 = new Date(t0.getTime() + 1_000);
        const wakeAt = new Date(t0.getTime() + 30_000);
        const first = await acceptLimitedRun(fx, "retry-park-first", t0);
        assert.equal(first.store.supportsStepRetry, true);

        const attempt1 = await first.begin(limits, t0);
        assert.equal(attempt1.status, "running");
        assert.equal(attempt1.attempt, 1);

        await first.store.completeStepAttempt({
          runId: first.runId,
          attemptId: attempt1.id,
          status: "failed",
          error: "agent_interrupted",
          now: t1,
        });

        const parkWait = {
          kind: "pending",
          reason: "step_retry_backoff",
          wakeAt,
        } as const;
        const parked = await first.store.beginStepAttempt({
          runId: first.runId,
          stepId: "step_a",
          incrementLoop: false,
          limits,
          park: parkWait,
          now: t1,
        });
        assert.equal(parked.status, "waiting");
        assert.equal(parked.attempt, 1);
        assert.deepEqual(parked.wait, parkWait);

        // Persisted step row has startedAt = null and unique DB attempt = 2.
        const stepRows = await fx.database.listWorkflowStepRunsForTriggerRun(first.runId);
        assert.deepEqual(
          stepRows.map((row) => ({
            attempt: row.attempt,
            status: row.status,
            startedAt: row.startedAt,
          })),
          [
            { attempt: 1, status: "failed", startedAt: t0 },
            { attempt: 2, status: "waiting", startedAt: null },
          ],
        );

        // Run is waiting with loopCounts untouched and the wait recorded as pending.
        const snapshot = await first.store.loadRun(first.runId);
        assert.equal(snapshot?.status, "waiting");
        assert.deepEqual(snapshot.loopCounts, { step_a: 1 });
        assert.deepEqual(
          snapshot.attempts.map((a) => ({ attempt: a.attempt, status: a.status })),
          [
            { attempt: 1, status: "failed" },
            { attempt: 1, status: "waiting" },
          ],
        );
        assert.deepEqual(await first.store.listSuspendedWaits("pending"), [
          { runId: first.runId, attemptId: parked.id, stepId: "step_a", wait: parkWait },
        ]);
        // Retry backoff is not a concurrency/pace waiter until admitted.
        assert.equal(
          await first.store.findNextStepLimitWait?.("wf-limits", "step_a", [
            "step_concurrency_limit",
            "step_pace_limit",
          ]),
          undefined,
        );

        // A second run can take the concurrency slot while the retry is parked.
        // (Use concurrency-only since attempt 1 already consumed the 1/hour pace start.)
        const second = await acceptLimitedRun(fx, "retry-park-second", t1);
        const secondAttempt = await second.begin({ concurrency: 1 }, t1);
        assert.equal(secondAttempt.status, "running");

        // Parking a new attempt on a run that is already running/waiting with no pace conflict
        // does not consume a pace start either.
        const t2 = new Date(t0.getTime() + 2 * HOUR_MS);
        const third = await acceptLimitedRun(fx, "retry-pace-first", t2);
        const parkedOnly = await third.store.beginStepAttempt({
          runId: third.runId,
          stepId: "step_a",
          incrementLoop: false,
          park: {
            kind: "pending",
            reason: "step_retry_backoff",
            wakeAt: new Date(t2.getTime() + 60_000),
          },
          now: t2,
        });
        assert.equal(parkedOnly.status, "waiting");
        const fourth = await acceptLimitedRun(fx, "retry-pace-second", t2);
        const admitted = await fourth.begin({ pace: { max: 1, windowMs: HOUR_MS } }, t2);
        assert.equal(admitted.status, "running");
      } finally {
        await fx.close();
      }
    });

    it("refuses a parked retry attempt on paused or terminal runs without reviving them", async () => {
      const fx = await createFixture();
      try {
        const t0 = new Date("2026-10-01T12:00:00.000Z");
        const wakeAt = new Date(t0.getTime() + 30_000);
        const park = { kind: "pending", reason: "step_retry_backoff", wakeAt } as const;

        for (const terminalStatus of ["paused", "done", "failed", "cancelled"] as const) {
          const run = await acceptLimitedRun(fx, `retry-refuse-${terminalStatus}`, t0);
          await run.store.transitionRun({
            runId: run.runId,
            status: terminalStatus,
            ...(terminalStatus === "paused" ? { pausedFromStatus: "running" as const } : {}),
            ...(terminalStatus === "failed" ? { terminalReason: "boom" } : {}),
            now: t0,
          });
          const refused = await run.store.beginStepAttempt({
            runId: run.runId,
            stepId: "step_a",
            incrementLoop: false,
            park,
            now: t0,
          });
          assert.equal(refused.status, "cancelled");
          assert.equal(refused.attempt, 0);
          const after = await run.store.loadRun(run.runId);
          assert.equal(after?.status, terminalStatus);
          assert.deepEqual(after.loopCounts, {});
          assert.equal(after.attempts[0]?.attempt, 0);
          assert.deepEqual(
            await run.store.listSuspendedWaits("pending", { includePaused: true }),
            [],
          );
        }
      } finally {
        await fx.close();
      }
    });

    it("persists attemptVisits when a refused attempt has a visit override", async () => {
      const fx = await createFixture();
      try {
        const t0 = new Date("2026-10-01T12:00:00.000Z");
        const t1 = new Date(t0.getTime() + 1_000);
        const t2 = new Date(t0.getTime() + 2_000);
        const park = {
          kind: "pending",
          reason: "step_retry_backoff",
          wakeAt: new Date(t1.getTime() + 30_000),
        } as const;
        const run = await acceptLimitedRun(fx, "retry-refuse-visit", t0);

        const first = await run.begin({ concurrency: 1 }, t0);
        assert.equal(first.attempt, 1);
        await run.store.completeStepAttempt({
          runId: run.runId,
          attemptId: first.id,
          status: "failed",
          error: "agent_interrupted",
          now: t1,
        });
        await run.store.transitionRun({
          runId: run.runId,
          status: "paused",
          pausedFromStatus: "running",
          now: t1,
        });

        const refusedSecond = await run.store.beginStepAttempt({
          runId: run.runId,
          stepId: "step_a",
          incrementLoop: false,
          park,
          now: t1,
        });
        const refusedThird = await run.store.beginStepAttempt({
          runId: run.runId,
          stepId: "step_a",
          incrementLoop: false,
          limits: { concurrency: 1 },
          now: t2,
        });

        assert.equal(refusedSecond.status, "cancelled");
        assert.equal(refusedSecond.attempt, 1);
        assert.equal(refusedThird.status, "cancelled");
        assert.equal(refusedThird.attempt, 1);

        const reloaded = await run.store.loadRun(run.runId);
        assert.equal(reloaded?.status, "paused");
        assert.deepEqual(reloaded.loopCounts, { step_a: 1 });
        assert.deepEqual(
          reloaded.attempts.map((a) => ({ id: a.id, attempt: a.attempt, status: a.status })),
          [
            { id: first.id, attempt: 1, status: "failed" },
            { id: refusedSecond.id, attempt: 1, status: "cancelled" },
            { id: refusedThird.id, attempt: 1, status: "cancelled" },
          ],
        );
      } finally {
        await fx.close();
      }
    });

    it("removes the visit override when reverting an unstarted retry attempt while preserving remaining attempts", async () => {
      const fx = await createFixture();
      try {
        const t0 = new Date("2026-10-01T12:00:00.000Z");
        const t1 = new Date(t0.getTime() + 1_000);
        const run = await acceptLimitedRun(fx, "retry-revert", t0);

        const attempt1 = await run.begin({ concurrency: 1 }, t0);
        await run.store.completeStepAttempt({
          runId: run.runId,
          attemptId: attempt1.id,
          status: "failed",
          error: "agent_interrupted",
          now: t1,
        });

        const parked = await run.store.beginStepAttempt({
          runId: run.runId,
          stepId: "step_a",
          incrementLoop: false,
          park: {
            kind: "pending",
            reason: "step_retry_backoff",
            wakeAt: new Date(t1.getTime() + 30_000),
          },
          now: t1,
        });
        assert.equal(parked.attempt, 1);

        const resumed = await run.store.resumeStepAttempt(parked.id, { now: t1 });
        assert.equal(resumed?.status, "running");
        assert.equal(resumed.attempt, 1);

        await run.store.revertUnstartedAttempt(run.runId, parked.id);

        const reloaded = await run.store.loadRun(run.runId);
        assert.deepEqual(
          reloaded?.attempts.map((a) => ({ id: a.id, attempt: a.attempt, status: a.status })),
          [{ id: attempt1.id, attempt: 1, status: "failed" }],
        );
        const persisted = await fx.database.findTriggerRunById(run.runId);
        assert.ok(persisted?.outcome === "accepted");
        const visits = (persisted.stateData as Record<string, unknown> | null)?.["attemptVisits"];
        assert.equal(visits, undefined);
      } finally {
        await fx.close();
      }
    });
  });
}

registerWorkflowStoreContractSuite("MemoryWorkflowStore", createMemoryFixture);
registerWorkflowStoreContractSuite("HubWorkflowStore / PGlite", createPGliteFixture);

describe("WorkflowStore admitAttempt invariant on unlimited steps", () => {
  const nonLiveCases = [
    { dbStatus: "paused", expectedStatus: "paused", expectedReason: "paused" },
    { dbStatus: "cancelled", expectedStatus: "cancelled", expectedReason: "user_cancelled" },
    { dbStatus: "succeeded", expectedStatus: "done", expectedReason: "done" },
    { dbStatus: "failed", expectedStatus: "failed", expectedReason: "boom" },
    { dbStatus: "timed_out", expectedStatus: "failed", expectedReason: "whole_run_timeout" },
  ] as const;

  it("refuses non-live runs in MemoryWorkflowStore when limits or now are omitted", async () => {
    const t0 = new Date("2026-10-01T12:00:00.000Z");
    const triggerRuns = new Map<string, TriggerRunRecord>();
    const workflowStepRuns = new Map<string, WorkflowStepRunRecord>();
    const store = new MemoryWorkflowStore({
      triggerRuns,
      workflowStepRuns,
      workflowWakeups: new Map(),
      scope: {
        organizationId: "org_mem",
        projectId: "proj_mem",
        configurationRevisionId: "rev_mem",
      },
    });
    const admitAttempt =
      // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- exercises the private admission invariant directly because public callers guard status ahead of it
      (
        store as unknown as {
          admitAttempt(
            run: TriggerRunRecord,
            step: WorkflowStepRunRecord,
            options: { readonly limits?: StepLimitsIR },
            now: Date | undefined,
          ): { status: string; error?: string };
        }
      ).admitAttempt.bind(store);

    for (const testCase of nonLiveCases) {
      for (const now of [t0, undefined]) {
        const accepted = await store.acceptRun({
          workflowId: "wf-unlimited",
          initialState: "step_a",
          subjectData: {},
          onConflict: "ignore",
          inputs: {},
          now: t0,
        });
        assert.equal(accepted.action, "started");
        const runId = accepted.run.id;
        await store.transitionRun({
          runId,
          status: testCase.expectedStatus,
          ...(testCase.dbStatus === "paused" ? { pausedFromStatus: "running" as const } : {}),
          ...(testCase.dbStatus === "cancelled" ||
          testCase.dbStatus === "failed" ||
          testCase.dbStatus === "timed_out"
            ? { terminalReason: testCase.expectedReason }
            : {}),
          now: t0,
        });
        if (testCase.dbStatus === "timed_out") {
          const existing = triggerRuns.get(runId);
          assert.ok(existing?.outcome === "accepted");
          triggerRuns.set(runId, { ...existing, status: "timed_out" });
        }

        const step: WorkflowStepRunRecord = {
          id: randomUUID(),
          triggerRunId: runId,
          stepId: "step_a",
          attempt: 1,
          ordinal: 0,
          status: "waiting",
          executionId: randomUUID(),
          agentExecutionId: null,
          outcome: null,
          output: null,
          activeLeases: [],
          failureReason: null,
          deadlineKind: null,
          deadlineAt: null,
          idleDeadlineAt: null,
          startedAt: null,
          completedAt: null,
          dispatchIntent: null,
        };
        workflowStepRuns.set(step.id, step);

        const run = triggerRuns.get(runId);
        assert.ok(run?.outcome === "accepted");
        const result = admitAttempt(run, step, {}, now);
        assert.equal(result.status, "cancelled");
        assert.equal(result.error, testCase.expectedReason);
        assert.equal(triggerRuns.get(runId)?.status, testCase.dbStatus);
        assert.equal((await store.loadRun(runId))?.status, testCase.expectedStatus);
      }
    }
  });

  it("refuses non-live and concurrently-paused runs atomically in HubWorkflowStore when limits or now are omitted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-hub-wf-admit-"));
    tempDirs.push(dir);
    const { runtime, locks } = await embeddedDatabaseRuntime(dir);
    await runtime.migrate();
    const database = createDatabase(runtime, locks);
    try {
      const t0 = new Date("2026-10-01T12:00:00.000Z");
      const organizationId = `org_${randomUUID()}`;
      await runtime.query(`insert into organization (id, name, slug) values ($1, 'Acme', $2)`, [
        organizationId,
        `acme-${randomUUID().slice(0, 8)}`,
      ]);
      const project = await database.createProject({
        organizationId,
        name: "PG Admit Project",
        slug: "pg-admit-project",
        createdByUserId: null,
      });
      const configurationRevisionId = await saveRevision(database, project.id);
      const store = new HubWorkflowStore({
        runtime,
        locks,
        scope: {
          organizationId,
          projectId: project.id,
          configurationRevisionId,
        },
      });
      const admitAttempt =
        // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- exercises the private admission invariant and SQL guard directly because public callers guard status ahead of it
        (
          store as unknown as {
            admitAttempt(
              tx: unknown,
              run: Record<string, unknown>,
              step: Record<string, unknown>,
              options: { readonly limits?: StepLimitsIR },
              now: Date | undefined,
            ): Promise<{ status: string; error?: string }>;
          }
        ).admitAttempt.bind(store);

      const createWaitingAttempt = async (dbStatus: string, reason?: string) => {
        const accepted = await store.acceptRun({
          workflowId: "wf-unlimited",
          initialState: "step_a",
          subjectData: {},
          onConflict: "ignore",
          inputs: {},
          now: t0,
        });
        assert.equal(accepted.action, "started");
        const runId = accepted.run.id;
        const stepId = randomUUID();
        const step = (
          await runtime.query(
            `insert into workflow_step_runs
               (id, trigger_run_id, step_id, attempt, ordinal, execution_id, status, active_leases)
             values ($1, $2, 'step_a', 1, 0, $3, 'waiting', '[]'::jsonb)
             returning *`,
            [stepId, runId, randomUUID()],
          )
        ).rows[0]!;
        const liveRun = (await runtime.query(`select * from trigger_runs where id = $1`, [runId]))
          .rows[0]!;
        const updatedRun = (
          await runtime.query(
            `update trigger_runs
             set status = $2,
                 failure_reason = $3,
                 state_data = case when $3::text is not null then jsonb_set(coalesce(state_data, '{}'::jsonb), '{terminalReason}', to_jsonb($3::text)) else state_data end
             where id = $1
             returning *`,
            [runId, dbStatus, reason ?? null],
          )
        ).rows[0]!;
        return { runId, liveRun, updatedRun, step };
      };

      for (const testCase of nonLiveCases) {
        for (const now of [t0, undefined]) {
          const reason =
            testCase.dbStatus === "paused" || testCase.dbStatus === "succeeded"
              ? undefined
              : testCase.expectedReason;
          const { runId, updatedRun, step } = await createWaitingAttempt(testCase.dbStatus, reason);
          const result = await runtime.transaction((tx) =>
            admitAttempt(tx, updatedRun, step, {}, now),
          );
          assert.equal(result.status, "cancelled");
          assert.equal(result.error, testCase.expectedReason);
          const persisted = (
            await runtime.query<{ status: string }>(
              `select status from trigger_runs where id = $1`,
              [runId],
            )
          ).rows[0];
          assert.equal(persisted?.status, testCase.dbStatus);
        }
      }

      // Stale snapshot claiming the run is still 'running' while DB row is already 'paused'.
      const stale = await createWaitingAttempt("paused");
      const guarded = await runtime.transaction((tx) =>
        admitAttempt(tx, stale.liveRun, stale.step, {}, t0),
      );
      assert.equal(guarded.status, "cancelled");
      assert.equal(guarded.error, "paused");
      const afterStale = (
        await runtime.query<{ status: string }>(`select status from trigger_runs where id = $1`, [
          stale.runId,
        ])
      ).rows[0];
      assert.equal(afterStale?.status, "paused");
    } finally {
      await database.close();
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
