import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  readonly close: () => Promise<void>;
}

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function createMemoryFixture(): Promise<ContractFixture> {
  const organizationId = `org_${randomUUID()}`;
  const database = createMemoryDatabase({ organizationIds: [organizationId] });
  const project = await database.createProject({
    organizationId,
    name: "Mem Project",
    slug: "mem-project",
    createdByUserId: null,
  });
  const revision = await database.insertProjectConfigurationRevision({
    projectId: project.id,
    sourceKind: "manual",
    sourceEvidence: { kind: "manual" },
    rawYaml: "version: 2\n",
    normalizedConfiguration: { environments: [], triggers: [] },
    contentHash: randomUUID(),
  });
  await database.activateProjectConfigurationRevision(project.id, revision.id, []);

  return {
    database,
    organizationId,
    projectId: project.id,
    configurationRevisionId: revision.id,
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
  const revision = await database.insertProjectConfigurationRevision({
    projectId: project.id,
    sourceKind: "manual",
    sourceEvidence: { kind: "manual" },
    rawYaml: "version: 2\n",
    normalizedConfiguration: { environments: [], triggers: [] },
    contentHash: randomUUID(),
  });
  await database.activateProjectConfigurationRevision(project.id, revision.id, []);

  return {
    database,
    organizationId,
    projectId: project.id,
    configurationRevisionId: revision.id,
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

function registerWorkflowStoreContractSuite(
  name: string,
  createFixture: () => Promise<ContractFixture>,
) {
  describe(`WorkflowStore contract (${name})`, () => {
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
  });
}

registerWorkflowStoreContractSuite("MemoryWorkflowStore", createMemoryFixture);
registerWorkflowStoreContractSuite("HubWorkflowStore / PGlite", createPGliteFixture);
