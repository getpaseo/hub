import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "vitest";
import { createDaemonModule } from "../daemons/index.js";
import { createDispatcherWithEngine } from "../dispatcher/index.js";
import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";
import { UNLIMITED_TEMPLATE } from "../entitlements/catalog.js";
import { decodeEntitlementDenialFailureReason } from "../entitlements/denial.js";
import { authorityWithoutCredentials, fakeDaemonConnection } from "../test-utils/fake-daemon.js";
import { createWorkflowV2Fixture } from "../test-utils/workflow-v2-fixture.js";

const START = new Date("2026-10-01T12:00:00.000Z");
const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;

function retryWorkflowYaml(options: {
  readonly retry?: string;
  readonly onError?: string;
  readonly limits?: string;
  readonly maxLoops?: number;
  readonly idleTimeout?: string;
}): string {
  const stepLines = [
    "  work:",
    "    kind: agent",
    ...(options.limits === undefined ? [] : [`    ${options.limits}`]),
    ...(options.maxLoops === undefined
      ? []
      : [
          `    max_loops: ${String(options.maxLoops)}`,
          "    on_max_loops_exceeded:",
          "      terminal: failed",
        ]),
    ...(options.retry === undefined ? [] : [options.retry]),
    "    target:",
    "      daemon: devbox",
    "      cwd: /workspace/app",
    "    agent:",
    "      provider: codex",
    `    idle_timeout: ${options.idleTimeout ?? "2h"}`,
    '    prompt: "PR ${{ event.pr_number }}"',
    "    on:",
    "      ok:",
    "        terminal: done",
    ...(options.onError === undefined ? [] : [`    ${options.onError}`]),
  ];
  return `version: 2
name: retryable
on:
  - event: manual.run
    next: work
states:
${stepLines.join("\n")}
  escalate:
    kind: gate
    title: "Needs human"
    choices:
      - id: ok
        label: OK
    on:
      ok:
        terminal: done
`;
}

async function createHub(options: {
  readonly retry?: string;
  readonly onError?: string;
  readonly limits?: string;
  readonly maxLoops?: number;
  readonly idleTimeout?: string;
}) {
  const fx = await createWorkflowV2Fixture();
  const saved = await fx.triggerStore.save({ yaml: retryWorkflowYaml(options), userId: fx.userId });
  const world = { now: START, daemonOnline: true };
  const clock = { now: () => world.now.getTime(), schedule: () => () => {} };
  const connection = fakeDaemonConnection();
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

  const stepsOf = async (pr: number) =>
    fx.database.listWorkflowStepRunsForTriggerRun(runIds.get(pr)!);

  const activeStepOf = async (pr: number) => {
    const steps = await stepsOf(pr);
    return steps.find((step) => step.status === "running");
  };

  return {
    fx,
    world,
    v2Engine,
    launched,
    runId: (pr: number) => runIds.get(pr)!,
    stepsOf,
    advanceTo: async (msAfterStart: number) => {
      world.now = new Date(START.getTime() + msAfterStart);
      await v2Engine.processAvailable();
    },
    async run(pr: number) {
      const accepted = await fx.database.persistManualEvent({
        organizationId: fx.organizationId,
        projectId: saved.trigger.runtimeProjectId,
        deliveryId: `retry-${randomUUID()}`,
        source: "manual.run",
        payload: { trigger: "retryable", pr_number: pr },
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
    async finish(pr: number, status: "succeeded" | "failed", reason?: string) {
      const step = await activeStepOf(pr);
      assert.ok(step?.agentExecutionId, `expected running agent step for PR ${String(pr)}`);
      await fx.database.completeWorkflowAgentExecution({
        executionId: step.agentExecutionId,
        executionStatus: status,
        stepStatus: status,
        result: status === "failed" ? { status: "failed", reason } : { output: {} },
        ...(status === "failed" && reason !== undefined ? { failureReason: reason } : {}),
        stepOutput: {},
        observedAt: world.now,
      });
      await v2Engine.processAvailable();
    },
    async status(pr: number) {
      const run = await fx.database.findTriggerRunById(runIds.get(pr)!);
      return run?.outcome === "accepted" ? run.status : undefined;
    },
    async currentState(pr: number) {
      const run = await fx.database.findTriggerRunById(runIds.get(pr)!);
      return run?.outcome === "accepted" ? run.currentState : undefined;
    },
    async loopCounts(pr: number) {
      const run = await fx.database.findTriggerRunById(runIds.get(pr)!);
      return run?.outcome === "accepted" ? run.loopCounts : undefined;
    },
    async endReason(pr: number) {
      const run = await fx.database.findTriggerRunById(runIds.get(pr)!);
      return run?.outcome === "accepted" ? run.failureReason : undefined;
    },
    async parkedWait(pr: number) {
      const waits = await fx.database.workflows.listSuspendedWaits("pending", {
        includePaused: true,
      });
      return waits.find((entry) => entry.runId === runIds.get(pr))?.wait;
    },
    close: async () => {
      await daemonModule.lifecycle.stop();
      await fx.close();
    },
  };
}

describe("v2 workflow step retry", () => {
  it("frees the concurrency slot while backing off, parks attempt 2 with no start or leases, wakes after wakeAt, and succeeds", async () => {
    const hub = await createHub({
      limits: "concurrency: 1",
      retry: ["    retry:", "      max: 2", "      backoff: 30s", "      strategy: fixed"].join(
        "\n",
      ),
    });
    try {
      await hub.run(1);
      await hub.run(2);
      assert.deepEqual(hub.launched, ["PR 1"]);
      const pr2Wait = await hub.parkedWait(2);
      assert.equal(
        pr2Wait?.kind === "pending" ? pr2Wait.reason : undefined,
        "step_concurrency_limit",
      );

      // Transient failure frees the concurrency slot for PR 2 while PR 1 sleeps through backoff.
      await hub.finish(1, "failed", "agent_interrupted");
      assert.deepEqual(hub.launched, ["PR 1", "PR 2"]);

      const pr1StepsAfterFail = await hub.stepsOf(1);
      assert.deepEqual(
        pr1StepsAfterFail.map((step) => ({
          attempt: step.attempt,
          status: step.status,
          startedAt: step.startedAt,
          leases: step.activeLeases.length,
        })),
        [
          { attempt: 1, status: "failed", startedAt: START, leases: 0 },
          { attempt: 2, status: "waiting", startedAt: null, leases: 0 },
        ],
      );
      const pr1Wait = await hub.parkedWait(1);
      assert.deepEqual(pr1Wait, {
        kind: "pending",
        reason: "step_retry_backoff",
        wakeAt: new Date(START.getTime() + 30 * SECOND_MS),
      });

      // Finish PR 2 before PR 1's backoff expires: PR 1 must not start early.
      await hub.advanceTo(15 * SECOND_MS);
      await hub.finish(2, "succeeded");
      assert.equal(await hub.status(2), "succeeded");
      assert.deepEqual(hub.launched, ["PR 1", "PR 2"]);

      // Still waiting 1ms before wakeAt.
      await hub.advanceTo(30 * SECOND_MS - 1);
      assert.deepEqual(hub.launched, ["PR 1", "PR 2"]);

      // Wakes at wakeAt and succeeds on attempt 2.
      await hub.advanceTo(30 * SECOND_MS);
      assert.deepEqual(hub.launched, ["PR 1", "PR 2", "PR 1"]);
      await hub.finish(1, "succeeded");
      assert.equal(await hub.status(1), "succeeded");
    } finally {
      await hub.close();
    }
  });

  it("retries step_idle_timeout after backoff and succeeds", async () => {
    const hub = await createHub({
      idleTimeout: "1m",
      retry: ["    retry:", "      max: 1", "      backoff: 30s"].join("\n"),
    });
    try {
      await hub.run(1);
      assert.deepEqual(hub.launched, ["PR 1"]);

      await hub.advanceTo(MINUTE_MS);
      const wait = await hub.parkedWait(1);
      assert.deepEqual(wait, {
        kind: "pending",
        reason: "step_retry_backoff",
        wakeAt: new Date(START.getTime() + 90 * SECOND_MS),
      });
      const [attempt1] = await hub.stepsOf(1);
      assert.equal(attempt1?.failureReason, "step_idle_timeout");

      await hub.advanceTo(90 * SECOND_MS);
      assert.deepEqual(hub.launched, ["PR 1", "PR 1"]);
      await hub.finish(1, "succeeded");
      assert.equal(await hub.status(1), "succeeded");
    } finally {
      await hub.close();
    }
  });

  it("re-parks a due retry on step_concurrency_limit and step_pace_limit until room opens", async () => {
    // Concurrency case.
    const concurrencyHub = await createHub({
      limits: "concurrency: 1",
      retry: ["    retry:", "      max: 1", "      backoff: 10s", "      strategy: fixed"].join(
        "\n",
      ),
    });
    try {
      await concurrencyHub.run(1);
      await concurrencyHub.run(2);
      await concurrencyHub.finish(1, "failed", "agent_interrupted");
      assert.deepEqual(concurrencyHub.launched, ["PR 1", "PR 2"]);

      // PR 1's backoff expires while PR 2 still holds the concurrency slot.
      await concurrencyHub.advanceTo(10 * SECOND_MS);
      assert.deepEqual(concurrencyHub.launched, ["PR 1", "PR 2"]);
      const reparked = await concurrencyHub.parkedWait(1);
      assert.equal(
        reparked?.kind === "pending" ? reparked.reason : undefined,
        "step_concurrency_limit",
      );

      // Once PR 2 finishes, PR 1 is admitted and completes.
      await concurrencyHub.finish(2, "succeeded");
      assert.deepEqual(concurrencyHub.launched, ["PR 1", "PR 2", "PR 1"]);
      await concurrencyHub.finish(1, "succeeded");
      assert.equal(await concurrencyHub.status(1), "succeeded");
    } finally {
      await concurrencyHub.close();
    }

    // Pace case.
    const paceHub = await createHub({
      limits: 'pace: "1 / 1h"',
      retry: ["    retry:", "      max: 1", "      backoff: 10s", "      strategy: fixed"].join(
        "\n",
      ),
    });
    try {
      await paceHub.run(1);
      await paceHub.finish(1, "failed", "agent_interrupted");
      await paceHub.advanceTo(10 * SECOND_MS);
      assert.deepEqual(paceHub.launched, ["PR 1"]);
      const reparked = await paceHub.parkedWait(1);
      assert.equal(reparked?.kind === "pending" ? reparked.reason : undefined, "step_pace_limit");

      await paceHub.advanceTo(HOUR_MS);
      assert.deepEqual(paceHub.launched, ["PR 1", "PR 1"]);
      await paceHub.finish(1, "succeeded");
      assert.equal(await paceHub.status(1), "succeeded");
    } finally {
      await paceHub.close();
    }
  });

  it("wakes only target_unavailable waits on daemonConnected, never retry backoff, concurrency limit, or lease waits", async () => {
    const hub = await createHub({
      limits: "concurrency: 1",
      retry: ["    retry:", "      max: 1", "      backoff: 5m"].join("\n"),
    });
    try {
      // PR 1: target_unavailable (daemon offline before canStart).
      hub.world.daemonOnline = false;
      await hub.run(1);
      const pr1Wait = await hub.parkedWait(1);
      assert.equal(pr1Wait?.kind === "pending" ? pr1Wait.reason : undefined, "target_unavailable");

      // PR 2: step_retry_backoff (failed transiently).
      hub.world.daemonOnline = true;
      await hub.run(2);
      await hub.finish(2, "failed", "agent_interrupted");
      const pr2Wait = await hub.parkedWait(2);
      assert.equal(pr2Wait?.kind === "pending" ? pr2Wait.reason : undefined, "step_retry_backoff");

      // PR 3 running, PR 4 held on step_concurrency_limit.
      await hub.run(3);
      await hub.run(4);
      const pr4Wait = await hub.parkedWait(4);
      assert.equal(
        pr4Wait?.kind === "pending" ? pr4Wait.reason : undefined,
        "step_concurrency_limit",
      );

      // PR 5: lease_revocation_failed (simulated directly on a parked attempt).
      const store = hub.fx.database.workflowStore({
        organizationId: hub.fx.organizationId,
        projectId: (await hub.fx.database.findTriggerRunById(hub.runId(1)))!.projectId,
        configurationRevisionId: (await hub.fx.database.findTriggerRunById(hub.runId(1)))!
          .configurationRevisionId,
      });
      const leaseWaitRun = await store.acceptRun({
        workflowId: "retryable",
        initialState: "work",
        subjectData: {},
        onConflict: "ignore",
        inputs: {},
        now: hub.world.now,
      });
      assert.equal(leaseWaitRun.action, "started");
      await store.beginStepAttempt({
        runId: leaseWaitRun.run.id,
        stepId: "work",
        incrementLoop: true,
        park: {
          kind: "pending",
          reason: "lease_revocation_failed",
          wakeAt: new Date(START.getTime() + 5 * MINUTE_MS),
        },
        now: hub.world.now,
      });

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

  it("never wakes step_pace_limit waits on daemonConnected", async () => {
    const hub = await createHub({
      limits: 'pace: "1 / 1h"',
    });
    try {
      // PR 1 consumes the pace window; PR 2 waits on step_pace_limit.
      await hub.run(1);
      await hub.run(2);
      const paceWait = await hub.parkedWait(2);
      assert.equal(paceWait?.kind === "pending" ? paceWait.reason : undefined, "step_pace_limit");

      await hub.v2Engine.daemonConnected();

      const woken = await hub.fx.database.claimV2WorkflowWakeup(hub.world.now, MINUTE_MS, [
        hub.fx.daemonId,
      ]);
      assert.equal(woken, undefined);
    } finally {
      await hub.close();
    }
  });

  it("fails immediately with zero retries on EntitlementDenied", async () => {
    const hub = await createHub({
      retry: ["    retry:", "      max: 3", "      backoff: 0s"].join("\n"),
    });
    try {
      await hub.fx.database.stampOrganizationEntitlements({
        organizationId: hub.fx.organizationId,
        granted: {
          ...UNLIMITED_TEMPLATE,
          meters: { "executions.monthly": { limit: 0 } },
        },
        planId: null,
        planVersion: "test",
        source: "provisioning",
        actor: null,
        reason: "test zero executions",
      });

      await hub.run(1);
      assert.equal(await hub.status(1), "failed");
      assert.equal(hub.launched.length, 0);
      const steps = await hub.stepsOf(1);
      assert.equal(steps.length, 1);
      assert.equal(steps[0]?.status, "failed");
      const denial = decodeEntitlementDenialFailureReason((await hub.endReason(1)) ?? null);
      assert.equal(denial?.error, "entitlement_denied");
      assert.equal(denial?.entitlement, "executions.monthly");
    } finally {
      await hub.close();
    }
  });

  it("exhausts retries without consuming max_loops, routes through on_error when set, and fails when omitted", async () => {
    // With on_error -> escalate gate.
    const withOnError = await createHub({
      maxLoops: 1,
      retry: [
        "    retry:",
        "      max: 2",
        "      backoff: 10s",
        "      strategy: exponential",
      ].join("\n"),
      onError: "on_error:\n      next: escalate",
    });
    try {
      await withOnError.run(1);
      // Attempt 1 fails -> backoff 10s.
      await withOnError.finish(1, "failed", "agent_interrupted");
      assert.deepEqual(withOnError.launched, ["PR 1"]);
      assert.deepEqual(await withOnError.parkedWait(1), {
        kind: "pending",
        reason: "step_retry_backoff",
        wakeAt: new Date(START.getTime() + 10 * SECOND_MS),
      });

      // Attempt 2 fails -> exponential backoff 20s.
      await withOnError.advanceTo(10 * SECOND_MS);
      await withOnError.finish(1, "failed", "agent_interrupted");
      assert.deepEqual(withOnError.launched, ["PR 1", "PR 1"]);
      assert.deepEqual(await withOnError.parkedWait(1), {
        kind: "pending",
        reason: "step_retry_backoff",
        wakeAt: new Date(START.getTime() + 30 * SECOND_MS),
      });

      // Attempt 3 fails -> retries exhausted -> follows on_error to escalate gate.
      await withOnError.advanceTo(30 * SECOND_MS);
      await withOnError.finish(1, "failed", "agent_interrupted");
      assert.deepEqual(withOnError.launched, ["PR 1", "PR 1", "PR 1"]);
      assert.equal(await withOnError.status(1), "waiting");
      assert.equal(await withOnError.currentState(1), "escalate");
      assert.deepEqual(await withOnError.loopCounts(1), { work: 1, escalate: 1 });
      const steps = await withOnError.stepsOf(1);
      assert.deepEqual(
        steps
          .filter((step) => step.stepId === "work")
          .map((step) => ({ attempt: step.attempt, status: step.status })),
        [
          { attempt: 1, status: "failed" },
          { attempt: 2, status: "failed" },
          { attempt: 3, status: "failed" },
        ],
      );
    } finally {
      await withOnError.close();
    }

    // Without on_error -> fails run after exhausting retries.
    const withoutOnError = await createHub({
      maxLoops: 1,
      retry: ["    retry:", "      max: 1", "      backoff: 10s", "      strategy: fixed"].join(
        "\n",
      ),
    });
    try {
      await withoutOnError.run(1);
      await withoutOnError.finish(1, "failed", "agent_interrupted");
      await withoutOnError.advanceTo(10 * SECOND_MS);
      await withoutOnError.finish(1, "failed", "agent_interrupted");
      assert.deepEqual(withoutOnError.launched, ["PR 1", "PR 1"]);
      assert.equal(await withoutOnError.status(1), "failed");
      assert.equal(await withoutOnError.endReason(1), "agent_interrupted");
      assert.deepEqual(await withoutOnError.loopCounts(1), { work: 1 });
    } finally {
      await withoutOnError.close();
    }
  });

  it("gives a guarded on_error self-loop a fresh retry budget on each visit", async () => {
    const hub = await createHub({
      maxLoops: 2,
      retry: ["    retry:", "      max: 1", "      backoff: 0s"].join("\n"),
      onError: "on_error:\n      next: work",
    });
    try {
      await hub.run(1);
      // Visit 1: try 1 fails -> retry 1 fails -> on_error loops back to work (visit 2).
      await hub.finish(1, "failed", "agent_interrupted");
      await hub.finish(1, "failed", "agent_interrupted");
      assert.deepEqual(await hub.loopCounts(1), { work: 2 });
      // Visit 2 gets a fresh retry budget: try 1 fails -> retry 1 succeeds.
      await hub.finish(1, "failed", "agent_interrupted");
      await hub.finish(1, "succeeded");
      assert.equal(await hub.status(1), "succeeded");
      assert.deepEqual(hub.launched, ["PR 1", "PR 1", "PR 1", "PR 1"]);
    } finally {
      await hub.close();
    }
  });

  it("claims each due retry once across multiple workers without stealing an active lease", async () => {
    const hub = await createHub({
      retry: ["    retry:", "      max: 1", "      backoff: 30s", "      strategy: fixed"].join(
        "\n",
      ),
    });
    try {
      await hub.run(1);
      await hub.finish(1, "failed", "agent_interrupted");
      const retryWait = await hub.parkedWait(1);
      assert.equal(
        retryWait?.kind === "pending" ? retryWait.reason : undefined,
        "step_retry_backoff",
      );

      // Advance past wakeAt and simulate Worker A already holding a wakeup claim.
      hub.world.now = new Date(START.getTime() + 30 * SECOND_MS);
      await hub.fx.database.wakeWorkflowRun(hub.runId(1), hub.world.now);
      const workerAClaim = await hub.fx.database.claimV2WorkflowWakeup(
        hub.world.now,
        10 * MINUTE_MS,
        [hub.fx.daemonId],
      );
      assert.equal(workerAClaim?.triggerRunId, hub.runId(1));

      // Worker B ticking expired waits nudges the due retry, which must NOT steal Worker A's lease.
      await hub.v2Engine.processAvailable();
      assert.deepEqual(hub.launched, ["PR 1"]);

      // Once Worker A's lease expires, the retry is claimed once and launched once.
      await hub.advanceTo(10 * MINUTE_MS + 30 * SECOND_MS);
      assert.deepEqual(hub.launched, ["PR 1", "PR 1"]);
    } finally {
      await hub.close();
    }
  });

  it("preserves future wakeAt when a leased wakeup parks on step_retry_backoff and survives without deletion", async () => {
    const fx = await createWorkflowV2Fixture();
    const saved = await fx.triggerStore.save({
      yaml: retryWorkflowYaml({
        limits: "concurrency: 1",
        retry: ["    retry:", "      max: 1", "      backoff: 60s", "      strategy: fixed"].join(
          "\n",
        ),
      }),
      userId: fx.userId,
    });
    const world = { now: START };
    const connection = fakeDaemonConnection();
    const executionAuthority = authorityWithoutCredentials();
    const daemonModule = createDaemonModule({
      database: fx.database,
      connectionForDaemon: (daemonId) => (daemonId === fx.daemonId ? connection : undefined),
      executionAuthority,
      publicBaseUrl: "https://hub.test",
      completionTokenSecret: "test-completion-secret",
      providers: [],
      test: { deadlineClock: { now: () => world.now.getTime(), schedule: () => () => {} } },
    });

    // Simulate a worker crash right before deleting the wakeup row on the retry-park turn.
    let dropDeleteForRunId: string | undefined;
    const crashOnceDatabase: typeof fx.database = new Proxy(fx.database, {
      get(target, prop, receiver): unknown {
        if (prop === "deleteWorkflowWakeup") {
          return async (triggerRunId: string) => {
            if (triggerRunId === dropDeleteForRunId) {
              dropDeleteForRunId = undefined;
              throw new Error("simulated crash before deleteWorkflowWakeup");
            }
            return target.deleteWorkflowWakeup(triggerRunId);
          };
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        if (typeof value !== "function") return value;
        return (...args: unknown[]): unknown => Reflect.apply(value, target, args);
      },
    });

    const { handler, v2Engine } = createDispatcherWithEngine({
      database: crashOnceDatabase,
      entitlements: fx.entitlements,
      executionAuthority,
      dispatchableDaemonIds: () => [fx.daemonId],
      now: () => world.now,
      leaseMs: 30 * SECOND_MS,
      dispatchLaunchMachineIntent: (intent, secrets) =>
        daemonModule.lifecycle.handoffLaunchMachineIntent(intent, secrets),
      onCancelExecution: async (execution) => {
        await daemonModule.lifecycle.recoverWorkflowDeadlineExecutions([execution.id]);
      },
    });
    try {
      const enqueueAndRun = async (pr: number) => {
        const accepted = await fx.database.persistManualEvent({
          organizationId: fx.organizationId,
          projectId: saved.trigger.runtimeProjectId,
          deliveryId: `retry-wakeup-${randomUUID()}`,
          source: "manual.run",
          payload: { trigger: "retryable", pr_number: pr },
          receivedAt: world.now,
        });
        assert.equal(accepted.status, "accepted");
        await handler(accepted.event);
        await v2Engine.processAvailable();
        const [run] = await fx.database.findTriggerRunsByProviderEventReceiptId(
          accepted.event.providerEventReceiptId,
        );
        return run!.id;
      };

      const run1Id = await enqueueAndRun(1);
      const run2Id = await enqueueAndRun(2);
      const [step1] = await fx.database.listWorkflowStepRunsForTriggerRun(run1Id);
      assert.ok(step1?.agentExecutionId);

      // Fail run 1 transiently: parks step_retry_backoff for START + 60s and immediately wakes run 2.
      dropDeleteForRunId = run1Id;
      await fx.database.completeWorkflowAgentExecution({
        executionId: step1.agentExecutionId,
        executionStatus: "failed",
        stepStatus: "failed",
        result: { status: "failed", reason: "agent_interrupted" },
        failureReason: "agent_interrupted",
        stepOutput: {},
        observedAt: world.now,
      });
      await v2Engine.processAvailable();

      // Run 2 was woken immediately (wakeNextInLine) and launched right away.
      const run2Steps = await fx.database.listWorkflowStepRunsForTriggerRun(run2Id);
      assert.equal(
        run2Steps.some((step) => step.status === "running"),
        true,
      );

      // Run 1's surviving wakeup row must hold the future wakeAt (START + 60s), not stale START.
      const expectedWakeAt = new Date(START.getTime() + 60 * SECOND_MS);
      const rows = await fx.runtime.query<{
        available_at: Date;
        lease_expires_at: Date | null;
      }>(`select available_at, lease_expires_at from workflow_wakeups where trigger_run_id = $1`, [
        run1Id,
      ]);
      assert.equal(rows.rows.length, 1);
      assert.equal(rows.rows[0]!.available_at.getTime(), expectedWakeAt.getTime());
      assert.ok(rows.rows[0]!.lease_expires_at !== null);

      // After the 30s lease expires (still 30s before wakeAt), no worker may claim run 1 early.
      const earlyClaim = await fx.database.claimV2WorkflowWakeup(
        new Date(START.getTime() + 30 * SECOND_MS),
        30 * SECOND_MS,
        [fx.daemonId],
      );
      assert.equal(earlyClaim, undefined);

      // At wakeAt (START + 60s), run 1 becomes claimable right on schedule.
      const dueClaim = await fx.database.claimV2WorkflowWakeup(expectedWakeAt, 30 * SECOND_MS, [
        fx.daemonId,
      ]);
      assert.equal(dueClaim?.triggerRunId, run1Id);
    } finally {
      await daemonModule.lifecycle.stop();
      await fx.close();
    }
  });

  it("evaluates steps.<id>.attempts identically in downstream prompt and worktree expressions after a retry", async () => {
    const fx = await createWorkflowV2Fixture();
    const yaml = `version: 2
name: retryable
on:
  - event: manual.run
    next: build
states:
  build:
    kind: agent
    retry:
      max: 1
      backoff: 0s
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "build"
    on:
      ok:
        next: deploy
  deploy:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
      worktree:
        mode: checkout-branch
        branch: "release-\${{ steps.build.attempts }}"
    agent:
      provider: codex
    prompt: "release-\${{ steps.build.attempts }}"
    on:
      ok:
        terminal: done
`;
    const saved = await fx.triggerStore.save({ yaml, userId: fx.userId });
    const launchedIntents: LaunchMachineIntent[] = [];
    const connection = fakeDaemonConnection();
    const executionAuthority = authorityWithoutCredentials();
    const daemonModule = createDaemonModule({
      database: fx.database,
      connectionForDaemon: (daemonId) => (daemonId === fx.daemonId ? connection : undefined),
      executionAuthority,
      publicBaseUrl: "https://hub.test",
      completionTokenSecret: "test-completion-secret",
      providers: [],
      test: { deadlineClock: { now: () => START.getTime(), schedule: () => () => {} } },
    });
    const { handler, v2Engine } = createDispatcherWithEngine({
      database: fx.database,
      entitlements: fx.entitlements,
      executionAuthority,
      dispatchableDaemonIds: () => [fx.daemonId],
      now: () => START,
      dispatchLaunchMachineIntent: (intent, secrets) => {
        launchedIntents.push(intent);
        return daemonModule.lifecycle.handoffLaunchMachineIntent(intent, secrets);
      },
      onCancelExecution: async (execution) => {
        await daemonModule.lifecycle.recoverWorkflowDeadlineExecutions([execution.id]);
      },
    });
    try {
      const accepted = await fx.database.persistManualEvent({
        organizationId: fx.organizationId,
        projectId: saved.trigger.runtimeProjectId,
        deliveryId: `retry-expr-${randomUUID()}`,
        source: "manual.run",
        payload: { trigger: "retryable" },
        receivedAt: START,
      });
      assert.equal(accepted.status, "accepted");
      await handler(accepted.event);
      await v2Engine.processAvailable();
      const [run] = await fx.database.findTriggerRunsByProviderEventReceiptId(
        accepted.event.providerEventReceiptId,
      );

      // Fail build attempt 1 -> retries immediately (DB row attempt = 2, logical visit = 1).
      const failBuild = (await fx.database.listWorkflowStepRunsForTriggerRun(run!.id)).find(
        (s) => s.status === "running",
      )!;
      await fx.database.completeWorkflowAgentExecution({
        executionId: failBuild.agentExecutionId!,
        executionStatus: "failed",
        stepStatus: "failed",
        result: { status: "failed", reason: "agent_interrupted" },
        failureReason: "agent_interrupted",
        stepOutput: {},
        observedAt: START,
      });
      await v2Engine.processAvailable();

      // Succeed build on retry -> triggers downstream deploy step.
      const retryBuild = (await fx.database.listWorkflowStepRunsForTriggerRun(run!.id)).find(
        (s) => s.status === "running",
      )!;
      assert.equal(retryBuild.attempt, 2);
      await fx.database.completeWorkflowAgentExecution({
        executionId: retryBuild.agentExecutionId!,
        executionStatus: "succeeded",
        stepStatus: "succeeded",
        result: { output: {} },
        stepOutput: {},
        observedAt: START,
      });
      await v2Engine.processAvailable();

      const deployIntent = launchedIntents.find((intent) => intent.prompt.startsWith("release-"));
      assert.ok(deployIntent, "expected downstream deploy launch intent");
      assert.equal(deployIntent.prompt, "release-1");
      assert.deepEqual(deployIntent.environment.worktree, {
        mode: "checkout-branch",
        branch: "release-1",
      });
    } finally {
      await daemonModule.lifecycle.stop();
      await fx.close();
    }
  });
});
