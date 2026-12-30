import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "vitest";
import { createDaemonModule } from "../daemons/index.js";
import { createDispatcherWithEngine } from "../dispatcher/index.js";
import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";
import { UNLIMITED_TEMPLATE } from "../entitlements/catalog.js";
import { decodeEntitlementDenialFailureReason } from "../entitlements/denial.js";
import { createExecutionAuthority } from "../execution-authority/index.js";
import {
  createGitHubWorkflowIntegration,
  createOctokitGitHubWorkflowApiClient,
} from "../integrations/github/index.js";
import { authorityWithoutCredentials, fakeDaemonConnection } from "../test-utils/fake-daemon.js";
import { connectGitHub, createWorkflowV2Fixture } from "../test-utils/workflow-v2-fixture.js";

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
  readonly githubAuth?: boolean;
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
    ...(options.githubAuth === true
      ? [
          "    auth:",
          "      github:",
          "        connection: getpaseo",
          "        repositories: [getpaseo/paseo]",
          "        permissions:",
          "          contents: write",
        ]
      : []),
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
  manual.run: {}
initial: work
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
  readonly githubAuth?: boolean;
}) {
  const fx = await createWorkflowV2Fixture();
  if (options.githubAuth === true) {
    await connectGitHub(fx);
  }
  const saved = await fx.triggerStore.save({ yaml: retryWorkflowYaml(options), userId: fx.userId });
  const world = { now: START, daemonOnline: true, dropDaemonOnMint: false };
  const clock = { now: () => world.now.getTime(), schedule: () => () => {} };
  const connection = fakeDaemonConnection();
  const launched: string[] = [];
  const executionAuthority =
    options.githubAuth === true
      ? createExecutionAuthority({
          database: fx.database,
          connectionsForProject: () => () => {
            throw new Error("unexpected connection lookup");
          },
          githubAuthority: {
            mint: async () => {
              if (world.dropDaemonOnMint) {
                world.dropDaemonOnMint = false;
                world.daemonOnline = false;
              }
              return {
                token: `ghs_test_${randomUUID()}`,
                expiresAt: world.now.getTime() + HOUR_MS,
                botUserId: 7,
                botLogin: "hub-app[bot]",
              };
            },
            revoke: async () => {},
          },
          clock,
          isExecutionActive: async (executionId) => {
            const execution = await fx.database.findAgentExecutionById(executionId);
            return execution?.status === "spawning" || execution?.status === "running";
          },
        })
      : authorityWithoutCredentials();
  const integrations =
    options.githubAuth === true
      ? [
          createGitHubWorkflowIntegration({
            client: createOctokitGitHubWorkflowApiClient({
              appAuth: { createInstallationOctokit: () => Promise.reject(new Error("unused")) },
            }),
            credentials: executionAuthority,
          }),
        ]
      : undefined;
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
    ...(integrations === undefined ? {} : { integrations }),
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
      if (options.githubAuth === true) {
        await executionAuthority.stop();
      }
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

  it("wakes only daemon-unavailability waits on daemonConnected, never retry backoff, limit, or lease waits", async () => {
    const hub = await createHub({
      limits: "concurrency: 1",
      retry: ["    retry:", "      max: 1", "      backoff: 5m"].join("\n"),
      githubAuth: true,
    });
    const paceHub = await createHub({
      limits: 'pace: "1 / 1h"',
      retry: ["    retry:", "      max: 1", "      backoff: 5m"].join("\n"),
    });
    try {
      // PR 1: target_unavailable (daemon offline before canStart).
      hub.world.daemonOnline = false;
      await hub.run(1);
      const pr1Wait = await hub.parkedWait(1);
      assert.equal(pr1Wait?.kind === "pending" ? pr1Wait.reason : undefined, "target_unavailable");

      // PR 2: daemon_unavailable (daemon disconnects mid-launch between canStart and start).
      hub.world.daemonOnline = true;
      hub.world.dropDaemonOnMint = true;
      await hub.run(2);
      const pr2Wait = await hub.parkedWait(2);
      assert.deepEqual(pr2Wait, {
        kind: "pending",
        reason: "daemon_unavailable",
        wakeAt: new Date(START.getTime() + 30 * SECOND_MS),
      });

      // PR 3: step_retry_backoff (failed transiently).
      hub.world.daemonOnline = true;
      await hub.run(3);
      await hub.finish(3, "failed", "agent_interrupted");
      const pr3Wait = await hub.parkedWait(3);
      assert.equal(pr3Wait?.kind === "pending" ? pr3Wait.reason : undefined, "step_retry_backoff");

      // PR 4 running, PR 5 held on step_concurrency_limit.
      await hub.run(4);
      await hub.run(5);
      const pr5Wait = await hub.parkedWait(5);
      assert.equal(
        pr5Wait?.kind === "pending" ? pr5Wait.reason : undefined,
        "step_concurrency_limit",
      );

      // PR 6: lease_revocation_failed (simulated directly on a parked attempt).
      const store = hub.fx.database.workflowStore({
        organizationId: hub.fx.organizationId,
        projectId: (await hub.fx.database.findTriggerRunById(hub.runId(1)))!.projectId,
        configurationRevisionId: (await hub.fx.database.findTriggerRunById(hub.runId(1)))!
          .configurationRevisionId,
      });
      const accepted6 = await store.acceptRun({
        workflowId: "retryable",
        initialState: "work",
        subjectData: {},
        onConflict: "ignore",
        inputs: {},
        now: hub.world.now,
      });
      assert.equal(accepted6.action, "started");
      await store.beginStepAttempt({
        runId: accepted6.run.id,
        stepId: "work",
        incrementLoop: true,
        park: {
          kind: "pending",
          reason: "lease_revocation_failed",
          wakeAt: new Date(START.getTime() + 5 * MINUTE_MS),
        },
        now: hub.world.now,
      });

      // Pace hub PR 1 consumes the pace window; PR 2 waits on step_pace_limit.
      await paceHub.run(1);
      await paceHub.run(2);
      const paceWait = await paceHub.parkedWait(2);
      assert.equal(paceWait?.kind === "pending" ? paceWait.reason : undefined, "step_pace_limit");

      await hub.v2Engine.daemonConnected();
      await paceHub.v2Engine.daemonConnected();

      const woken: string[] = [];
      for (;;) {
        const wakeup = await hub.fx.database.claimV2WorkflowWakeup(hub.world.now, MINUTE_MS, [
          hub.fx.daemonId,
        ]);
        if (wakeup === undefined) break;
        woken.push(wakeup.triggerRunId);
      }
      assert.deepEqual(woken.sort(), [hub.runId(1), hub.runId(2)].sort());

      const paceWoken = await paceHub.fx.database.claimV2WorkflowWakeup(
        paceHub.world.now,
        MINUTE_MS,
        [paceHub.fx.daemonId],
      );
      assert.equal(paceWoken, undefined);
    } finally {
      await paceHub.close();
      await hub.close();
    }
  });

  it("wakes and launches a mid-launch daemon_unavailable wait immediately on daemonConnected", async () => {
    const hub = await createHub({ githubAuth: true });
    try {
      hub.world.dropDaemonOnMint = true;
      await hub.run(1);
      assert.deepEqual(hub.launched, []);
      assert.deepEqual(await hub.parkedWait(1), {
        kind: "pending",
        reason: "daemon_unavailable",
        wakeAt: new Date(START.getTime() + 30 * SECOND_MS),
      });

      hub.world.daemonOnline = true;
      await hub.v2Engine.daemonConnected();
      await hub.v2Engine.processAvailable();

      assert.deepEqual(hub.launched, ["PR 1"]);
      assert.equal(await hub.status(1), "running");
      assert.equal(await hub.parkedWait(1), undefined);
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

  it("evaluates steps.<id>.attempts identically in downstream prompt and worktree expressions after a retry", async () => {
    const fx = await createWorkflowV2Fixture();
    const yaml = `version: 2
name: retryable
on:
  manual.run: {}
initial: build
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
