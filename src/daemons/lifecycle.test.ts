import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";
import { DaemonResponseLostError } from "./protocol.js";
import type { AgentConnection, AgentEvent } from "./agents/index.js";
import assert from "node:assert/strict";
import { describe, it, vi } from "vitest";
import { deriveAgentExecutionCompletionToken } from "../agent-executions/completion-token.js";
import { createMemoryDatabase } from "../db/memory.js";
import type { DaemonEvent, DaemonConnection } from "./protocol.js";
import {
  AgentExecutionCompletionFailure,
  createDaemonDispatchLifecycle,
  DaemonDispatchFailure,
  executionWorkspaceTitle,
  type DaemonDispatchLifecycle,
  type ExecutionDeadlineClock,
} from "./lifecycle.js";
import { OutputExecutorRegistry, replyOutputTool } from "../execution-capabilities/outputs.js";
import { createDurableWorkflowHandler } from "../workflows/engine.js";
import type { TriggerProvider } from "../triggers/index.js";
import { createUnlimitedEntitlementsService } from "../entitlements/test-utils.js";
import type { AgentExecutionRecord, DaemonRecord } from "../db/types.js";
import { createLogger, serializeError } from "../logger.js";
import { MAX_EXPLICIT_AGENT_TITLE_CHARS } from "@getpaseo/protocol/agent-title-limits";
import { assertOneFailure, FailureLogStream } from "../test-utils/failure-logs.js";
import {
  createActiveProjectConfiguration,
  TEST_DAEMON_ID,
  TEST_DAEMON_SLUG,
} from "../test-utils/project-configuration.js";

const DAEMON_ID = "daemon-ack-test";
const AGENT_ID = "agent-ack-test";
const EXECUTION_ID = "00000000-0000-4000-8000-000000000001";
const ACKNOWLEDGED_AT = new Date("2026-01-01T00:00:01.000Z");

describe("execution workspace title", () => {
  const executionId = "e6a296d1-1f0c-4c4e-9b2a-000000000000";

  it("defaults to the trigger name and the execution prefix", () => {
    assert.equal(
      executionWorkspaceTitle({ triggerName: "paseo-pr-triage" }, executionId),
      "Hub · paseo-pr-triage · e6a296d1",
    );
  });

  it("prefers an authored title, trimmed and clamped to the daemon limit", () => {
    assert.equal(
      executionWorkspaceTitle(
        { triggerName: "intake", title: "  Intake · e6a296d1  " },
        executionId,
      ),
      "Intake · e6a296d1",
    );
    assert.equal(
      executionWorkspaceTitle(
        { triggerName: "intake", title: `${"x".repeat(MAX_EXPLICIT_AGENT_TITLE_CHARS)} tail` },
        executionId,
      ),
      "x".repeat(MAX_EXPLICIT_AGENT_TITLE_CHARS),
    );
    assert.equal(
      executionWorkspaceTitle({ triggerName: "intake", title: "   " }, executionId),
      "Hub · intake · e6a296d1",
    );
  });
});

describe("durable Hub action acknowledgement state", () => {
  it("keeps the classified dispatch code in redacted error logs", () => {
    const diagnostic = serializeError(
      new DaemonDispatchFailure("github_authority_unavailable", {
        cause: Object.assign(new Error("credential detail must not be logged"), {
          code: "github_authority_unavailable",
        }),
      }),
    );

    assert.equal(diagnostic["code"], "github_authority_unavailable");
    const cause = diagnostic["cause"];
    assert.ok(typeof cause === "object" && cause !== null);
    assert.equal(Reflect.get(cause, "code"), "github_authority_unavailable");
    assert.equal(JSON.stringify(diagnostic).includes("credential detail"), false);
  });

  it.each(["spawning", "running"] as const)(
    "recovers %s delivery and observation when reconnects overlap after creation",
    async (status) => {
      const database = createMemoryDatabase();
      const daemon = daemonRecord();
      const intent: LaunchMachineIntent = {
        kind: "launch_machine",
        organizationId: "org-reconnect",
        projectId: "project-reconnect",
        triggerRunId: "run-reconnect",
        triggerName: "reconnect",
        environmentName: "runner",
        environment: {
          kind: "daemon",
          daemonId: daemon.id,
          authoredSlug: daemon.slug,
          cwd: "/repo",
        },
        agent: { provider: "codex" },
        prompt: "Full prompt ".repeat(100),
        allowOutputs: [],
        autoArchive: false,
        background: false,
        triggerContext: {},
        outputContext: {},
        configurationRevisionId: "revision-reconnect",
        hubConfig: {},
      };
      await database.insertAgentExecution({
        id: EXECUTION_ID,
        organizationId: intent.organizationId,
        projectId: intent.projectId,
        machineId: null,
        daemonId: daemon.id,
        triggerContext: {},
        outputContext: {},
        configurationRevisionId: intent.configurationRevisionId,
        launchIntent: intent,
      });
      if (status === "running") await database.transitionAgentExecution(EXECUTION_ID, "running");
      let started!: () => void;
      const sending = new Promise<void>((resolve) => {
        started = resolve;
      });
      let loseResponse!: (error: Error) => void;
      const response = new Promise<void>((_resolve, reject) => {
        loseResponse = reject;
      });
      const deliveries = new Map<string, string>();
      let creates = 0;
      let currentSends = 0;
      let subscriptions = 0;
      const agent = { id: AGENT_ID, workspaceId: "workspace-reconnect", status: "idle" as const };
      const agents: AgentConnection = {
        create: async () => {
          creates++;
          return agent;
        },
        get: async () => agent,
        restore: async () => true,
        control: async () => {},
        watch: async () => {
          subscriptions++;
          return () => {
            subscriptions--;
          };
        },
        send: async (_agentId, messageId, text) => {
          deliveries.set(messageId, text);
          started();
          await response;
        },
      };
      let connection: DaemonConnection = {
        agents,
        getProviderSnapshot: async () => {
          throw new Error("Provider catalog is not used");
        },
        refreshProviderSnapshot: async () => {},
        listProjects: async () => [],
        validateAgentConfiguration: async () => ({ valid: true }),
      };
      const lifecycle = createDaemonDispatchLifecycle({
        database,
        connectionForDaemon: () => connection,
        publicBaseUrl: "https://hub.test",
        completionTokenSecret: "test-secret",
      });
      try {
        const original = lifecycle.recoverDaemon(daemon);
        await sending;
        connection = {
          ...connection,
          agents: {
            ...agents,
            send: async (_agentId, messageId, text) => {
              currentSends++;
              assert.equal(deliveries.get(messageId), text);
              deliveries.set(messageId, text);
            },
          },
        };
        const replacement = lifecycle.recoverDaemon(daemon);
        loseResponse(new DaemonResponseLostError());
        await Promise.all([original, replacement]);
        assert.equal(currentSends, 1);
        assert.equal(creates, 1);
        assert.deepEqual([...deliveries], [[EXECUTION_ID, intent.prompt]]);
        assert.equal((await database.findAgentExecutionById(EXECUTION_ID))?.status, "running");
        assert.equal(lifecycle.activeExecutionObservationCount(), 1);
        assert.equal(subscriptions, 1);
      } finally {
        await lifecycle.stop();
      }
      assert.equal(subscriptions, 0);
    },
  );

  it("redrives a durable dispatch whose response is lost while the daemon stays connected", async () => {
    const organizationId = "org-lost-response";
    const database = createMemoryDatabase({ organizationIds: [organizationId] });
    await database.issueEnrollmentToken({
      id: "enrollment-lost-response",
      verifier: "verifier-lost-response",
      organizationId,
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
      consumedAt: null,
    });
    await database.enrollDaemon({
      tokenVerifier: "verifier-lost-response",
      daemonId: TEST_DAEMON_ID,
      idempotencyKey: "runner-lost-response",
      serverId: "server-lost-response",
      daemonPublicKey: "public-key",
      credentialVerifier: "credential-verifier",
      permissions: ["hub.execute"],
      now: new Date("2026-01-01T00:00:00.000Z"),
    });
    const { project, revision } = await createActiveProjectConfiguration(
      database,
      {
        environments: [{ name: "runner", kind: "daemon", daemon: TEST_DAEMON_SLUG, cwd: "/repo" }],
        triggers: [
          {
            name: "lost-response",
            on: "manual.run",
            max_runtime: "1h",
            steps: [
              {
                id: "only",
                environment: "runner",
                max_runtime: "10m",
                idle_timeout: "1m",
                agent: { provider: "codex" },
                prompt: [{ text: "work" }],
              },
            ],
          },
        ],
      },
      { organizationId },
    );
    const { run } = await database.createAcceptedTriggerRun({
      organizationId,
      projectId: project.id,
      configurationRevisionId: revision.id,
      providerEventReceiptId: "receipt-lost-response",
      configuredTriggerName: "lost-response",
      prompt: "work",
      inputs: {},
      triggerContext: {},
      outputContext: {},
      deadlineAt: new Date("2099-01-01T00:00:00.000Z"),
      stepIds: ["only"],
    });
    // The daemon is slow to answer the first agent read, so the request times out while the
    // WebSocket stays connected. No reconnect follows to recover the dispatch.
    let reads = 0;
    let sends = 0;
    const connection: DaemonConnection = {
      agents: {
        create: async (key) => ({ id: key, workspaceId: "workspace", status: "idle" }),
        get: async (id) => {
          reads++;
          if (reads === 1) throw new DaemonResponseLostError();
          return { id, workspaceId: "workspace", status: "idle" };
        },
        send: async () => {
          sends++;
        },
        control: async () => {},
        restore: async () => false,
        watch: async () => () => {},
      },
      getProviderSnapshot: async () => {
        throw new Error("Provider catalog is not used");
      },
      refreshProviderSnapshot: async () => {},
      listProjects: async () => [],
      validateAgentConfiguration: async () => ({ valid: true }),
    };
    const lifecycle = createDaemonDispatchLifecycle({
      database,
      connectionForDaemon: (daemonId) => (daemonId === TEST_DAEMON_ID ? connection : undefined),
      publicBaseUrl: "https://hub.test",
      completionTokenSecret: "test-secret",
      test: { logger: createLogger(new FailureLogStream()) },
    });
    const engine = createDurableWorkflowHandler({
      database,
      entitlements: createUnlimitedEntitlementsService(),
      providers: [],
      dispatchLaunchMachineIntent: (intent) => lifecycle.handoffLaunchMachineIntent(intent),
    }).engine;
    try {
      await engine.processAvailable();
      const [step] = await database.listWorkflowStepRunsForTriggerRun(run.id);
      assert.ok(step);
      const execution = await settledExecution(() =>
        database.findAgentExecutionByWorkflowStepRunId(step.id),
      );

      assert.deepEqual(
        { status: execution?.status, agent: execution?.agentSessionAction, reads, sends },
        { status: "running", agent: "created", reads: 2, sends: 1 },
      );
    } finally {
      await engine.stop();
      await lifecycle.stop();
    }
  });

  it("logs a daemon execution recovery failure exactly once", async () => {
    const canary = "daemon-lifecycle-secret-4c09";
    const database = createMemoryDatabase();
    const daemon = daemonRecord();
    const executionId = "00000000-0000-4000-8000-0000000000f1";
    await database.insertAgentExecution({
      id: executionId,
      organizationId: "organization-lifecycle-log",
      projectId: "project-lifecycle-log",
      machineId: null,
      daemonId: daemon.id,
      triggerContext: {},
      outputContext: {},
      configurationRevisionId: "revision-lifecycle-log",
    });
    vi.spyOn(database, "findAgentExecutionById").mockRejectedValueOnce(new Error(canary));
    const stream = new FailureLogStream();
    const lifecycle = createDaemonDispatchLifecycle({
      database,
      connectionForDaemon: () => new AcknowledgementConnection(),
      publicBaseUrl: "http://hub.test",
      test: { logger: createLogger(stream) },
    });

    await lifecycle.recoverDaemon(daemon);

    assertOneFailure(stream, {
      operation: "daemon.execution.recover",
      component: "daemons",
      canary,
    });
    await lifecycle.stop();
  });

  it("owns a rejected daemon event without leaking it to the process", async () => {
    const fixture = await acknowledgementFixture();
    await fixture.lifecycle.recoverPendingHubActions(DAEMON_ID);
    vi.spyOn(fixture.database, "recordAgentExecutionHubAcknowledgement").mockRejectedValueOnce(
      new Error("database event write failed"),
    );

    try {
      await fixture.connection.emitObserved(turnCompleted());
      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      await fixture.lifecycle.stop();
    }
  });

  it.each(["archival", "shutdown"] as const)(
    "releases a recovered watch when %s finishes before watch setup returns",
    async (boundary) => {
      const fixture = await acknowledgementFixture();
      const watch = fixture.connection.agents.watch.bind(fixture.connection.agents);
      let previousUnsubscribed = false;
      const watchingAgent = vi
        .spyOn(fixture.connection.agents, "watch")
        .mockImplementationOnce(async (agentId, listener) => {
          const unsubscribe = await watch(agentId, listener);
          return () => {
            previousUnsubscribed = true;
            unsubscribe();
          };
        });
      await fixture.lifecycle.recoverPendingHubActions(DAEMON_ID);
      await fixture.connection.emit(toolCall("finish-call", "hub.finish_execution", "completed"));
      await fixture.connection.emit(turnCompleted());

      let watching!: () => void;
      const watchStarted = new Promise<void>((resolve) => {
        watching = resolve;
      });
      let releaseWatch!: () => void;
      const watchGate = new Promise<void>((resolve) => {
        releaseWatch = resolve;
      });
      let unsubscriptions = 0;
      watchingAgent.mockImplementationOnce(async (agentId, listener) => {
        const unsubscribe = await watch(agentId, listener);
        watching();
        await watchGate;
        return () => {
          unsubscriptions++;
          unsubscribe();
        };
      });
      const recovery = fixture.lifecycle.recoverPendingHubActions(DAEMON_ID);

      try {
        await watchStarted;
        assert.equal(fixture.lifecycle.activeExecutionObservationCount(), 1);
        assert.equal(previousUnsubscribed, false);
        if (boundary === "archival") {
          await fixture.connection.emit(agentIdle());
          assert.deepEqual(fixture.connection.actions, ["archive"]);
          assert.notEqual(
            (await fixture.database.findAgentExecutionById(EXECUTION_ID))?.hubActionCompletedAt,
            null,
          );
        } else {
          await fixture.lifecycle.stop();
        }
        releaseWatch();
        await recovery;

        assert.equal(fixture.lifecycle.activeExecutionObservationCount(), 0);
        assert.equal(previousUnsubscribed, true);
        assert.equal(unsubscriptions, 1);
      } finally {
        releaseWatch();
        await recovery;
        await fixture.lifecycle.stop();
      }
    },
  );

  it("releases recovery ownership when watch setup fails", async () => {
    const fixture = await acknowledgementFixture();
    const error = new Error("watch setup failed");
    vi.spyOn(fixture.connection.agents, "watch").mockRejectedValueOnce(error);

    try {
      await assert.rejects(fixture.lifecycle.recoverPendingHubActions(DAEMON_ID), error);
      assert.equal(fixture.lifecycle.activeExecutionObservationCount(), 0);
    } finally {
      await fixture.lifecycle.stop();
    }
  });

  it("defers workflow-owned terminal provider failure notification to the outbox", async () => {
    const database = createMemoryDatabase();
    let failureHooks = 0;
    const provider: TriggerProvider = {
      name: "test",
      eventNames: ["manual.test"],
      match: () => Promise.resolve([]),
      onAgentExecutionFailed: async () => {
        failureHooks += 1;
      },
    };
    const lifecycle = createDaemonDispatchLifecycle({
      database,
      connectionForDaemon: () => undefined,
      providers: [provider],
    });
    const run = (
      await database.createAcceptedTriggerRun({
        organizationId: "org-workflow-terminal",
        projectId: "project-workflow-terminal",
        configurationRevisionId: "revision-workflow-terminal",
        providerEventReceiptId: "receipt-workflow-terminal",
        configuredTriggerName: "terminal",
        prompt: "raw",
        inputs: {},
        triggerContext: { provider: "test" },
        outputContext: { provider: "test" },
        deadlineAt: new Date("2099-01-01T00:00:00.000Z"),
        stepIds: ["step"],
      })
    ).run;
    const step = (await database.listWorkflowStepRunsForTriggerRun(run.id))[0]!;
    const execution = await database.insertAgentExecution({
      id: "00000000-0000-4000-8000-0000000000dd",
      organizationId: run.organizationId,
      projectId: run.projectId,
      machineId: null,
      daemonId: DAEMON_ID,
      triggerContext: run.triggerContext,
      outputContext: run.outputContext,
      configurationRevisionId: run.configurationRevisionId,
      workflowStepRunId: step.id,
      deadlineAt: new Date("2000-01-01T00:00:00.000Z"),
      idleDeadlineAt: new Date("2000-01-01T00:00:00.000Z"),
    });
    await database.linkWorkflowStepRunExecution(step.id, execution.id);

    await lifecycle.recoverAgentExecutionDeadlines();

    assert.equal(failureHooks, 0);
    const pendingDelivery = await database.findTriggerRunById(run.id);
    assert.equal(pendingDelivery?.status, "failed");
    assert.equal(pendingDelivery?.outcome, "accepted");
    assert.equal(
      pendingDelivery?.outcome === "accepted"
        ? pendingDelivery.terminalNotificationDeliveredAt
        : null,
      null,
    );

    const engine = createDurableWorkflowHandler({
      database,
      entitlements: createUnlimitedEntitlementsService(),
      providers: [],
      onWorkflowRunTerminal: (terminalRun) => lifecycle.notifyWorkflowRunTerminal(terminalRun),
    }).engine;
    await engine.processAvailable();

    const delivered = await database.findTriggerRunById(run.id);
    assert.equal(failureHooks, 1);
    assert.equal(
      delivered?.outcome === "accepted"
        ? delivered.terminalNotificationDeliveredAt !== null
        : false,
      true,
    );
    await lifecycle.stop();
  });

  it("reports the outputs delivered across workflow steps to the completion hook", async () => {
    const database = createMemoryDatabase();
    const results: unknown[] = [];
    const provider: TriggerProvider = {
      name: "test",
      eventNames: ["manual.test"],
      match: () => Promise.resolve([]),
      onAgentExecutionCompleted: async (_triggerContext, _outputContext, result) => {
        results.push(result);
      },
    };
    const lifecycle = createDaemonDispatchLifecycle({
      database,
      connectionForDaemon: () => undefined,
      providers: [provider],
    });
    const run = (
      await database.createAcceptedTriggerRun({
        organizationId: "org-workflow-emissions",
        projectId: "project-workflow-emissions",
        configurationRevisionId: "revision-workflow-emissions",
        providerEventReceiptId: "receipt-workflow-emissions",
        configuredTriggerName: "emissions",
        prompt: "raw",
        inputs: {},
        triggerContext: { provider: "test" },
        outputContext: { provider: "test" },
        deadlineAt: new Date("2099-01-01T00:00:00.000Z"),
        stepIds: ["first", "second", "skipped"],
      })
    ).run;
    const steps = await database.listWorkflowStepRunsForTriggerRun(run.id);
    const emitted: Record<string, string[]> = {
      first: ["linear.reply", "linear.reply"],
      second: ["linear.reply", "github.comment"],
    };
    for (const step of steps) {
      const outputs = emitted[step.stepId];
      if (outputs === undefined) continue;
      const execution = await database.insertAgentExecution({
        id: `00000000-0000-4000-8000-00000000${step.ordinal.toString().padStart(4, "0")}`,
        organizationId: run.organizationId,
        projectId: run.projectId,
        machineId: null,
        daemonId: DAEMON_ID,
        triggerContext: run.triggerContext,
        outputContext: run.outputContext,
        configurationRevisionId: run.configurationRevisionId,
        workflowStepRunId: step.id,
      });
      await database.linkWorkflowStepRunExecution(step.id, execution.id);
      for (const outputType of outputs) {
        const startedAt = new Date("2026-01-01T00:00:00.000Z");
        const attempt = await database.beginAgentExecutionOutput(
          execution.id,
          outputType,
          undefined,
          startedAt,
        );
        assert.ok(attempt);
        await database.completeAgentExecutionOutput(execution.id, attempt.id, startedAt);
      }
    }
    const succeeded = await database.succeedTriggerRun(run.id);
    if (succeeded?.transitioned !== true) throw new Error("expected the run to succeed");

    await lifecycle.notifyWorkflowRunTerminal(succeeded.run);

    assert.deepEqual(results, [
      { status: "succeeded", outputEmissions: { "linear.reply": 3, "github.comment": 1 } },
    ]);
    await lifecycle.stop();
  });

  it("stops only the matching pending executions at a user's request", async () => {
    const database = createMemoryDatabase();
    const connection = new AcknowledgementConnection();
    const lifecycle = createLifecycle(database, connection);
    const run = (
      await database.createAcceptedTriggerRun({
        organizationId: "org-stop",
        projectId: "project-stop",
        configurationRevisionId: "revision-stop",
        providerEventReceiptId: "receipt-stop",
        configuredTriggerName: "agent-session",
        prompt: "raw",
        inputs: {},
        triggerContext: { provider: "test", stopEligible: true },
        outputContext: { provider: "linear", agentSessionId: "session-1" },
        deadlineAt: new Date("2099-01-01T00:00:00.000Z"),
        stepIds: ["step"],
      })
    ).run;
    const step = (await database.listWorkflowStepRunsForTriggerRun(run.id))[0]!;
    const stopped = await database.insertAgentExecution({
      id: "00000000-0000-4000-8000-0000000000e1",
      organizationId: run.organizationId,
      projectId: run.projectId,
      machineId: null,
      daemonId: DAEMON_ID,
      triggerContext: run.triggerContext,
      outputContext: run.outputContext,
      configurationRevisionId: run.configurationRevisionId,
      workflowStepRunId: step.id,
    });
    await database.linkWorkflowStepRunExecution(step.id, stopped.id);
    await database.attachAgentToExecution(stopped.id, DAEMON_ID, AGENT_ID);
    await attachTestAgentSession(database, stopped.id, {
      id: "hub-session-stop-1",
      organizationId: run.organizationId,
      projectId: run.projectId,
    });
    await database.transitionAgentExecution(stopped.id, "running");
    const untouched = await database.insertAgentExecution({
      id: "00000000-0000-4000-8000-0000000000e2",
      organizationId: run.organizationId,
      projectId: run.projectId,
      machineId: null,
      daemonId: DAEMON_ID,
      triggerContext: { provider: "test" },
      outputContext: { provider: "linear", agentSessionId: "session-2" },
      configurationRevisionId: run.configurationRevisionId,
    });
    await database.transitionAgentExecution(untouched.id, "running");
    // Accepted for the same session, but its wakeup has not created an execution yet.
    const undispatched = (
      await database.createAcceptedTriggerRun({
        organizationId: "org-stop",
        projectId: "project-stop",
        configurationRevisionId: "revision-stop",
        providerEventReceiptId: "receipt-stop-undispatched",
        configuredTriggerName: "agent-session",
        prompt: "raw",
        inputs: {},
        triggerContext: { provider: "test", stopEligible: true },
        outputContext: { provider: "linear", agentSessionId: "session-1" },
        deadlineAt: new Date("2099-01-01T00:00:00.000Z"),
        stepIds: ["step"],
      })
    ).run;
    const otherSessionRun = (
      await database.createAcceptedTriggerRun({
        organizationId: "org-stop",
        projectId: "project-stop",
        configurationRevisionId: "revision-stop",
        providerEventReceiptId: "receipt-stop-other-session",
        configuredTriggerName: "agent-session",
        prompt: "raw",
        inputs: {},
        triggerContext: { provider: "test" },
        outputContext: { provider: "linear", agentSessionId: "session-2" },
        deadlineAt: new Date("2099-01-01T00:00:00.000Z"),
        stepIds: ["step"],
      })
    ).run;

    const result = await lifecycle.stopAgentExecutions({
      projectId: run.projectId,
      reason: "stopped_by_user",
      matches: (execution) =>
        agentSessionIdOf(execution.outputContext) === "session-1" &&
        stopEligible(execution.triggerContext),
    });

    assert.deepEqual(
      result.executions.map((execution) => execution.id),
      [stopped.id],
    );
    assert.deepEqual(
      result.runs.map((candidate) => candidate.id),
      [undispatched.id],
    );
    const undispatchedRun = await database.findTriggerRunById(undispatched.id);
    assert.equal(undispatchedRun?.status, "failed");
    assert.equal(undispatchedRun?.failureReason, "stopped_by_user");
    assert.equal(
      (await database.listWorkflowStepRunsForTriggerRun(undispatched.id))[0]?.status,
      "failed",
    );
    assert.equal((await database.findTriggerRunById(otherSessionRun.id))?.status, "running");
    const failed = await database.findAgentExecutionById(stopped.id);
    assert.equal(failed?.status, "failed");
    assert.deepEqual(failed?.result, { status: "failed", reason: "stopped_by_user" });
    assert.equal(failed?.hubAction, "interrupt");
    assert.deepEqual(connection.actions, ["interrupt"]);
    const terminalRun = await database.findTriggerRunById(run.id);
    assert.equal(terminalRun?.status, "failed");
    assert.equal(terminalRun?.failureReason, "stopped_by_user");
    assert.equal((await database.findAgentExecutionById(untouched.id))?.status, "running");

    // A repeated stop finds nothing pending for the session and changes nothing.
    assert.deepEqual(
      await lifecycle.stopAgentExecutions({
        projectId: run.projectId,
        reason: "stopped_by_user",
        matches: (execution) =>
          agentSessionIdOf(execution.outputContext) === "session-1" &&
          stopEligible(execution.triggerContext),
      }),
      { executions: [], runs: [] },
    );
    assert.equal((await database.findAgentExecutionById(untouched.id))?.status, "running");
    assert.equal((await database.findTriggerRunById(otherSessionRun.id))?.status, "running");
    await lifecycle.stop();
  });

  it("redrives a failed daemon control when a Stop delivery is retried", async () => {
    const database = createMemoryDatabase();
    const connection = new AcknowledgementConnection();
    connection.controlFailures = 2;
    const lifecycle = createLifecycle(database, connection);
    const execution = await database.insertAgentExecution({
      id: "00000000-0000-4000-8000-0000000000e4",
      organizationId: "org-stop-retry",
      projectId: "project-stop-retry",
      machineId: null,
      daemonId: DAEMON_ID,
      triggerContext: { provider: "test" },
      outputContext: { provider: "linear", agentSessionId: "session-retry" },
      configurationRevisionId: "revision-stop-retry",
    });
    await attachTestAgentSession(database, execution.id, {
      id: "hub-session-stop-retry",
      organizationId: execution.organizationId,
      projectId: execution.projectId,
    });
    await database.attachAgentToExecution(execution.id, DAEMON_ID, AGENT_ID);
    await database.transitionAgentExecution(execution.id, "running");
    const stop = () =>
      lifecycle.stopAgentExecutions({
        projectId: execution.projectId,
        reason: "stopped_by_user",
        matches: (work) => agentSessionIdOf(work.outputContext) === "session-retry",
      });

    await assert.rejects(stop(), /daemon control unavailable/);
    const failed = await database.findAgentExecutionById(execution.id);
    assert.equal(failed?.status, "failed");
    assert.equal(failed?.hubAction, "interrupt");
    assert.equal(failed?.hubActionCompletedAt, null);
    assert.deepEqual(connection.actions, []);

    assert.deepEqual(await stop(), { executions: [], runs: [] });
    assert.deepEqual(connection.actions, ["interrupt"]);
    assert.notEqual(
      (await database.findAgentExecutionById(execution.id))?.hubActionCompletedAt,
      null,
    );
    await lifecycle.stop();
  });

  it("stops a workflow execution created after the pending-work scan", async () => {
    const database = createMemoryDatabase();
    const connection = new AcknowledgementConnection();
    const lifecycle = createLifecycle(database, connection);
    const run = (
      await database.createAcceptedTriggerRun({
        organizationId: "org-stop-race",
        projectId: "project-stop-race",
        configurationRevisionId: "revision-stop-race",
        providerEventReceiptId: "receipt-stop-race",
        configuredTriggerName: "agent-session",
        prompt: "raw",
        inputs: {},
        triggerContext: { provider: "test" },
        outputContext: { provider: "linear", agentSessionId: "session-race" },
        deadlineAt: new Date("2099-01-01T00:00:00.000Z"),
        stepIds: ["step"],
      })
    ).run;
    const step = (await database.listWorkflowStepRunsForTriggerRun(run.id))[0]!;
    const execution = await database.insertAgentExecution({
      id: "00000000-0000-4000-8000-0000000000e3",
      organizationId: run.organizationId,
      projectId: run.projectId,
      machineId: null,
      daemonId: DAEMON_ID,
      triggerContext: run.triggerContext,
      outputContext: run.outputContext,
      configurationRevisionId: run.configurationRevisionId,
      workflowStepRunId: step.id,
    });
    await database.linkWorkflowStepRunExecution(step.id, execution.id);
    await database.attachAgentToExecution(execution.id, DAEMON_ID, AGENT_ID);
    await attachTestAgentSession(database, execution.id, {
      id: "hub-session-stop-race",
      organizationId: run.organizationId,
      projectId: run.projectId,
    });
    await database.transitionAgentExecution(execution.id, "running");

    // Model the interleaving where creation commits after the first pending scan. The run-level
    // pass must atomically fail the now-linked execution before Stop can be acknowledged.
    vi.spyOn(database, "findPendingAgentExecutions").mockResolvedValueOnce([]);
    const result = await lifecycle.stopAgentExecutions({
      projectId: run.projectId,
      reason: "stopped_by_user",
      matches: (work) => agentSessionIdOf(work.outputContext) === "session-race",
    });

    assert.deepEqual(result.executions, []);
    assert.deepEqual(
      result.runs.map((candidate) => candidate.id),
      [run.id],
    );
    const failed = await database.findAgentExecutionById(execution.id);
    assert.equal(failed?.status, "failed");
    assert.deepEqual(failed?.result, { status: "failed", reason: "stopped_by_user" });
    assert.equal(failed?.hubAction, "interrupt");
    assert.deepEqual(connection.actions, ["interrupt"]);
    await lifecycle.stop();
  });

  it("stops a matching undispatched run behind more than 200 newer project runs", async () => {
    const database = createMemoryDatabase();
    const lifecycle = createLifecycle(database, new AcknowledgementConnection());
    const projectId = "project-busy-stop";
    const createRun = async (index: number, agentSessionId: string) =>
      (
        await database.createAcceptedTriggerRun({
          organizationId: "org-busy-stop",
          projectId,
          configurationRevisionId: "revision-busy-stop",
          providerEventReceiptId: `receipt-busy-stop-${index}`,
          configuredTriggerName: `agent-session-${index}`,
          prompt: "raw",
          inputs: {},
          triggerContext: { provider: "test" },
          outputContext: { provider: "linear", agentSessionId },
          deadlineAt: new Date("2099-01-01T00:00:00.000Z"),
          stepIds: ["step"],
          createdAt: new Date(index),
        })
      ).run;

    const target = await createRun(0, "session-target");
    const newer = await Promise.all(
      Array.from({ length: 201 }, (_, index) => createRun(index + 1, "session-other")),
    );

    const result = await lifecycle.stopAgentExecutions({
      projectId,
      reason: "stopped_by_user",
      matches: (work) => agentSessionIdOf(work.outputContext) === "session-target",
    });

    assert.deepEqual(result.executions, []);
    assert.deepEqual(
      result.runs.map((run) => run.id),
      [target.id],
    );
    assert.equal((await database.findTriggerRunById(target.id))?.status, "failed");
    assert.equal((await database.findTriggerRunById(newer.at(-1)!.id))?.status, "running");
    await lifecycle.stop();
  });

  it("hands a stopped undispatched run to the outbox with the stop reason", async () => {
    const database = createMemoryDatabase();
    const failures: string[] = [];
    const provider: TriggerProvider = {
      name: "test",
      eventNames: ["manual.test"],
      match: () => Promise.resolve([]),
      onAgentExecutionFailed: async (_context, _output, reason) => {
        failures.push(reason);
      },
    };
    const lifecycle = createDaemonDispatchLifecycle({
      database,
      connectionForDaemon: () => undefined,
      providers: [provider],
    });
    const run = (
      await database.createAcceptedTriggerRun({
        organizationId: "org-stop-outbox",
        projectId: "project-stop-outbox",
        configurationRevisionId: "revision-stop-outbox",
        providerEventReceiptId: "receipt-stop-outbox",
        configuredTriggerName: "agent-session",
        prompt: "raw",
        inputs: {},
        triggerContext: { provider: "test" },
        outputContext: { provider: "linear", agentSessionId: "session-1" },
        deadlineAt: new Date("2099-01-01T00:00:00.000Z"),
        stepIds: ["step"],
      })
    ).run;

    const result = await lifecycle.stopAgentExecutions({
      projectId: run.projectId,
      reason: "stopped_by_user",
      matches: (work) => agentSessionIdOf(work.outputContext) === "session-1",
    });

    assert.deepEqual(result.executions, []);
    assert.deepEqual(
      result.runs.map((candidate) => candidate.id),
      [run.id],
    );
    // The provider hears about it through the engine's outbox, like any workflow failure.
    assert.deepEqual(failures, []);
    const engine = createDurableWorkflowHandler({
      database,
      entitlements: createUnlimitedEntitlementsService(),
      providers: [],
      onWorkflowRunTerminal: (terminalRun) => lifecycle.notifyWorkflowRunTerminal(terminalRun),
    }).engine;
    await engine.processAvailable();
    assert.deepEqual(failures, ["stopped_by_user"]);
    const delivered = await database.findTriggerRunById(run.id);
    assert.equal(
      delivered?.outcome === "accepted"
        ? delivered.terminalNotificationDeliveredAt !== null
        : false,
      true,
    );
    // The stopped run never dispatches: its wakeup is gone.
    assert.equal(
      await database.claimWorkflowWakeup(new Date("2099-01-01T00:00:00.000Z"), 1),
      undefined,
    );
    await lifecycle.stop();
  });

  describe("idle deadline after an emitted output", () => {
    const IDLE_TIMEOUT_MS = 10_000;

    /**
     * A real dispatch: the lifecycle registers the completion watcher itself,
     * so the test proves which way the idle deadline settles that watcher.
     * The memory database would complete the step on its own; what is under
     * test here is the lifecycle branch that runs before it.
     */
    async function dispatchedWorkflowExecution(options: {
      emitted: boolean;
      required?: boolean;
      failedDeliveries?: number;
    }) {
      const clock = new ManualDeadlineClock(new Date("2026-01-01T00:00:00.000Z"));
      const database = createMemoryDatabase({ now: () => new Date(clock.now()) });
      const organizationId = "org-idle-output";
      const project = await database.createProject({
        organizationId,
        name: "Idle output",
        slug: "idle-output",
        createdByUserId: null,
      });
      const revision = await database.insertProjectConfigurationRevision({
        projectId: project.id,
        sourceKind: "manual",
        sourceEvidence: { kind: "test" },
        normalizedConfiguration: { environments: [], triggers: [] },
        contentHash: "idle-output",
      });
      await database.issueEnrollmentToken({
        id: "enrollment-idle-output",
        verifier: "enrollment-verifier-idle-output",
        organizationId,
        expiresAt: new Date(clock.now() + 60_000),
        consumedAt: null,
      });
      const daemon = await database.enrollDaemon({
        daemonId: DAEMON_ID,
        idempotencyKey: "enroll-idle-output",
        tokenVerifier: "enrollment-verifier-idle-output",
        serverId: "server-idle-output",
        daemonPublicKey: "public-key",
        credentialVerifier: "verifier",
        permissions: ["hub.execute"],
        now: new Date(clock.now()),
      });
      assert.ok(daemon !== undefined && "machineId" in daemon);
      const { run } = await database.createAcceptedTriggerRun({
        organizationId,
        projectId: project.id,
        configurationRevisionId: revision.id,
        providerEventReceiptId: "receipt-idle-output",
        configuredTriggerName: "idle",
        prompt: "raw",
        inputs: {},
        triggerContext: { provider: "test" },
        outputContext: { provider: "test" },
        deadlineAt: new Date("2099-01-01T00:00:00.000Z"),
        stepIds: ["step"],
      });
      const step = (await database.listWorkflowStepRunsForTriggerRun(run.id))[0]!;
      const intent: LaunchMachineIntent = {
        kind: "launch_machine",
        organizationId,
        projectId: project.id,
        triggerRunId: run.id,
        workflowStepRunId: step.id,
        triggerName: "idle",
        environmentName: "work",
        environment: { kind: "daemon", daemonId: DAEMON_ID, authoredSlug: "work", cwd: "/repo" },
        prompt: "reply",
        agent: { provider: "test", mode: "default" },
        allowOutputs: [
          { type: "linear.reply", ...(options.required === true ? { required: true } : {}) },
        ],
        timeoutMs: 60_000,
        idleTimeoutMs: IDLE_TIMEOUT_MS,
        autoArchive: false,
        background: false,
        triggerContext: run.triggerContext,
        outputContext: run.outputContext,
        configurationRevisionId: revision.id,
        hubConfig: {},
      };
      const connection = new DispatchConnection();
      const stream = new FailureLogStream();
      // A required output needs a materialized Hub tool for the dispatch to be prepared.
      const executionCapabilities = new OutputExecutorRegistry();
      executionCapabilities.register({
        type: "linear.reply",
        tool: replyOutputTool,
        execute: async () => {},
      });
      const lifecycle = createDaemonDispatchLifecycle({
        database,
        executionCapabilities,
        connectionForDaemon: (daemonId) => (daemonId === DAEMON_ID ? connection : undefined),
        publicBaseUrl: "http://hub.test",
        completionTokenSecret: "completion-secret",
        test: { logger: createLogger(stream), deadlineClock: clock },
      });

      const dispatched = await lifecycle.dispatchLaunchMachineIntent(intent);
      const executionId = dispatched.execution.id;
      assert.equal(connection.subscriptions(), 1, "the dispatch watches its agent");
      if (options.emitted) await emitOutput(database, executionId);
      for (let attempt = 0; attempt < (options.failedDeliveries ?? 0); attempt += 1) {
        await failOutputDelivery(database, executionId);
      }
      await connection.emit({
        type: "agent_update",
        executionId,
        agentId: dispatched.agentId,
        agent: { id: dispatched.agentId, status: "idle" },
        timestamp: new Date(clock.now()).toISOString(),
      });
      assert.equal(
        (await database.findAgentExecutionById(executionId))?.idleDeadlineAt?.getTime(),
        clock.now() + IDLE_TIMEOUT_MS,
      );
      return { clock, connection, database, lifecycle, stream, run, step, executionId };
    }

    it("settles the dispatch as a success when the agent delivered its required reply", async () => {
      const fixture = await dispatchedWorkflowExecution({ emitted: true, required: true });

      await fixture.clock.advance(IDLE_TIMEOUT_MS);
      await fixture.connection.unsubscribed();

      const execution = await fixture.database.findAgentExecutionById(fixture.executionId);
      assert.deepEqual(
        { status: execution?.status, result: execution?.result },
        { status: "succeeded", result: { status: "succeeded" } },
      );
      assert.equal(execution?.completedByAgentAt, null);
      assert.equal(
        (await fixture.database.findWorkflowStepRunById(fixture.step.id))?.status,
        "succeeded",
      );
      assert.equal((await fixture.database.findTriggerRunById(fixture.run.id))?.status, "running");
      assert.deepEqual(
        dispatchFailures(fixture.stream),
        [],
        "the completion watcher resolved without a DaemonDispatchFailure",
      );
      await fixture.lifecycle.stop();
    });

    it("runs terminal cleanup for an idle success recovered by the workflow deadline scan", async () => {
      const fixture = await dispatchedWorkflowExecution({ emitted: true, required: true });
      fixture.clock.elapseWithoutRunningTimers(IDLE_TIMEOUT_MS);
      const recoveries = await fixture.database.recoverWorkflowDeadlines(
        new Date(fixture.clock.now()),
      );
      const recovery = recoveries[0];
      assert.ok(recovery !== undefined);
      assert.deepEqual(recovery.completedExecutionIds, [fixture.executionId]);

      const terminalExecutionIds: string[] = [];
      const recoveryLifecycle = createDaemonDispatchLifecycle({
        database: fixture.database,
        connectionForDaemon: () => undefined,
        publicBaseUrl: "http://hub.test",
        completionTokenSecret: "completion-secret",
        executionAuthority: {
          materialize: async () => ({ env: {} }),
          canResume: async () => true,
          recover: async () => {},
          onExecutionTerminal: async (executionId) => {
            terminalExecutionIds.push(executionId);
          },
          resourceCounts: () => ({ executionStates: 0, leases: 0, pendingMaterializations: 0 }),
          stop: async () => {},
        },
      });

      await recoveryLifecycle.recoverWorkflowDeadlineExecutions(
        recovery.executionIds,
        recovery.completedExecutionIds,
      );

      assert.deepEqual(terminalExecutionIds, [fixture.executionId]);
      await recoveryLifecycle.stop();
      await fixture.lifecycle.stop();
    });

    it("returns success when finish_execution arrives after the idle timestamp", async () => {
      const fixture = await dispatchedWorkflowExecution({ emitted: true, required: true });
      fixture.clock.elapseWithoutRunningTimers(IDLE_TIMEOUT_MS);

      const execution = await fixture.lifecycle.completeAgentExecutionFromCallback({
        executionId: fixture.executionId,
        token: deriveAgentExecutionCompletionToken("completion-secret", fixture.executionId),
      });

      assert.equal(execution.status, "succeeded");
      assert.equal(execution.completedByAgentAt, null);
      assert.equal(
        (await fixture.database.findWorkflowStepRunById(fixture.step.id))?.status,
        "succeeded",
      );
      await fixture.connection.unsubscribed();
      await fixture.lifecycle.stop();
    });

    it("still settles the dispatch as an idle timeout when the agent never replied", async () => {
      const fixture = await dispatchedWorkflowExecution({ emitted: false });

      await fixture.clock.advance(IDLE_TIMEOUT_MS);
      await fixture.connection.unsubscribed();

      const execution = await fixture.database.findAgentExecutionById(fixture.executionId);
      assert.deepEqual(
        { status: execution?.status, result: execution?.result },
        { status: "failed", result: { status: "failed", reason: "step_idle_timeout" } },
      );
      assert.equal(
        (await fixture.database.findWorkflowStepRunById(fixture.step.id))?.status,
        "timed_out",
      );
      assert.deepEqual(dispatchFailures(fixture.stream), []);
      await fixture.lifecycle.stop();
    });

    it("completes a standalone execution whose required reply was delivered", async () => {
      const database = createMemoryDatabase();
      const lifecycle = createDaemonDispatchLifecycle({
        database,
        connectionForDaemon: () => undefined,
      });
      const executionId = "00000000-0000-4000-8000-0000000000ef";
      const launchIntent: LaunchMachineIntent = {
        kind: "launch_machine",
        organizationId: "org-idle-output",
        projectId: "project-idle-output",
        triggerRunId: "run-idle-output",
        triggerName: "idle-output",
        environmentName: "work",
        environment: {
          kind: "daemon",
          daemonId: DAEMON_ID,
          authoredSlug: "work",
          cwd: "/repo",
        },
        prompt: "reply",
        agent: { provider: "test", mode: "default" },
        allowOutputs: [{ type: "linear.reply", required: true }],
        autoArchive: false,
        background: false,
        triggerContext: {},
        outputContext: {},
        configurationRevisionId: "revision-idle-output",
        hubConfig: {},
      };
      const execution = await database.insertAgentExecution({
        id: executionId,
        organizationId: launchIntent.organizationId,
        projectId: launchIntent.projectId,
        machineId: null,
        daemonId: DAEMON_ID,
        triggerContext: {},
        outputContext: {},
        configurationRevisionId: launchIntent.configurationRevisionId,
        launchIntent,
        deadlineAt: new Date("2099-01-01T00:00:00.000Z"),
        idleDeadlineAt: new Date("2000-01-01T00:00:00.000Z"),
      });
      await emitOutput(database, execution.id);

      await lifecycle.recoverAgentExecutionDeadlines();

      const current = await database.findAgentExecutionById(execution.id);
      assert.deepEqual(
        { status: current?.status, result: current?.result },
        { status: "succeeded", result: { status: "succeeded" } },
      );
      await lifecycle.stop();
    });

    it("still settles the dispatch as an idle timeout when every required delivery failed", async () => {
      const fixture = await dispatchedWorkflowExecution({
        emitted: false,
        required: true,
        failedDeliveries: 3,
      });

      await fixture.clock.advance(IDLE_TIMEOUT_MS);
      await fixture.connection.unsubscribed();

      const execution = await fixture.database.findAgentExecutionById(fixture.executionId);
      assert.deepEqual(
        { status: execution?.status, result: execution?.result },
        { status: "failed", result: { status: "failed", reason: "step_idle_timeout" } },
      );
      assert.deepEqual(dispatchFailures(fixture.stream), []);
      await fixture.lifecycle.stop();
    });

    it("ends the run as failed when finish_execution follows only failed required deliveries", async () => {
      const fixture = await dispatchedWorkflowExecution({
        emitted: false,
        required: true,
        failedDeliveries: 3,
      });

      await assert.rejects(
        fixture.lifecycle.completeAgentExecutionFromCallback({
          executionId: fixture.executionId,
          token: deriveAgentExecutionCompletionToken("completion-secret", fixture.executionId),
        }),
        isOutputDeliveryFailedCompletionFailure,
      );
      await fixture.connection.unsubscribed();

      const execution = await fixture.database.findAgentExecutionById(fixture.executionId);
      assert.deepEqual(
        { status: execution?.status, result: execution?.result },
        { status: "failed", result: { status: "failed", reason: "output_delivery_failed" } },
      );
      const step = await fixture.database.findWorkflowStepRunById(fixture.step.id);
      assert.deepEqual(
        { status: step?.status, failureReason: step?.failureReason },
        { status: "failed", failureReason: "output_delivery_failed" },
      );
      const run = await fixture.database.findTriggerRunById(fixture.run.id);
      if (run?.outcome !== "accepted") throw new Error("accepted run was not persisted");
      assert.deepEqual(
        { status: run.status, failureReason: run.failureReason },
        { status: "failed", failureReason: "output_delivery_failed" },
      );
      assert.deepEqual(dispatchFailures(fixture.stream), []);
      const logged = fixture.stream.records().find(isOutputDeliveryLogRecord);
      assert.deepEqual(
        logged?.["diagnostic"],
        {
          executionId: fixture.executionId,
          outputs: [{ type: "linear.reply", failedAttempts: 3 }],
        },
        "the log line carries the attempt count",
      );
      await fixture.lifecycle.stop();
    });

    it("keeps finish_execution pending while a required output retry is live", async () => {
      const fixture = await dispatchedWorkflowExecution({
        emitted: false,
        required: true,
        failedDeliveries: 1,
      });
      const observedAt = new Date(fixture.clock.now());
      const retry = await fixture.database.beginAgentExecutionOutput(
        fixture.executionId,
        "linear.reply",
        undefined,
        observedAt,
      );
      assert.notEqual(retry, undefined);
      const token = deriveAgentExecutionCompletionToken("completion-secret", fixture.executionId);

      const pending = await fixture.lifecycle.completeAgentExecutionFromCallback({
        executionId: fixture.executionId,
        token,
      });
      assert.equal(pending.status, "running");

      await fixture.database.completeAgentExecutionOutput(
        fixture.executionId,
        retry!.id,
        observedAt,
      );
      const completed = await fixture.lifecycle.completeAgentExecutionFromCallback({
        executionId: fixture.executionId,
        token,
      });
      assert.equal(completed.status, "succeeded");
      await fixture.connection.unsubscribed();
      await fixture.lifecycle.stop();
    });
  });

  it("ignores unrelated failed or canceled tools when finish_execution completes", async () => {
    const fixture = await acknowledgementFixture();
    await fixture.lifecycle.recoverPendingHubActions(DAEMON_ID);

    await fixture.connection.emit(toolCall("shell-call", "shell", "failed"));
    await fixture.connection.emit(toolCall("other-call", "other", "canceled"));
    await fixture.connection.emit(
      toolCall("finish-call", "mcp__hub__finish_execution", "completed"),
    );
    await fixture.connection.emit(
      toolCall("finish-call-retry", "hub.finish_execution", "canceled"),
    );
    await fixture.connection.emit(turnCompleted());
    await fixture.connection.emit(agentIdle());

    const execution = await fixture.database.findAgentExecutionById(EXECUTION_ID);
    assert.equal(execution?.hubActionAcknowledgements.finishExecutionCall?.callId, "finish-call");
    assert.equal(execution?.hubActionAcknowledgements.finishExecutionCall?.status, "completed");
    assert.deepEqual(fixture.connection.actions, ["archive"]);
    assert.notEqual(execution?.hubActionReadyAt, null);
    assert.notEqual(execution?.hubActionCompletedAt, null);
    await fixture.lifecycle.stop();
  });

  it("archives on the OpenCode-normalized hub_finish_execution tool name", async () => {
    const fixture = await acknowledgementFixture();
    await fixture.lifecycle.recoverPendingHubActions(DAEMON_ID);

    await fixture.connection.emit(toolCall("finish-call", "hub_finish_execution", "completed"));
    await fixture.connection.emit(turnCompleted());
    await fixture.connection.emit(agentIdle());

    const execution = await fixture.database.findAgentExecutionById(EXECUTION_ID);
    assert.equal(execution?.hubActionAcknowledgements.finishExecutionCall?.callId, "finish-call");
    assert.equal(execution?.hubActionAcknowledgements.finishExecutionCall?.status, "completed");
    assert.deepEqual(fixture.connection.actions, ["archive"]);
    assert.notEqual(execution?.hubActionReadyAt, null);
    assert.notEqual(execution?.hubActionCompletedAt, null);
    await fixture.lifecycle.stop();
  });

  it.each(["running", "canceled"] as const)(
    "does not archive while finish_execution is %s",
    async (status) => {
      const fixture = await acknowledgementFixture();
      await fixture.lifecycle.recoverPendingHubActions(DAEMON_ID);

      await fixture.connection.emit(toolCall("finish-call", "hub.finish_execution", status));
      await fixture.connection.emit(turnCompleted());
      await fixture.connection.emit(agentIdle());

      const execution = await fixture.database.findAgentExecutionById(EXECUTION_ID);
      assert.deepEqual(fixture.connection.actions, []);
      assert.equal(execution?.hubActionReadyAt, null);
      assert.equal(execution?.hubActionCompletedAt, null);
      await fixture.lifecycle.stop();
    },
  );

  it("resumes durable partial signals across restart and archives exactly once", async () => {
    const fixture = await acknowledgementFixture();
    await fixture.lifecycle.recoverPendingHubActions(DAEMON_ID);
    await fixture.connection.emit(toolCall("finish-call", "hub.finish_execution", "completed"));
    await fixture.lifecycle.stop();

    fixture.lifecycle = createLifecycle(fixture.database, fixture.connection);
    await fixture.lifecycle.recoverPendingHubActions(DAEMON_ID);
    assert.equal(
      (await fixture.database.findAgentExecutionById(EXECUTION_ID))?.hubActionReadyAt,
      null,
    );
    await fixture.connection.emit(turnCompleted());
    await fixture.lifecycle.stop();

    fixture.lifecycle = createLifecycle(fixture.database, fixture.connection);
    await fixture.lifecycle.recoverPendingHubActions(DAEMON_ID);
    assert.notEqual(
      (await fixture.database.findAgentExecutionById(EXECUTION_ID))?.hubActionAcknowledgements
        .terminalAt,
      null,
    );
    await fixture.connection.emit(agentIdle());

    fixture.lifecycle = createLifecycle(fixture.database, fixture.connection);
    await fixture.lifecycle.recoverPendingHubActions(DAEMON_ID);
    const execution = await fixture.database.findAgentExecutionById(EXECUTION_ID);
    assert.deepEqual(fixture.connection.actions, ["archive"]);
    assert.notEqual(execution?.hubActionReadyAt, null);
    assert.notEqual(execution?.hubActionCompletedAt, null);
    await fixture.lifecycle.stop();
  });
});

function agentSessionIdOf(outputContext: unknown): unknown {
  return typeof outputContext === "object" &&
    outputContext !== null &&
    "agentSessionId" in outputContext
    ? outputContext.agentSessionId
    : undefined;
}

function stopEligible(triggerContext: unknown): boolean {
  return (
    typeof triggerContext === "object" &&
    triggerContext !== null &&
    "stopEligible" in triggerContext &&
    triggerContext.stopEligible === true
  );
}

async function attachTestAgentSession(
  database: ReturnType<typeof createMemoryDatabase>,
  executionId: string,
  session: { id: string; organizationId: string; projectId: string },
): Promise<void> {
  await database.saveAgentSession({
    ...session,
    continuationKey: null,
    daemonId: DAEMON_ID,
    agentId: AGENT_ID,
    workspaceId: "workspace",
    compatibility: "test",
    capabilityTokenHash: "test",
    tools: [],
    creationOptions: {
      provider: "codex",
      cwd: "/workspace",
      env: {},
      toolPolicy: { preapproved: [] },
    },
  });
  await database.attachExecutionToSession(executionId, session.id);
}

/** Polls until the execution leaves `spawning`, and returns its last state either way. */
async function settledExecution(
  read: () => Promise<AgentExecutionRecord | undefined>,
): Promise<AgentExecutionRecord | undefined> {
  let execution = await read();
  for (let attempt = 0; attempt < 200 && execution?.status === "spawning"; attempt += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    execution = await read();
  }
  return execution;
}

async function acknowledgementFixture() {
  const database = createMemoryDatabase({ now: () => new Date("2026-01-01T00:00:00.000Z") });
  await database.insertAgentExecution({
    id: EXECUTION_ID,
    organizationId: "org-ack-test",
    projectId: "project-ack-test",
    machineId: null,
    daemonId: DAEMON_ID,
    triggerContext: {},
    outputContext: {},
    configurationRevisionId: "revision-ack-test",
  });
  await database.saveAgentSession({
    id: "session",
    organizationId: "org-ack-test",
    projectId: "project-ack-test",
    continuationKey: null,
    daemonId: DAEMON_ID,
    agentId: AGENT_ID,
    workspaceId: "workspace",
    compatibility: "test",
    capabilityTokenHash: "test",
    tools: [],
    creationOptions: {
      provider: "codex",
      cwd: "/workspace",
      env: {},
    },
  });
  await database.attachExecutionToSession(EXECUTION_ID, "session");
  await database.attachAgentToExecution(EXECUTION_ID, DAEMON_ID, AGENT_ID);
  await database.transitionAgentExecution(EXECUTION_ID, "succeeded", {
    completedByAgent: true,
    hubAction: "archive",
  });
  const connection = new AcknowledgementConnection();
  return {
    database,
    connection,
    lifecycle: createLifecycle(database, connection),
  };
}

async function emitOutput(
  database: Awaited<ReturnType<typeof createMemoryDatabase>>,
  executionId: string,
): Promise<void> {
  const startedAt = new Date("2000-01-01T00:00:00.000Z");
  const attempt = await database.beginAgentExecutionOutput(
    executionId,
    "linear.reply",
    undefined,
    startedAt,
  );
  assert.ok(attempt !== undefined);
  const updated = await database.completeAgentExecutionOutput(executionId, attempt.id, startedAt);
  assert.equal(updated?.outputEmissions["linear.reply"], 1);
}

/** A delivery the provider refused: an attempt exists, but nothing was emitted. */
async function failOutputDelivery(
  database: Awaited<ReturnType<typeof createMemoryDatabase>>,
  executionId: string,
): Promise<void> {
  const startedAt = new Date("2000-01-01T00:00:00.000Z");
  const attempt = await database.beginAgentExecutionOutput(
    executionId,
    "linear.reply",
    undefined,
    startedAt,
  );
  assert.ok(attempt !== undefined);
  assert.equal(await database.failAgentExecutionOutput(executionId, attempt.id, startedAt), true);
  assert.equal(
    (await database.findAgentExecutionById(executionId))?.outputEmissions["linear.reply"],
    undefined,
  );
}

/** Whether a completion rejection is the one raised for undelivered required outputs. */
function isOutputDeliveryFailedCompletionFailure(error: unknown): boolean {
  return (
    error instanceof AgentExecutionCompletionFailure && error.reason === "output_delivery_failed"
  );
}

/** Whether a log record is the daemon's output-delivery diagnostic. */
function isOutputDeliveryLogRecord(record: Record<string, unknown>): boolean {
  return record["operation"] === "daemon.execution.output-delivery";
}

/** Dispatch failures the lifecycle reported after the completion watcher rejected. */
function dispatchFailures(stream: FailureLogStream): string[] {
  return stream
    .records()
    .filter((record) => record["operation"] === "daemon.dispatch")
    .map((record) => {
      const error = record["err"];
      const code: unknown =
        typeof error === "object" && error !== null ? Reflect.get(error, "code") : undefined;
      return typeof code === "string" ? code : "unknown";
    });
}

class ManualDeadlineClock implements ExecutionDeadlineClock {
  private nowMs: number;
  private readonly timers = new Map<number, { at: number; callback: () => Promise<void> }>();
  private nextTimerId = 1;

  constructor(start: Date) {
    this.nowMs = start.getTime();
  }

  now(): number {
    return this.nowMs;
  }

  schedule(callback: () => Promise<void>, delayMs: number): () => void {
    const id = this.nextTimerId++;
    this.timers.set(id, { at: this.nowMs + delayMs, callback });
    return () => {
      this.timers.delete(id);
    };
  }

  /** Advances wall time while retaining due callbacks, reproducing a callback/idle-timer race. */
  elapseWithoutRunningTimers(ms: number): void {
    this.nowMs += ms;
  }

  /** Moves time forward and runs every deadline that became due, in order. */
  async advance(ms: number): Promise<void> {
    const target = this.nowMs + ms;
    for (;;) {
      const due = Array.from(this.timers.entries())
        .filter(([, timer]) => timer.at <= target)
        .sort(([, left], [, right]) => left.at - right.at)[0];
      if (due === undefined) break;
      const [id, timer] = due;
      this.timers.delete(id);
      this.nowMs = Math.max(this.nowMs, timer.at);
      await timer.callback();
    }
    this.nowMs = target;
  }
}

class DispatchConnection implements DaemonConnection {
  private readonly handlers = new Set<(event: AgentEvent) => void>();
  readonly agents: AgentConnection = {
    create: async () => ({
      id: AGENT_ID,
      workspaceId: "workspace",
      status: "idle",
    }),
    get: async () => ({
      id: AGENT_ID,
      workspaceId: "workspace",
      status: "idle",
    }),
    send: async () => {},
    restore: async () => true,
    control: async () => {},
    watch: async (_agentId, handler) => {
      this.handlers.add(handler);
      return () => this.handlers.delete(handler);
    },
  };

  subscriptions(): number {
    return this.handlers.size;
  }

  /** Resolves once the dispatch released its event subscription, which only happens after its completion watcher settled. */
  async unsubscribed(): Promise<void> {
    for (let attempt = 0; attempt < 50 && this.handlers.size > 0; attempt += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.equal(this.handlers.size, 0, "the dispatch never settled");
  }

  async emit(event: DaemonEvent): Promise<void> {
    const agentEvent: AgentEvent =
      event.type === "agent_stream"
        ? {
            type: "agent_stream",
            agentId: event.agentId,
            event: event.event,
            timestamp: event.timestamp,
          }
        : {
            type: "agent_update",
            agent: {
              id: event.agentId,
              workspaceId: "workspace",
              status: event.agent.status,
            },
            timestamp: event.timestamp,
          };
    for (const handler of this.handlers) handler(agentEvent);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  async getProviderSnapshot(): Promise<never> {
    throw new Error("not used");
  }

  async refreshProviderSnapshot(): Promise<never> {
    throw new Error("not used");
  }

  async listProjects(): Promise<never> {
    throw new Error("not used");
  }

  async validateAgentConfiguration(): Promise<never> {
    throw new Error("not used");
  }
}

function createLifecycle(
  database: Awaited<ReturnType<typeof createMemoryDatabase>>,
  connection: AcknowledgementConnection,
): DaemonDispatchLifecycle {
  return createDaemonDispatchLifecycle({
    database,
    publicBaseUrl: "http://hub.test",
    completionTokenSecret: "test-secret",
    connectionForDaemon: (daemonId) => (daemonId === DAEMON_ID ? connection : undefined),
  });
}

class AcknowledgementConnection implements DaemonConnection {
  controlFailures = 0;
  readonly agents: AgentConnection = {
    create: async () => {
      throw new Error("not used");
    },
    get: async () => {
      throw new Error("not used");
    },
    send: async () => {
      throw new Error("not used");
    },
    restore: async () => {
      throw new Error("not used");
    },
    control: async (_agentId, _workspaceId, action) => {
      if (this.controlFailures > 0) {
        this.controlFailures -= 1;
        throw new Error("daemon control unavailable");
      }
      this.actions.push(action);
    },
    watch: async (_agentId, listener) =>
      this.on((event) => {
        if (event.type === "agent_stream") listener(event);
        else
          listener({
            type: "agent_update",
            agent: { id: event.agentId, workspaceId: "workspace", status: event.agent.status },
            timestamp: event.timestamp,
          });
      }),
  };
  readonly actions: Array<"interrupt" | "archive"> = [];
  private readonly handlers = new Set<(event: DaemonEvent) => void | Promise<void>>();

  on(handler: (event: DaemonEvent) => void | Promise<void>): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  async emit(event: DaemonEvent): Promise<void> {
    for (const handler of this.handlers) await handler(event);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  async emitObserved(event: DaemonEvent): Promise<void> {
    for (const handler of this.handlers) {
      await Promise.resolve(handler(event)).catch(() => undefined);
    }
  }

  async createAgent(): Promise<never> {
    throw new Error("not used");
  }

  async getProviderSnapshot(): Promise<never> {
    throw new Error("not used");
  }

  async refreshProviderSnapshot(): Promise<never> {
    throw new Error("not used");
  }

  async listProjects(): Promise<never> {
    throw new Error("not used");
  }

  async validateAgentConfiguration(): Promise<never> {
    throw new Error("not used");
  }
}

function toolCall(
  callId: string,
  name: string,
  status: "running" | "completed" | "failed" | "canceled",
): DaemonEvent {
  return {
    type: "agent_stream",
    executionId: EXECUTION_ID,
    agentId: AGENT_ID,
    timestamp: ACKNOWLEDGED_AT.toISOString(),
    event: {
      type: "timeline",
      provider: "test",
      item: { type: "tool_call", callId, name, status },
    },
  } as DaemonEvent;
}

function daemonRecord(): DaemonRecord {
  const now = new Date("2026-01-01T00:00:00.000Z");
  return {
    id: DAEMON_ID,
    slug: "daemon-lifecycle",
    machineId: "machine-lifecycle",
    serverId: "server-lifecycle",
    daemonPublicKey: "public-key",
    credentialVerifier: "verifier",
    permissions: ["hub.execute"],
    registeredByApiKeyId: null,
    registeredByCliCredentialId: null,
    status: "active",
    presence: "connected",
    connectedAt: now,
    disconnectedAt: null,
    lastSeenAt: now,
    createdAt: now,
  };
}

function turnCompleted(): DaemonEvent {
  return {
    type: "agent_stream",
    executionId: EXECUTION_ID,
    agentId: AGENT_ID,
    timestamp: ACKNOWLEDGED_AT.toISOString(),
    event: { type: "turn_completed", provider: "test" },
  };
}

function agentIdle(): DaemonEvent {
  return {
    type: "agent_update",
    executionId: EXECUTION_ID,
    agentId: AGENT_ID,
    timestamp: ACKNOWLEDGED_AT.toISOString(),
    agent: { id: AGENT_ID, status: "idle" },
  };
}
