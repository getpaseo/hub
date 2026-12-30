import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "vitest";
import { createDaemonModule } from "../daemons/index.js";
import { createDispatcherWithEngine } from "../dispatcher/index.js";
import { authorityWithoutCredentials, fakeDaemonConnection } from "../test-utils/fake-daemon.js";
import { createWorkflowV2Fixture } from "../test-utils/workflow-v2-fixture.js";

const START = new Date("2026-10-01T12:00:00.000Z");
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

interface LimitedWorkflow {
  readonly limits: string;
  readonly revision?: string;
  readonly maxRuntime?: string;
}

/** One agent step holding `limits`. Runs of the same `pr` supersede each other. */
function workflowYaml({ limits, revision = "one", maxRuntime }: LimitedWorkflow): string {
  return `version: 2
name: limited
on:
  - event: manual.run
    next: work
${maxRuntime === undefined ? "" : `max_runtime: ${maxRuntime}\n`}subject:
  key: "pr-\${{ event.pr_number }}"
  on_conflict: cancel_previous
states:
  work:
    kind: agent
    ${limits}
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    idle_timeout: 2h
    prompt: "PR \${{ event.pr_number }} revision ${revision}"
    on:
      ok:
        terminal: done
`;
}

/** A Hub with one daemon, `devbox`, running the limited workflow on a clock the test moves. */
async function createHub(workflow: LimitedWorkflow) {
  const fx = await createWorkflowV2Fixture();
  const saved = await fx.triggerStore.save({ yaml: workflowYaml(workflow), userId: fx.userId });
  const world = { now: START, daemonOnline: true };
  const clock = { now: () => world.now.getTime(), schedule: () => () => {} };
  const connection = fakeDaemonConnection();
  /** The task of every agent Hub has handed to a daemon, in launch order. */
  const launched: string[] = [];
  const executionAuthority = authorityWithoutCredentials();
  const daemonModule = createDaemonModule({
    database: fx.database,
    connectionForDaemon: (daemonId) =>
      world.daemonOnline && daemonId === fx.daemonId ? connection : undefined,
    executionAuthority,
    publicBaseUrl: "https://hub.test",
    completionTokenSecret: "test-completion-secret",
    providers: [],
    test: { deadlineClock: clock },
  });
  const { handler, v2Engine } = createDispatcherWithEngine({
    database: fx.database,
    entitlements: fx.entitlements,
    executionAuthority,
    dispatchableDaemonIds: () => (world.daemonOnline ? [fx.daemonId] : []),
    now: () => world.now,
    dispatchLaunchMachineIntent: (intent, secrets) => {
      launched.push(intent.prompt);
      return daemonModule.lifecycle.handoffLaunchMachineIntent(intent, secrets);
    },
    onCancelExecution: async (execution) => {
      await daemonModule.lifecycle.recoverWorkflowDeadlineExecutions([execution.id]);
    },
  });
  const runIds = new Map<number, string>();

  const stepOf = async (pr: number) => {
    const [step] = await fx.database.listWorkflowStepRunsForTriggerRun(runIds.get(pr)!);
    return step!;
  };

  return {
    fx,
    world,
    v2Engine,
    launched,
    runId: (pr: number) => runIds.get(pr)!,
    advanceTo: async (msAfterStart: number) => {
      world.now = new Date(START.getTime() + msAfterStart);
      await v2Engine.processAvailable();
    },
    deploy: async (next: LimitedWorkflow) => {
      await fx.triggerStore.save({
        yaml: workflowYaml(next),
        userId: fx.userId,
        triggerId: saved.trigger.id,
      });
    },
    async run(pr: number) {
      const accepted = await fx.database.persistManualEvent({
        organizationId: fx.organizationId,
        projectId: saved.trigger.runtimeProjectId,
        deliveryId: `limit-${randomUUID()}`,
        source: "manual.run",
        payload: { trigger: "limited", pr_number: pr },
        receivedAt: world.now,
      });
      assert.equal(accepted.status, "accepted");
      await handler(accepted.event);
      await v2Engine.processAvailable();
      const [run] = await fx.database.findTriggerRunsByProviderEventReceiptId(
        accepted.event.providerEventReceiptId,
      );
      runIds.set(pr, run!.id);
    },
    async finish(pr: number, status: "succeeded" | "failed" = "succeeded") {
      const step = await stepOf(pr);
      await fx.database.completeWorkflowAgentExecution({
        executionId: step.agentExecutionId!,
        executionStatus: status,
        stepStatus: status,
        result: { output: {} },
        stepOutput: {},
        observedAt: world.now,
      });
      await v2Engine.processAvailable();
    },
    async reconnectDaemon() {
      world.daemonOnline = true;
      await v2Engine.daemonConnected();
      await v2Engine.processAvailable();
    },
    async status(pr: number) {
      const run = await fx.database.findTriggerRunById(runIds.get(pr)!);
      return run?.outcome === "accepted" ? run.status : undefined;
    },
    async endReason(pr: number) {
      const run = await fx.database.findTriggerRunById(runIds.get(pr)!);
      return run?.outcome === "accepted" ? run.failureReason : undefined;
    },
    /** What the run's step is parked on, if it is parked. */
    async parkedOn(pr: number) {
      const waits = await fx.database.workflows.listSuspendedWaits("pending", {
        includePaused: true,
      });
      const wait = waits.find((entry) => entry.runId === runIds.get(pr))?.wait;
      return wait?.kind === "pending" ? wait.reason : undefined;
    },
    close: async () => {
      await daemonModule.lifecycle.stop();
      await fx.close();
    },
  };
}

describe("v2 workflow step concurrency", () => {
  it("launches one agent for five runs and drains them in order as each one gives up the step", async () => {
    const hub = await createHub({ limits: "concurrency: 1" });
    try {
      for (const pr of [1, 2, 3, 4, 5]) await hub.run(pr);
      assert.deepEqual(hub.launched, ["PR 1 revision one"]);
      assert.equal(await hub.parkedOn(2), "step_concurrency_limit");
      assert.equal(await hub.status(5), "waiting");

      await hub.finish(1);
      assert.deepEqual(hub.launched.slice(1), ["PR 2 revision one"]);

      await hub.finish(2, "failed");
      assert.deepEqual(hub.launched.slice(2), ["PR 3 revision one"]);

      // A newer run of the same PR cancels the running one and joins the back of the line.
      await hub.advanceTo(1);
      await hub.run(3);
      assert.deepEqual(hub.launched.slice(3), ["PR 4 revision one"]);
      await hub.finish(4);
      assert.deepEqual(hub.launched.slice(4), ["PR 5 revision one"]);
      await hub.finish(5);
      assert.deepEqual(hub.launched.slice(5), ["PR 3 revision one"]);
    } finally {
      await hub.close();
    }
  });

  it("holds no place for a step that found its daemon offline", async () => {
    const hub = await createHub({ limits: "concurrency: 1" });
    try {
      hub.world.daemonOnline = false;
      await hub.run(1);
      await hub.run(2);
      assert.equal(await hub.parkedOn(1), "target_unavailable");
      assert.equal(await hub.parkedOn(2), "target_unavailable");

      hub.world.daemonOnline = true;
      await hub.run(3);
      assert.deepEqual(hub.launched, ["PR 3 revision one"]);
    } finally {
      await hub.close();
    }
  });

  it("wakes only daemon waits when a daemon connects", async () => {
    const hub = await createHub({ limits: "concurrency: 1" });
    try {
      hub.world.daemonOnline = false;
      await hub.run(1);
      hub.world.daemonOnline = true;
      await hub.run(2);
      await hub.run(3);
      assert.equal(await hub.parkedOn(3), "step_concurrency_limit");

      await hub.v2Engine.daemonConnected();

      const woken: string[] = [];
      for (;;) {
        const wakeup = await hub.fx.database.claimV2WorkflowWakeup(hub.world.now, MINUTE_MS, [
          hub.fx.daemonId,
        ]);
        if (wakeup === undefined) break;
        woken.push(wakeup.triggerRunId);
      }
      assert.deepEqual(woken, [hub.runId(1)]);
    } finally {
      await hub.close();
    }
  });

  it("leaves a parked run with the worker that holds it", async () => {
    const hub = await createHub({ limits: "concurrency: 1" });
    try {
      await hub.run(1);
      await hub.run(2);
      // Another worker takes the parked run and is still busy with it.
      await hub.fx.database.wakeWorkflowRun(hub.runId(2), hub.world.now);
      const held = await hub.fx.database.claimV2WorkflowWakeup(hub.world.now, 10 * MINUTE_MS, [
        hub.fx.daemonId,
      ]);
      assert.equal(held?.triggerRunId, hub.runId(2));

      // The place frees up, then the parked run's retry comes due.
      await hub.finish(1);
      await hub.advanceTo(2 * MINUTE_MS);
      assert.deepEqual(hub.launched, ["PR 1 revision one"]);

      await hub.advanceTo(10 * MINUTE_MS);
      assert.deepEqual(hub.launched.slice(1), ["PR 2 revision one"]);
    } finally {
      await hub.close();
    }
  });

  it("passes over a paused run in line", async () => {
    const hub = await createHub({ limits: "concurrency: 1" });
    try {
      for (const pr of [1, 2, 3]) await hub.run(pr);
      await hub.fx.database.workflows.transitionRun({
        runId: hub.runId(2),
        status: "paused",
        pausedFromStatus: "waiting",
        now: hub.world.now,
      });

      await hub.finish(1);

      assert.deepEqual(hub.launched, ["PR 1 revision one", "PR 3 revision one"]);
      assert.equal(await hub.status(2), "paused");
    } finally {
      await hub.close();
    }
  });

  it("counts runs of an older revision and launches each waiter on its own revision", async () => {
    const hub = await createHub({ limits: "concurrency: 1" });
    try {
      await hub.run(1);
      await hub.deploy({ limits: "concurrency: 1", revision: "two" });
      await hub.run(2);
      assert.deepEqual(hub.launched, ["PR 1 revision one"]);
      assert.equal(await hub.parkedOn(2), "step_concurrency_limit");

      await hub.finish(1);

      assert.deepEqual(hub.launched.slice(1), ["PR 2 revision two"]);
    } finally {
      await hub.close();
    }
  });

  it("cancels a parked run at its whole-run deadline without holding a place", async () => {
    const hub = await createHub({ limits: "concurrency: 1", maxRuntime: "30m" });
    try {
      await hub.run(1);
      await hub.advanceTo(10 * MINUTE_MS);
      await hub.run(2);
      await hub.advanceTo(20 * MINUTE_MS);
      await hub.finish(1);
      // Run 2 took the place. Run 3 parks behind it and outlives it.
      await hub.run(3);
      await hub.advanceTo(35 * MINUTE_MS);
      await hub.run(4);
      assert.equal(await hub.parkedOn(4), "step_concurrency_limit");

      await hub.advanceTo(45 * MINUTE_MS);
      assert.equal(await hub.endReason(2), "whole_run_timeout");

      await hub.advanceTo(51 * MINUTE_MS);
      assert.equal(await hub.endReason(3), "whole_run_timeout");
      assert.equal(await hub.parkedOn(3), undefined);
      assert.deepEqual(hub.launched.slice(-1), ["PR 4 revision one"]);
    } finally {
      await hub.close();
    }
  });
});

describe("v2 workflow step pace", () => {
  it("starts two an hour and launches the next when the oldest start leaves the window", async () => {
    const hub = await createHub({ limits: 'pace: "2 / 1h"' });
    try {
      // A start that never reached a daemon takes nothing from the hour.
      hub.world.daemonOnline = false;
      await hub.run(1);
      hub.world.daemonOnline = true;
      await hub.run(2);
      await hub.advanceTo(MINUTE_MS / 2);
      await hub.run(3);
      await hub.run(4);
      assert.deepEqual(hub.launched, ["PR 2 revision one", "PR 3 revision one"]);
      assert.equal(await hub.parkedOn(4), "step_pace_limit");

      await hub.advanceTo(HOUR_MS - 1);
      assert.equal(hub.launched.length, 2);

      await hub.advanceTo(HOUR_MS);
      assert.equal(hub.launched.length, 3);
    } finally {
      await hub.close();
    }
  });

  it("launches each run woken by the clock on its own revision", async () => {
    const hub = await createHub({ limits: 'pace: "2 / 1h"' });
    try {
      await hub.run(1);
      await hub.run(2);
      await hub.run(3);
      await hub.deploy({ limits: 'pace: "2 / 1h"', revision: "two" });
      await hub.advanceTo(1);
      await hub.run(4);
      assert.equal(hub.launched.length, 2);

      await hub.advanceTo(HOUR_MS);

      assert.deepEqual(hub.launched.slice(2), ["PR 3 revision one", "PR 4 revision two"]);
    } finally {
      await hub.close();
    }
  });

  it("keeps a parked run that timed out from taking a start", async () => {
    const hub = await createHub({ limits: 'pace: "1 / 1h"', maxRuntime: "30m" });
    try {
      await hub.run(1);
      await hub.finish(1);
      await hub.run(2);
      assert.equal(await hub.parkedOn(2), "step_pace_limit");

      await hub.advanceTo(31 * MINUTE_MS);
      assert.equal(await hub.endReason(2), "whole_run_timeout");

      await hub.advanceTo(HOUR_MS);
      await hub.run(3);
      assert.deepEqual(hub.launched, ["PR 1 revision one", "PR 3 revision one"]);
    } finally {
      await hub.close();
    }
  });
});
