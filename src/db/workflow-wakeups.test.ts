import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "vitest";
import { createWorkflowV2Fixture } from "../test-utils/workflow-v2-fixture.js";
import { createMemoryDatabase } from "./memory.js";
import {
  nudgeMemoryWorkflowRun,
  nudgeWorkflowRun,
  rescheduleMemoryWorkflowRun,
  rescheduleWorkflowRun,
  wakeMemoryWorkflowRun,
  wakeWorkflowRun,
} from "./workflow-wakeups.js";
import type { WorkflowWakeupRecord } from "./types.js";

const T0 = new Date("2026-10-01T12:00:00.000Z");
const T_EARLY = new Date("2026-10-01T11:59:30.000Z");
const T_PLUS_30S = new Date("2026-10-01T12:00:30.000Z");
const T_PLUS_60S = new Date("2026-10-01T12:01:00.000Z");
const T_PLUS_120S = new Date("2026-10-01T12:02:00.000Z");

interface WakeupRowState {
  availableAt: Date;
  leaseExpiresAt: Date | null;
  waitingForDaemonId: string | null;
}

interface WakeupHarness {
  runId: string;
  daemonId: string;
  seed(state: WakeupRowState): Promise<void>;
  read(): Promise<WakeupRowState | undefined>;
  wake(at: Date): Promise<void>;
  nudge(at: Date): Promise<void>;
  reschedule(at: Date): Promise<void>;
  close(): Promise<void>;
}

async function createPgHarness(): Promise<WakeupHarness> {
  const fx = await createWorkflowV2Fixture();
  const project = await fx.database.createProject({
    organizationId: fx.organizationId,
    name: "Wakeup Test",
    slug: `wakeup-test-${randomUUID().slice(0, 8)}`,
    createdByUserId: null,
  });
  const revision = await fx.database.insertProjectConfigurationRevision({
    projectId: project.id,
    sourceKind: "manual",
    sourceEvidence: { kind: "manual" },
    rawYaml: "version: 2\n",
    normalizedConfiguration: { environments: [], triggers: [] },
    contentHash: randomUUID(),
  });
  await fx.database.activateProjectConfigurationRevision(project.id, revision.id, []);
  const run = await fx.database
    .workflowStore({
      organizationId: fx.organizationId,
      projectId: project.id,
      configurationRevisionId: revision.id,
    })
    .acceptRun({
      workflowId: "wakeup-test",
      initialState: "done",
      onConflict: { active: "keep", success: "replace" },
      inputs: {},
      now: T0,
    });
  assert.equal(run.action, "started");
  const runId = run.run.id;

  return {
    runId,
    daemonId: fx.daemonId,
    async seed(state) {
      await fx.runtime.query(
        `insert into workflow_wakeups (trigger_run_id, available_at, lease_expires_at, waiting_for_daemon_id)
         values ($1, $2, $3, $4)
         on conflict (trigger_run_id) do update
         set available_at = excluded.available_at,
             lease_expires_at = excluded.lease_expires_at,
             waiting_for_daemon_id = excluded.waiting_for_daemon_id`,
        [runId, state.availableAt, state.leaseExpiresAt, state.waitingForDaemonId],
      );
    },
    async read() {
      const res = await fx.runtime.query<{
        available_at: Date;
        lease_expires_at: Date | null;
        waiting_for_daemon_id: string | null;
      }>(
        `select available_at, lease_expires_at, waiting_for_daemon_id
         from workflow_wakeups where trigger_run_id = $1`,
        [runId],
      );
      const row = res.rows[0];
      if (row === undefined) return undefined;
      return {
        availableAt: row.available_at,
        leaseExpiresAt: row.lease_expires_at,
        waitingForDaemonId: row.waiting_for_daemon_id,
      };
    },
    wake: (at) => wakeWorkflowRun(fx.runtime, runId, at),
    nudge: (at) => nudgeWorkflowRun(fx.runtime, runId, at),
    reschedule: (at) => rescheduleWorkflowRun(fx.runtime, runId, at),
    close: () => fx.close(),
  };
}

async function createMemoryHarness(): Promise<WakeupHarness> {
  const wakeups = new Map<string, WorkflowWakeupRecord>();
  const runId = randomUUID();
  const daemonId = randomUUID();

  return {
    runId,
    daemonId,
    async seed(state) {
      wakeups.set(runId, {
        triggerRunId: runId,
        availableAt: state.availableAt,
        leaseExpiresAt: state.leaseExpiresAt,
        leasedBeforeClaim: state.leaseExpiresAt !== null,
        waitingForDaemonId: state.waitingForDaemonId,
      });
    },
    async read() {
      const row = wakeups.get(runId);
      if (row === undefined) return undefined;
      return {
        availableAt: row.availableAt,
        leaseExpiresAt: row.leaseExpiresAt,
        waitingForDaemonId: row.waitingForDaemonId,
      };
    },
    wake: async (at) => {
      wakeMemoryWorkflowRun(wakeups, runId, at);
    },
    nudge: async (at) => {
      nudgeMemoryWorkflowRun(wakeups, runId, at);
    },
    reschedule: async (at) => {
      rescheduleMemoryWorkflowRun(wakeups, runId, at);
    },
    close: async () => {},
  };
}

for (const [label, createHarness] of [
  ["postgres", createPgHarness],
  ["memory", createMemoryHarness],
] as const) {
  describe(`workflow-wakeups (${label})`, () => {
    it("inserts a future wakeup at availableAt when no row exists", async () => {
      const h = await createHarness();
      try {
        await h.reschedule(T_PLUS_60S);
        assert.deepEqual(await h.read(), {
          availableAt: T_PLUS_60S,
          leaseExpiresAt: null,
          waitingForDaemonId: null,
        });
      } finally {
        await h.close();
      }
    });

    it("advances a leased row to future wakeAt while keeping the lease and clearing waitingForDaemonId", async () => {
      const h = await createHarness();
      try {
        await h.seed({
          availableAt: T_EARLY,
          leaseExpiresAt: T_PLUS_30S,
          waitingForDaemonId: h.daemonId,
        });
        await h.reschedule(T_PLUS_60S);
        assert.deepEqual(await h.read(), {
          availableAt: T_PLUS_60S,
          leaseExpiresAt: T_PLUS_30S,
          waitingForDaemonId: null,
        });
      } finally {
        await h.close();
      }
    });

    it("coalesces earlier instead of delaying an unleased immediate wakeup", async () => {
      const h = await createHarness();
      try {
        await h.seed({
          availableAt: T0,
          leaseExpiresAt: null,
          waitingForDaemonId: h.daemonId,
        });
        await h.reschedule(T_PLUS_60S);
        assert.deepEqual(await h.read(), {
          availableAt: T0,
          leaseExpiresAt: null,
          waitingForDaemonId: null,
        });

        await h.seed({
          availableAt: T_PLUS_120S,
          leaseExpiresAt: null,
          waitingForDaemonId: null,
        });
        await h.reschedule(T_PLUS_60S);
        assert.deepEqual(await h.read(), {
          availableAt: T_PLUS_60S,
          leaseExpiresAt: null,
          waitingForDaemonId: null,
        });
      } finally {
        await h.close();
      }
    });

    it("keeps wakeWorkflowRun winning before or after rescheduleWorkflowRun", async () => {
      const h = await createHarness();
      try {
        // Immediate wake after future reschedule pulls availableAt back to T0 and releases lease.
        await h.seed({
          availableAt: T_EARLY,
          leaseExpiresAt: T_PLUS_30S,
          waitingForDaemonId: null,
        });
        await h.reschedule(T_PLUS_60S);
        await h.wake(T0);
        assert.deepEqual(await h.read(), {
          availableAt: T0,
          leaseExpiresAt: null,
          waitingForDaemonId: null,
        });

        // Immediate wake before future reschedule releases lease so reschedule cannot push it out.
        await h.seed({
          availableAt: T_EARLY,
          leaseExpiresAt: T_PLUS_30S,
          waitingForDaemonId: null,
        });
        await h.wake(T0);
        await h.reschedule(T_PLUS_60S);
        assert.deepEqual(await h.read(), {
          availableAt: T_EARLY,
          leaseExpiresAt: null,
          waitingForDaemonId: null,
        });
      } finally {
        await h.close();
      }
    });

    it("keeps nudgeWorkflowRun coalescing earlier while preserving the lease", async () => {
      const h = await createHarness();
      try {
        await h.seed({
          availableAt: T_PLUS_60S,
          leaseExpiresAt: T_PLUS_30S,
          waitingForDaemonId: h.daemonId,
        });
        await h.nudge(T0);
        assert.deepEqual(await h.read(), {
          availableAt: T0,
          leaseExpiresAt: T_PLUS_30S,
          waitingForDaemonId: null,
        });

        await h.nudge(T_PLUS_120S);
        assert.deepEqual(await h.read(), {
          availableAt: T0,
          leaseExpiresAt: T_PLUS_30S,
          waitingForDaemonId: null,
        });
      } finally {
        await h.close();
      }
    });
  });
}

describe("MemoryDatabase.rescheduleWorkflowRun", () => {
  it("preserves future wakeAt across leased reschedule through the database adapter", async () => {
    const organizationId = `org_${randomUUID()}`;
    const database = createMemoryDatabase({ organizationIds: [organizationId] });
    try {
      const project = await database.createProject({
        organizationId,
        name: "Wakeup Memory",
        slug: `wakeup-memory-${randomUUID().slice(0, 8)}`,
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
      const accepted = await database
        .workflowStore({
          organizationId,
          projectId: project.id,
          configurationRevisionId: revision.id,
        })
        .acceptRun({
          workflowId: "wakeup-memory",
          initialState: "done",
          onConflict: { active: "keep", success: "replace" },
          inputs: {},
          now: T0,
        });
      assert.equal(accepted.action, "started");
      const runId = accepted.run.id;

      await database.wakeWorkflowRun(runId, T0);
      const claimed = await database.claimV2WorkflowWakeup(T0, 30_000);
      assert.equal(claimed?.triggerRunId, runId);

      await database.rescheduleWorkflowRun(runId, T_PLUS_60S);
      assert.equal(await database.claimV2WorkflowWakeup(T_PLUS_30S, 30_000), undefined);
      assert.equal((await database.claimV2WorkflowWakeup(T_PLUS_60S, 30_000))?.triggerRunId, runId);
    } finally {
      await database.close();
    }
  });
});
