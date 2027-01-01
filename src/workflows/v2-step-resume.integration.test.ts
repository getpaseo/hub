import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it, onTestFinished, vi } from "vitest";
import { createDispatcherWithEngine } from "../dispatcher/index.js";
import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";
import { EntitlementDenied } from "../entitlements/catalog.js";
import { encodeEntitlementDenialFailureReason } from "../entitlements/denial.js";
import { createMockWorkflowIntegration } from "../integrations/mock/index.js";
import { authorityWithoutCredentials } from "../test-utils/fake-daemon.js";
import { createWorkflowV2Fixture } from "../test-utils/workflow-v2-fixture.js";
import { OrganizationTriggerStore } from "../triggers/store.js";
import { HubAgentRunner } from "./hub-agent-runner.js";

const START = new Date("2026-10-01T12:00:00.000Z");
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** An agent step on `devbox`, indented to sit under `states`. */
function agentState(name: string, prompt: string, extra: readonly string[]): string {
  return [
    `  ${name}:`,
    "    kind: agent",
    "    target:",
    "      daemon: devbox",
    "      cwd: /workspace/app",
    "    agent:",
    "      provider: codex",
    `    prompt: "${prompt}"`,
    ...extra.map((line) => `    ${line}`),
  ].join("\n");
}

function workflowYaml(options: { readonly maxRuntime?: string; readonly states: string }): string {
  return `version: 2
name: resumable
on:
  - event: manual.run
    next: work
${options.maxRuntime === undefined ? "" : `max_runtime: ${options.maxRuntime}\n`}states:
${options.states}
`;
}

interface Launch {
  readonly intent: LaunchMachineIntent;
  readonly executionId: string;
  succeed(): Promise<void>;
  fail(reason: string): Promise<void>;
}

/**
 * A Hub on a clock the test moves. `onLaunch` stands in for the daemon: it runs while Hub hands an
 * agent over, so what it does to the execution is what Hub reads back in the same pass.
 */
async function createHub(options: {
  readonly yaml: string;
  readonly onLaunch?: (launch: Launch, launchNumber: number) => Promise<void>;
}) {
  const fx = await createWorkflowV2Fixture();
  onTestFinished(() => fx.close());
  const integrations = [createMockWorkflowIntegration()];
  const triggerStore = new OrganizationTriggerStore(
    fx.database,
    fx.organizationId,
    { validateAgentConfiguration: async () => ({ valid: true as const }) },
    { enabledIntegrations: new Set(integrations.map((integration) => integration.id)) },
  );
  const saved = await triggerStore.save({ yaml: options.yaml, userId: fx.userId });
  const world = { now: START };
  const launched: Launch[] = [];

  const settle = async (
    executionId: string,
    status: "succeeded" | "failed",
    result: { status: string; reason?: string },
  ) => {
    await fx.database.transitionAgentExecution(executionId, status, {
      result,
      hubAction: "interrupt",
    });
  };

  const { handler, v2Engine } = createDispatcherWithEngine({
    database: fx.database,
    entitlements: fx.entitlements,
    executionAuthority: authorityWithoutCredentials(),
    integrations,
    now: () => world.now,
    dispatchLaunchMachineIntent: async (intent) => {
      const find = () =>
        fx.database.findAgentExecutionByWorkflowStepRunId(intent.workflowStepRunId!);
      const { id } = (await find())!;
      const launch: Launch = {
        intent,
        executionId: id,
        succeed: () => settle(id, "succeeded", { status: "succeeded" }),
        fail: (reason) => settle(id, "failed", { status: "failed", reason }),
      };
      launched.push(launch);
      await options.onLaunch?.(launch, launched.length);
      return { execution: await find() };
    },
  });
  const runIds: string[] = [];

  return {
    fx,
    world,
    v2Engine,
    launched,
    async run() {
      const accepted = await fx.database.persistManualEvent({
        organizationId: fx.organizationId,
        projectId: saved.trigger.runtimeProjectId,
        deliveryId: `resume-${randomUUID()}`,
        source: "manual.run",
        payload: { trigger: "resumable" },
        receivedAt: world.now,
      });
      assert.equal(accepted.status, "accepted");
      await handler(accepted.event);
      await v2Engine.processAvailable();
      const [run] = await fx.database.findTriggerRunsByProviderEventReceiptId(
        accepted.event.providerEventReceiptId,
      );
      runIds.push(run!.id);
      return run!.id;
    },
    async advanceTo(msAfterStart: number) {
      world.now = new Date(START.getTime() + msAfterStart);
      await v2Engine.processAvailable();
    },
    async runRecord(runId: string) {
      const run = await fx.database.findTriggerRunById(runId);
      assert.ok(run?.outcome === "accepted");
      return run;
    },
    stepsOf: (runId: string) => fx.database.listWorkflowStepRunsForTriggerRun(runId),
  };
}

describe("v2 workflow step resume and retry edges", () => {
  it("gives a resumed integration step its attempt number", async () => {
    const hub = await createHub({
      yaml: workflowYaml({
        states: `  work:
    kind: mock.step
    pace: "1 / 1h"
    input:
      outcomes_by_attempt: [ok]
    on:
      ok:
        terminal: done
      "*":
        terminal: failed`,
      }),
    });
    await hub.run();
    const parked = await hub.run();
    assert.equal((await hub.runRecord(parked)).status, "waiting");

    await hub.advanceTo(HOUR_MS);

    // `mock.step` refuses to run `outcomes_by_attempt` without `ctx.attempt`.
    const run = await hub.runRecord(parked);
    assert.deepEqual([run.status, run.failureReason], ["succeeded", null]);
  });

  it("replays an unlaunched retry under its logical visit", async () => {
    const start = vi.spyOn(HubAgentRunner.prototype, "start");
    onTestFinished(() => start.mockRestore());
    const hub = await createHub({
      yaml: workflowYaml({
        states: agentState("work", "work", [
          "retry:",
          "  max: 1",
          "  backoff: 0s",
          "on:",
          "  ok:",
          "    terminal: done",
        ]),
      }),
      onLaunch: async (launch, launchNumber) => {
        if (launchNumber === 1) await launch.fail("agent_interrupted");
      },
    });
    const runId = await hub.run();
    // No daemon picks the retry up, and the worker that claims the run next dies holding it.
    await hub.fx.database.wakeWorkflowRun(runId, START);
    await hub.fx.database.claimV2WorkflowWakeup(START, MINUTE_MS);
    await hub.advanceTo(MINUTE_MS);

    assert.equal(hub.launched.length, 3);
    assert.equal(hub.launched[2]!.executionId, hub.launched[1]!.executionId);
    assert.deepEqual(
      (await hub.stepsOf(runId)).map((step) => step.attempt),
      [1, 2],
    );
    // Both rows are tries of the first visit to `work`, the replay included.
    assert.deepEqual(
      start.mock.calls.map(([request]) => request.attempt),
      [1, 1, 1],
    );
  });

  it("never retries an entitlement denial read back from an execution", async () => {
    const denial = encodeEntitlementDenialFailureReason(
      new EntitlementDenied("executions.monthly", "meter", 1, 1).payload(),
    );
    const hub = await createHub({
      yaml: workflowYaml({
        states: agentState("work", "work", [
          "retry:",
          "  max: 3",
          "  backoff: 0s",
          "on:",
          "  ok:",
          "    terminal: done",
        ]),
      }),
      onLaunch: (launch) => launch.fail(denial),
    });
    const runId = await hub.run();

    assert.equal(hub.launched.length, 1);
    const run = await hub.runRecord(runId);
    assert.deepEqual([run.status, run.failureReason], ["failed", denial]);

    // The same execution read back by `inspect` and by a replayed `start`.
    const runner = new HubAgentRunner({
      database: hub.fx.database,
      scope: run,
      entitlements: hub.fx.entitlements,
    });
    const [step] = await hub.stepsOf(runId);
    const refused = { status: "failed", error: denial, retryable: false };
    assert.deepEqual(await runner.inspect(step!.agentExecutionId!), refused);
    assert.deepEqual(
      await runner.start({
        runId,
        workflowId: "resumable",
        stepId: "work",
        attempt: 1,
        executionId: step!.executionId!,
        prompt: "",
        env: {},
        secrets: {},
      }),
      refused,
    );
  });

  it("cancels a run whose deadline passes between two steps instead of following on_error", async () => {
    const hub = await createHub({
      yaml: workflowYaml({
        maxRuntime: "30m",
        states: [
          agentState("work", "first", ["on:", "  ok:", "    next: follow_up"]),
          agentState("follow_up", "second", [
            "on:",
            "  ok:",
            "    terminal: done",
            "on_error:",
            "  next: escalate",
          ]),
          `  escalate:
    kind: gate
    title: "Needs human"
    choices:
      - id: ok
        label: OK
    on:
      ok:
        terminal: done`,
        ].join("\n"),
      }),
      // The first step reports success only after the run's deadline.
      onLaunch: async (launch) => {
        hub.world.now = new Date(START.getTime() + 31 * MINUTE_MS);
        await launch.succeed();
      },
    });
    const runId = await hub.run();
    await hub.v2Engine.processAvailable();

    const run = await hub.runRecord(runId);
    assert.deepEqual([run.status, run.failureReason], ["cancelled", "whole_run_timeout"]);
    assert.equal(hub.launched.length, 1);
    assert.deepEqual(
      (await hub.stepsOf(runId)).map((step) => [step.stepId, step.status]),
      [
        ["work", "succeeded"],
        ["follow_up", "cancelled"],
      ],
    );
  });
});
