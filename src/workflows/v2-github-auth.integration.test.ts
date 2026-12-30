import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { describe, it, vi } from "vitest";
import { z } from "zod";
import { createApplicationRuntime } from "../application-runtime.js";
import { createDaemonModule, type DaemonConnection } from "../daemons/index.js";
import { DaemonResponseLostError } from "../daemons/protocol.js";
import { daemonCredentialVerifier, TestDaemon } from "../daemons/test-utils/hub-harness.js";
import { createDispatcherWithEngine } from "../dispatcher/index.js";
import { createExecutionAuthority } from "../execution-authority/index.js";
import {
  createGitHubWorkflowIntegration,
  createOctokitGitHubWorkflowApiClient,
} from "../integrations/github/index.js";
import type {
  GitHubAuthorityRegistration,
  ProviderRegistration,
} from "../providers/registration.js";
import type { TriggerHandler } from "../triggers/index.js";
import { TriggerDocumentError } from "../triggers/configuration/index.js";
import { connectGitHub, createWorkflowV2Fixture } from "../test-utils/workflow-v2-fixture.js";

const AUTH_YAML = `version: 2
name: auth-v2
on:
  manual.run: {}
subject:
  key: "pr-\${{ event.pr_number }}"
  on_conflict: cancel_previous
initial: work
states:
  work:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    auth:
      github:
        connection: getpaseo
        repositories: [getpaseo/paseo]
        permissions:
          contents: write
    agent:
      provider: codex
    prompt: "Work on \${{ subject.key }}"
    on:
      ok:
        terminal: done
`;

async function createFixture(options?: Parameters<typeof createWorkflowV2Fixture>[0]) {
  const fixture = await createWorkflowV2Fixture(options);
  await connectGitHub(fixture);
  const { trigger } = await fixture.triggerStore.save({ yaml: AUTH_YAML, userId: fixture.userId });
  return { ...fixture, projectId: trigger.runtimeProjectId };
}

type Fixture = Awaited<ReturnType<typeof createFixture>>;

/** GitHub and the daemon: the two things that outlive a Hub process. */
function createWorld() {
  const world = {
    now: new Date("2026-10-01T12:00:00.000Z"),
    daemonOnline: true,
    failRevocation: false,
    loseAgentCreation: false,
    /** Handed to the daemon lifecycle on top of what the launch intent declares. */
    undeclaredSecrets: {} as Record<string, string>,
    beforeTokenMinted: (): void => {},
    mintRequests: [] as Parameters<GitHubAuthorityRegistration["mint"]>[0][],
    mintedTokens: [] as string[],
    revokedTokens: [] as string[],
    attemptedCreates: 0,
    createdAgents: [] as { env: Readonly<Record<string, string>> }[],
    deliveredPrompts: [] as string[],
  };
  const github: GitHubAuthorityRegistration = {
    mint: async (request) => {
      world.mintRequests.push(request);
      world.beforeTokenMinted();
      const token = `ghs_test_${randomUUID()}`;
      world.mintedTokens.push(token);
      return {
        token,
        expiresAt: world.now.getTime() + 60 * 60_000,
        botUserId: 7,
        botLogin: "hub-app[bot]",
      };
    },
    revoke: async (token) => {
      if (world.failRevocation) throw new Error("github is unavailable");
      world.revokedTokens.push(token);
    },
  };
  const connection: DaemonConnection = {
    agents: {
      create: async (_id, options) => {
        world.attemptedCreates += 1;
        if (world.loseAgentCreation) {
          // The connection drops with the create in flight, so Hub cannot know the outcome.
          world.daemonOnline = false;
          throw new DaemonResponseLostError();
        }
        world.createdAgents.push({ env: { ...options.env } });
        const sequence = String(world.createdAgents.length);
        return { id: `agent-${sequence}`, workspaceId: `ws-${sequence}`, status: "running" };
      },
      get: async (agentId) => ({ id: agentId, workspaceId: "ws-1", status: "running" }),
      send: async (_agentId, _executionId, prompt) => {
        world.deliveredPrompts.push(prompt);
      },
      restore: async () => true,
      control: async () => {},
      watch: async () => () => {},
    },
    getProviderSnapshot: async () => ({
      requestId: "req-1",
      entries: [],
      generatedAt: world.now.toISOString(),
    }),
    refreshProviderSnapshot: async () => {},
    listProjects: async () => [],
    validateAgentConfiguration: async () => ({ valid: true }),
  };
  return { world, github, connection };
}

type World = ReturnType<typeof createWorld>;

/** A manual run of the auth workflow, accepted and not yet dispatched. */
async function acceptRun(fx: Fixture, prNumber: number, receivedAt: Date) {
  const accepted = await fx.database.persistManualEvent({
    organizationId: fx.organizationId,
    projectId: fx.projectId,
    deliveryId: `auth-${randomUUID()}`,
    source: "manual.run",
    payload: { trigger: "auth-v2", pr_number: prNumber },
    receivedAt,
  });
  assert.equal(accepted.status, "accepted");
  return accepted.event;
}

/** One Hub process over the fixture database. Calling this again is a Hub restart. */
async function startHub(
  fx: Fixture,
  { world, github, connection }: World,
  /** Without it the engine can only reach a step's lease through the integration that issued it. */
  { engineHasAuthority = true }: { engineHasAuthority?: boolean } = {},
) {
  const clock = {
    now: () => world.now.getTime(),
    schedule: () => () => {},
  };
  const executionAuthority = createExecutionAuthority({
    database: fx.database,
    connectionsForProject: () => () => {
      throw new Error("unexpected connection lookup");
    },
    githubAuthority: github,
    clock,
    isExecutionActive: async (executionId) => {
      const execution = await fx.database.findAgentExecutionById(executionId);
      return execution?.status === "spawning" || execution?.status === "running";
    },
  });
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
    ...(engineHasAuthority ? { executionAuthority } : {}),
    integrations: [
      createGitHubWorkflowIntegration({
        client: createOctokitGitHubWorkflowApiClient({
          appAuth: { createInstallationOctokit: () => Promise.reject(new Error("unused")) },
        }),
        credentials: executionAuthority,
      }),
    ],
    dispatchableDaemonIds: () => (world.daemonOnline ? [fx.daemonId] : []),
    now: () => world.now,
    dispatchLaunchMachineIntent: (intent, secrets) =>
      daemonModule.lifecycle.handoffLaunchMachineIntent(intent, {
        ...secrets,
        ...world.undeclaredSecrets,
      }),
    onCancelExecution: async (execution) => {
      await daemonModule.lifecycle.recoverWorkflowDeadlineExecutions([execution.id]);
    },
  });
  await executionAuthority.recover();

  return {
    v2Engine,
    executionAuthority,
    async reconnectDaemon() {
      const daemon = await fx.database.findDaemonById(fx.daemonId);
      await daemonModule.lifecycle.recoverDaemon(daemon!);
      await v2Engine.daemonConnected();
      await v2Engine.processAvailable();
    },
    /** Lets fire-and-forget daemon dispatches finish. */
    stop: async () => {
      await daemonModule.lifecycle.stop();
      await executionAuthority.stop();
    },
    async run(prNumber: number) {
      const event = await acceptRun(fx, prNumber, world.now);
      await handler(event);
      await v2Engine.processAvailable();
      const [run] = await fx.database.findTriggerRunsByProviderEventReceiptId(
        event.providerEventReceiptId,
      );
      return run!.id;
    },
    async finishStep(runId: string, status: "succeeded" | "failed") {
      const [step] = await fx.database.listWorkflowStepRunsForTriggerRun(runId);
      await fx.database.completeWorkflowAgentExecution({
        executionId: step!.agentExecutionId!,
        executionStatus: status,
        stepStatus: status,
        result: { output: {} },
        stepOutput: {},
        observedAt: world.now,
      });
      await v2Engine.processAvailable();
    },
  };
}

/** Leaves what a Hub leaves when it stops between recording a lease and creating the execution. */
async function stopBeforeLaunch(fx: Fixture, world: World, prNumber: number) {
  const hub = await startHub(fx, world);
  world.world.daemonOnline = false;
  const runId = await hub.run(prNumber);

  const [step] = await fx.database.listWorkflowStepRunsForTriggerRun(runId);
  await fx.database.workflows.resumeStepAttempt(step!.id);
  const lease = await hub.executionAuthority.leaseGitHubToken({
    organizationId: fx.organizationId,
    connectionSlug: "getpaseo",
    repositories: ["getpaseo/paseo"],
    permissions: { contents: "write" },
    durationMs: 60 * 60_000,
  });
  await fx.database.workflows.setAttemptLeases(step!.id, [
    { integrationId: "github", leaseId: lease.leaseId },
  ]);
  await hub.stop();
  return { runId, stepId: step!.id };
}

async function runStatus(fx: Fixture, runId: string): Promise<string | undefined> {
  const run = await fx.database.findTriggerRunById(runId);
  return run?.outcome === "accepted" ? run.status : undefined;
}

async function count(fx: Fixture, sql: string): Promise<number> {
  const result = await fx.runtime.query<{ count: string }>(sql);
  return Number(result.rows[0]!.count);
}

/** The parked runs a daemon connection wakes. */
async function pendingWaits(fx: Fixture) {
  const suspended = await fx.database.workflows.listSuspendedWaits("pending");
  return suspended.map(({ wait }) => wait);
}

async function tablesContaining(fx: Fixture, needle: string): Promise<string[]> {
  const tables = await fx.runtime.query<{ table_schema: string; table_name: string }>(
    `select table_schema, table_name from information_schema.tables
      where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema')`,
  );
  const found: string[] = [];
  for (const { table_schema: schema, table_name: name } of tables.rows) {
    const rows = await fx.runtime.query<{ row: string }>(
      `select row_to_json(t)::text as row from "${schema}"."${name}" t`,
    );
    if (rows.rows.some(({ row }) => row.includes(needle))) found.push(name);
  }
  return found.sort();
}

describe("v2 workflow step auth.github", () => {
  it("delivers GH_TOKEN to the daemon without writing it anywhere but the revocation lease", async () => {
    const fx = await createFixture();
    const world = createWorld();
    try {
      const hub = await startHub(fx, world);
      const runId = await hub.run(1);
      await hub.stop();

      const [token] = world.world.mintedTokens;
      assert.deepEqual(world.world.mintRequests, [
        {
          organizationId: fx.organizationId,
          connectionSlug: "getpaseo",
          repositories: ["getpaseo/paseo"],
          permissions: { contents: "write" },
        },
      ]);
      assert.equal(world.world.mintedTokens.length, 1);
      assert.equal(world.world.createdAgents.length, 1);
      assert.equal(world.world.createdAgents[0]?.env["GH_TOKEN"], token);
      assert.equal(world.world.deliveredPrompts.length, 1);
      assert.equal(await runStatus(fx, runId), "running");
      assert.deepEqual(await tablesContaining(fx, token!), ["execution_credential_leases"]);
      assert.deepEqual(world.world.revokedTokens, []);
    } finally {
      await fx.close();
    }
  });

  it("gives the agent only the secrets its launch intent declares", async () => {
    const fx = await createFixture();
    const world = createWorld();
    try {
      world.world.undeclaredSecrets = { UNDECLARED_SECRET: "not-for-the-agent" };
      const hub = await startHub(fx, world);
      await hub.run(9);
      await hub.stop();

      assert.equal(world.world.mintedTokens.length, 1);
      assert.equal(world.world.createdAgents.length, 1);
      const env = world.world.createdAgents[0]!.env;
      assert.equal(env["GH_TOKEN"], world.world.mintedTokens[0]);
      assert.equal(env["UNDECLARED_SECRET"], undefined);
    } finally {
      await fx.close();
    }
  });

  it("parks without minting while the daemon is offline and dispatches once on reconnect", async () => {
    const fx = await createFixture();
    const world = createWorld();
    try {
      const hub = await startHub(fx, world);
      world.world.daemonOnline = false;
      const runId = await hub.run(2);

      assert.equal(world.world.mintedTokens.length, 0);
      assert.equal(await count(fx, "select count(*) from agent_executions"), 0);
      assert.equal((await pendingWaits(fx)).length, 1);
      assert.equal(await runStatus(fx, runId), "waiting");

      world.world.daemonOnline = true;
      await hub.v2Engine.daemonConnected();
      await hub.v2Engine.processAvailable();
      await hub.stop();

      assert.equal(world.world.mintedTokens.length, 1);
      assert.equal(world.world.createdAgents.length, 1);
      assert.equal(world.world.createdAgents[0]?.env["GH_TOKEN"], world.world.mintedTokens[0]);
      assert.equal(await count(fx, "select count(*) from workflow_waits"), 0);
      assert.equal(await runStatus(fx, runId), "running");
    } finally {
      await fx.close();
    }
  });

  it("revokes and parks when the daemon drops after the token is minted", async () => {
    const fx = await createFixture();
    const world = createWorld();
    try {
      const hub = await startHub(fx, world);
      world.world.beforeTokenMinted = () => {
        world.world.daemonOnline = false;
      };
      const runId = await hub.run(3);

      assert.equal(world.world.mintedTokens.length, 1);
      assert.deepEqual(world.world.revokedTokens, world.world.mintedTokens);
      assert.equal(await count(fx, "select count(*) from agent_executions"), 0);
      assert.equal(await count(fx, "select count(*) from execution_credential_leases"), 0);
      const waits = await pendingWaits(fx);
      assert.equal(waits.length, 1);
      assert.ok(waits[0]?.wakeAt);
      assert.equal(await runStatus(fx, runId), "waiting");

      // The retry backstop alone recovers when no reconnect notification arrives.
      world.world.beforeTokenMinted = () => {};
      world.world.daemonOnline = true;
      world.world.now = new Date(world.world.now.getTime() + 31_000);
      await hub.v2Engine.processAvailable();
      await hub.stop();

      assert.equal(world.world.mintedTokens.length, 2);
      assert.equal(world.world.createdAgents[0]?.env["GH_TOKEN"], world.world.mintedTokens[1]);
      assert.deepEqual(world.world.revokedTokens, [world.world.mintedTokens[0]]);
    } finally {
      await fx.close();
    }
  });

  it("wakes and launches a mid-launch daemon_unavailable wait immediately on reconnect", async () => {
    const fx = await createFixture();
    const world = createWorld();
    try {
      const hub = await startHub(fx, world);
      world.world.beforeTokenMinted = () => {
        world.world.daemonOnline = false;
      };
      const runId = await hub.run(3);

      assert.equal(world.world.mintedTokens.length, 1);
      assert.deepEqual(world.world.revokedTokens, world.world.mintedTokens);
      assert.equal(await count(fx, "select count(*) from agent_executions"), 0);
      assert.deepEqual(await pendingWaits(fx), [
        {
          kind: "pending",
          reason: "daemon_unavailable",
          wakeAt: new Date(world.world.now.getTime() + 30_000),
        },
      ]);
      assert.equal(await runStatus(fx, runId), "waiting");

      // Reconnecting wakes the parked wait immediately without advancing past the 30s backstop.
      world.world.beforeTokenMinted = () => {};
      world.world.daemonOnline = true;
      await hub.v2Engine.daemonConnected();
      await hub.v2Engine.processAvailable();
      await hub.stop();

      assert.equal(world.world.mintedTokens.length, 2);
      assert.equal(world.world.createdAgents[0]?.env["GH_TOKEN"], world.world.mintedTokens[1]);
      assert.deepEqual(world.world.revokedTokens, [world.world.mintedTokens[0]]);
      assert.equal(await count(fx, "select count(*) from workflow_waits"), 0);
      assert.equal(await runStatus(fx, runId), "running");
    } finally {
      await fx.close();
    }
  });

  for (const status of ["succeeded", "failed"] as const) {
    it(`revokes after a restart when the step ${status}`, async () => {
      const fx = await createFixture();
      const world = createWorld();
      try {
        const first = await startHub(fx, world);
        const runId = await first.run(4);
        await first.stop();

        // Boot and daemon recovery must leave a running step and its token alone.
        const second = await startHub(fx, world);
        await second.reconnectDaemon();
        assert.equal(await runStatus(fx, runId), "running");
        assert.deepEqual(world.world.revokedTokens, []);

        await second.finishStep(runId, status);
        await second.stop();

        assert.equal(world.world.mintedTokens.length, 1);
        assert.deepEqual(world.world.revokedTokens, world.world.mintedTokens);
        assert.equal(await count(fx, "select count(*) from execution_credential_leases"), 0);
      } finally {
        await fx.close();
      }
    });
  }

  it("revokes a superseded run's token through the integration that issued it", async () => {
    const fx = await createFixture();
    const world = createWorld();
    try {
      const first = await startHub(fx, world);
      const supersededRunId = await first.run(5);
      await first.stop();

      const second = await startHub(fx, world, { engineHasAuthority: false });
      await second.run(5);
      await second.stop();

      assert.equal(world.world.mintedTokens.length, 2);
      assert.equal(await runStatus(fx, supersededRunId), "cancelled");
      assert.deepEqual(world.world.revokedTokens, [world.world.mintedTokens[0]]);
      assert.equal(await count(fx, "select count(*) from execution_credential_leases"), 1);
    } finally {
      await fx.close();
    }
  });

  it("revokes the token of a running step whose stored workflow can no longer be read", async () => {
    const fx = await createFixture();
    const world = createWorld();
    try {
      const first = await startHub(fx, world);
      const runId = await first.run(6);
      await first.stop();
      await fx.runtime.query(
        `update project_configuration_revisions
            set workflow_ir = jsonb_set(
                  workflow_ir, '{states,work,on,timeout}', workflow_ir #> '{states,work,on,ok}')`,
      );

      // Hub restarts while the agent is working; it finishes well before the lease's deadline.
      const second = await startHub(fx, world);
      await second.reconnectDaemon();
      await second.finishStep(runId, "succeeded");
      await second.stop();

      assert.equal(await runStatus(fx, runId), "failed");
      assert.deepEqual(world.world.revokedTokens, world.world.mintedTokens);
      assert.equal(await count(fx, "select count(*) from execution_credential_leases"), 0);
    } finally {
      await fx.close();
    }
  });

  it("fails a half-launched step after a restart instead of starting it without its token", async () => {
    const fx = await createFixture();
    const world = createWorld();
    try {
      const first = await startHub(fx, world);
      world.world.loseAgentCreation = true;
      const runId = await first.run(7);
      await first.stop();

      // The create was sent and its response lost, so the step is still live and so is its token.
      assert.equal(world.world.attemptedCreates, 1);
      assert.equal(
        await count(fx, "select count(*) from agent_executions where status = 'spawning'"),
        1,
      );
      assert.equal(await runStatus(fx, runId), "running");
      assert.equal(world.world.mintedTokens.length, 1);
      assert.deepEqual(world.world.revokedTokens, []);

      world.world.loseAgentCreation = false;
      world.world.daemonOnline = true;
      const second = await startHub(fx, world);
      await second.reconnectDaemon();
      await second.stop();

      assert.equal(world.world.attemptedCreates, 1);
      assert.equal(await runStatus(fx, runId), "failed");
      const [step] = await fx.database.listWorkflowStepRunsForTriggerRun(runId);
      const execution = await fx.database.findAgentExecutionById(step!.agentExecutionId!);
      assert.match(JSON.stringify(execution?.result), /execution_credentials_unavailable/);
      assert.deepEqual(world.world.revokedTokens, world.world.mintedTokens);
      assert.equal(await count(fx, "select count(*) from execution_credential_leases"), 0);
    } finally {
      await fx.close();
    }
  });

  it("revokes the token of a step Hub stopped before launching", async () => {
    const fx = await createFixture();
    const world = createWorld();
    try {
      const { runId, stepId } = await stopBeforeLaunch(fx, world, 8);

      world.world.daemonOnline = true;
      const second = await startHub(fx, world, { engineHasAuthority: false });
      await second.reconnectDaemon();
      await second.stop();

      // The same attempt is retried.
      const steps = await fx.database.listWorkflowStepRunsForTriggerRun(runId);
      assert.deepEqual(
        steps.map((step) => step.id),
        [stepId],
      );
      assert.equal(world.world.mintedTokens.length, 2);
      assert.deepEqual(world.world.revokedTokens, [world.world.mintedTokens[0]]);
      assert.equal(world.world.createdAgents[0]?.env["GH_TOKEN"], world.world.mintedTokens[1]);
      assert.equal(await count(fx, "select count(*) from execution_credential_leases"), 1);
    } finally {
      await fx.close();
    }
  });

  it("does not launch a recovered step while its old token cannot be revoked", async () => {
    const fx = await createFixture();
    const world = createWorld();
    try {
      const { runId } = await stopBeforeLaunch(fx, world, 10);

      world.world.daemonOnline = true;
      world.world.failRevocation = true;
      const second = await startHub(fx, world);
      await second.reconnectDaemon();
      await second.stop();

      assert.equal(world.world.mintedTokens.length, 1);
      assert.equal(world.world.createdAgents.length, 0);
      assert.equal(await runStatus(fx, runId), "waiting");
      assert.equal(await count(fx, "select count(*) from execution_credential_leases"), 1);
    } finally {
      await fx.close();
    }
  });

  it("retries a failed revocation on the next boot", async () => {
    const fx = await createFixture();
    const world = createWorld();
    try {
      const first = await startHub(fx, world);
      const runId = await first.run(6);
      world.world.failRevocation = true;
      await first.finishStep(runId, "succeeded");
      await first.stop();

      assert.equal(world.world.mintedTokens.length, 1);
      assert.equal(await runStatus(fx, runId), "succeeded");
      assert.equal(await count(fx, "select count(*) from execution_credential_leases"), 1);

      world.world.failRevocation = false;
      world.world.now = new Date(world.world.now.getTime() + 5_000);
      const second = await startHub(fx, world);
      await second.stop();

      assert.deepEqual(world.world.revokedTokens, world.world.mintedTokens);
      assert.equal(await count(fx, "select count(*) from execution_credential_leases"), 0);
    } finally {
      await fx.close();
    }
  });
});

/** What `paseo hub deploy`, with or without `--dry-run`, reports for a document. */
async function deployIssues(fx: Fixture, yaml: string): Promise<string[]> {
  try {
    await fx.triggerStore.validate(yaml);
    return [];
  } catch (error) {
    assert.ok(error instanceof TriggerDocumentError);
    return error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  }
}

describe("v2 workflow auth deploy validation", () => {
  it("accepts a GitHub grant and rejects grants Hub cannot issue", async () => {
    const fx = await createFixture();
    const grant = `      github:
        connection: getpaseo
        repositories: [getpaseo/paseo]
        permissions:
          contents: write
`;
    assert.ok(AUTH_YAML.includes(grant));
    const withGrant = (replacement: string) => AUTH_YAML.replace(grant, replacement);
    const invalid: [string, RegExp][] = [
      [`      gitlab:\n        connection: getpaseo\n`, /auth\.gitlab: .*does not provide auth/],
      [grant.replace("contents: write", "contents: admin"), /auth\.github.*contents.*admin/],
      [grant.replace("contents: write", "everything: read"), /unknown GitHub permission/],
      [grant.replace("        repositories: [getpaseo/paseo]\n", ""), /auth\.github\.repositories/],
      [grant.replace("[getpaseo/paseo]", "[paseo]"), /auth\.github\.repositories\.0/],
      [`${grant}        duration: 2h\n`, /must not exceed 1h/],
      [`${grant}        token: abc\n`, /auth\.github.*token/],
      [
        grant.replace("connection: getpaseo", "connection: nobody"),
        /auth\.github\.connection: "nobody" does not match any GitHub connection/,
      ],
    ];
    try {
      assert.deepEqual(await deployIssues(fx, AUTH_YAML), []);
      for (const [replacement, expected] of invalid) {
        const issues = await deployIssues(fx, withGrant(replacement));
        assert.match(issues.join("\n"), expected, replacement);
      }
    } finally {
      await fx.close();
    }
  });
});

/**
 * The application as `createApplicationRuntime` composes it, listening for daemons. Only GitHub and
 * the daemon are fakes.
 */
async function startComposedHub(fx: Fixture, daemonCredential: string) {
  const { world, github } = createWorld();
  let dispatchEvent: TriggerHandler | undefined;
  const registration: ProviderRegistration = {
    connection: { name: "github", status: () => ({ status: "connected" }), actions: {} },
    integration: {
      resolve: () => Promise.reject(new Error("unexpected connection lookup")),
      githubAuthority: github,
      githubWorkflowClient: createOctokitGitHubWorkflowApiClient({
        appAuth: { createInstallationOctokit: () => Promise.reject(new Error("unused")) },
      }),
    },
    triggerProviders: [],
    // Events reach the application through a provider's source, as webhooks do.
    sources: [
      {
        start: async (handler) => {
          dispatchEvent = handler;
        },
        stop: async () => {},
      },
    ],
    outputs: [],
    requests: [],
  };
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const origin = `http://127.0.0.1:${String(address.port)}`;
  const runtime = await createApplicationRuntime({
    database: fx.database,
    auth: null,
    entitlements: fx.entitlements,
    billing: null,
    registrations: [registration],
    publicBaseUrl: origin,
    completionTokenSecret: "test-completion-secret",
    close: fx.close,
  });
  server.on("upgrade", (request, socket, head) => {
    void runtime.hub.handleUpgrade!(request, socket, head);
  });

  const daemon = TestDaemon.enrolled(origin, fx.daemonId, daemonCredential);

  return {
    world,
    daemon,
    async run(prNumber: number) {
      await dispatchEvent!(await acceptRun(fx, prNumber, new Date()));
    },
    /** Closes the daemon's socket, the application with its database, and the server. */
    async stop() {
      await runtime.stop();
      await daemon.disconnect();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("v2 workflow step auth.github in the composed application", () => {
  it("parks an offline run and launches it with a token when the daemon connects", async () => {
    const credential = randomUUID();
    const fx = await createFixture({
      daemonCredentialVerifier: daemonCredentialVerifier(credential),
    });
    const hub = await startComposedHub(fx, credential);
    try {
      await hub.run(11);
      const wakeAt = await vi.waitFor(
        async () => {
          const waits = await pendingWaits(fx);
          assert.equal(waits.length, 1);
          assert.ok(waits[0]?.wakeAt);
          return waits[0].wakeAt.getTime();
        },
        { timeout: 20_000 },
      );
      assert.equal(hub.world.mintedTokens.length, 0);
      assert.equal(hub.daemon.createdAgentCount(), 0);

      await hub.daemon.connectExisting();
      await vi.waitFor(() => assert.equal(hub.daemon.deliveredPromptCount(), 1), {
        timeout: 30_000,
      });

      // The connection woke the run: its retry backstop had not come due.
      assert.ok(Date.now() < wakeAt);
      assert.equal(hub.world.mintedTokens.length, 1);
      assert.equal(hub.daemon.createdAgentCount(), 1);
      const env = z.record(z.string(), z.string()).parse(hub.daemon.createdAgent()["env"]);
      assert.equal(env["GH_TOKEN"], hub.world.mintedTokens[0]);
    } finally {
      await hub.stop();
    }
  }, 60_000);
});
