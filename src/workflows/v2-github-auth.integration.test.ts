import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { createDaemonModule, type DaemonConnection } from "../daemons/index.js";
import { createDatabase } from "../db/pg.js";
import { embeddedDatabaseRuntime } from "../db/runtime/index.js";
import { createDispatcherWithEngine } from "../dispatcher/index.js";
import { UNLIMITED_TEMPLATE } from "../entitlements/catalog.js";
import { EntitlementsService } from "../entitlements/service.js";
import { createExecutionAuthority } from "../execution-authority/index.js";
import {
  createGitHubWorkflowIntegration,
  createOctokitGitHubWorkflowApiClient,
} from "../integrations/github/index.js";
import type { GitHubAuthorityRegistration } from "../providers/registration.js";
import { TriggerDocumentError } from "../triggers/configuration/index.js";
import { OrganizationTriggerStore } from "../triggers/store.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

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

async function createFixture() {
  const dir = await mkdtemp(join(tmpdir(), "paseo-hub-wf-v2-auth-"));
  tempDirs.push(dir);
  const { runtime, locks } = await embeddedDatabaseRuntime(dir);
  await runtime.migrate();
  const database = createDatabase(runtime, locks);
  const entitlements = new EntitlementsService(database, { seats: async () => 0 });

  const organizationId = `org_${randomUUID()}`;
  const userId = `user_${randomUUID()}`;
  const daemonId = randomUUID();
  const machineId = randomUUID();

  await runtime.query(`insert into organization (id, name, slug) values ($1, 'Acme', $2)`, [
    organizationId,
    `acme-${randomUUID().slice(0, 8)}`,
  ]);
  await runtime.query(
    `insert into "user" (id, name, email, email_verified) values ($1, 'Alice', $2, true)`,
    [userId, `${userId}@example.test`],
  );
  await runtime.query(
    `insert into machines (id, org_id, source, status) values ($1, $2, $3, 'alive')`,
    [machineId, organizationId, JSON.stringify({ kind: "daemon", daemonId })],
  );
  await runtime.query(
    `insert into daemons
       (id, idempotency_key, enrollment_verifier, slug, machine_id, organization_id,
        server_id, credential_verifier, scopes, status, presence)
     values ($1, $2, $3, 'devbox', $4, $5, 'srv-1', 'cred-1', '["hub.execute"]', 'active', 'connected')`,
    [daemonId, `enroll-${daemonId}`, `ver-${daemonId}`, machineId, organizationId],
  );
  await runtime.query(
    `insert into github_connections
       (id, organization_id, installation_id, provider_application_id, slug, account_id, account_login, account_type, status)
     values ($1, $2, 777, 'app-1', 'getpaseo', 'acc-1', 'getpaseo', 'Organization', 'active')`,
    [randomUUID(), organizationId],
  );
  await database.stampOrganizationEntitlements({
    organizationId,
    granted: UNLIMITED_TEMPLATE,
    planId: null,
    planVersion: "test",
    source: "provisioning",
    actor: null,
    reason: "test",
  });

  const triggerStore = new OrganizationTriggerStore(database, organizationId, {
    validateAgentConfiguration: async () => ({ valid: true as const }),
  });
  const { trigger } = await triggerStore.save({ yaml: AUTH_YAML, userId });

  return {
    runtime,
    database,
    entitlements,
    organizationId,
    daemonId,
    projectId: trigger.runtimeProjectId,
    triggerStore,
    close: () => database.close(),
  };
}

type Fixture = Awaited<ReturnType<typeof createFixture>>;

/** GitHub and the daemon: the two things that outlive a Hub process. */
function createWorld() {
  const world = {
    now: new Date("2026-10-01T12:00:00.000Z"),
    daemonOnline: true,
    failRevocation: false,
    loseAgentCreation: false,
    beforeTokenMinted: (): void => {},
    mintedTokens: [] as string[],
    revokedTokens: [] as string[],
    createdAgents: [] as { env: Readonly<Record<string, string>> }[],
    deliveredPrompts: [] as string[],
  };
  const github: GitHubAuthorityRegistration = {
    mint: async () => {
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
        if (world.loseAgentCreation) throw new Error("daemon response lost");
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

/** One Hub process over the fixture database. Calling this again is a Hub restart. */
async function startHub(fx: Fixture, { world, github, connection }: World) {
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
    executionAuthority,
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
      daemonModule.lifecycle.handoffLaunchMachineIntent(intent, secrets),
    onCancelExecution: async (execution) => {
      await daemonModule.lifecycle.recoverWorkflowDeadlineExecutions([execution.id]);
    },
  });
  await executionAuthority.recover();

  return {
    v2Engine,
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
      const accepted = await fx.database.persistManualEvent({
        organizationId: fx.organizationId,
        projectId: fx.projectId,
        deliveryId: `auth-${randomUUID()}`,
        source: "manual.run",
        payload: { trigger: "auth-v2", pr_number: prNumber },
        receivedAt: world.now,
      });
      assert.equal(accepted.status, "accepted");
      await handler(accepted.event);
      await v2Engine.processAvailable();
      const [run] = await fx.database.findTriggerRunsByProviderEventReceiptId(
        accepted.event.providerEventReceiptId,
      );
      return run!.id;
    },
    async finishStep(runId: string, status: "succeeded" | "failed") {
      const [step] = await fx.database.listWorkflowStepRunsForTriggerRun(runId);
      await fx.database.completeWorkflowAgentExecution({
        executionId: step!.agentExecutionId!,
        executionStatus: status,
        stepStatus: status,
        result: { output: { outcome: "ok" } },
        stepOutput: { outcome: "ok" },
        observedAt: world.now,
      });
      await v2Engine.processAvailable();
    },
  };
}

async function runStatus(fx: Fixture, runId: string): Promise<string | undefined> {
  const run = await fx.database.findTriggerRunById(runId);
  return run?.outcome === "accepted" ? run.status : undefined;
}

async function count(fx: Fixture, sql: string): Promise<number> {
  const result = await fx.runtime.query<{ count: string }>(sql);
  return Number(result.rows[0]!.count);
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
      assert.equal(world.world.mintedTokens.length, 1);
      assert.equal(world.world.createdAgents[0]?.env["GH_TOKEN"], token);
      assert.equal(world.world.deliveredPrompts.length, 1);
      assert.equal(await runStatus(fx, runId), "running");
      assert.deepEqual(await tablesContaining(fx, token!), ["execution_credential_leases"]);
      assert.deepEqual(world.world.revokedTokens, []);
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
      assert.equal(
        await count(fx, "select count(*) from workflow_waits where kind = 'pending'"),
        1,
      );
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
      assert.equal(
        await count(
          fx,
          "select count(*) from workflow_waits where kind = 'pending' and wake_at is not null",
        ),
        1,
      );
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

        assert.deepEqual(world.world.revokedTokens, world.world.mintedTokens);
        assert.equal(await count(fx, "select count(*) from execution_credential_leases"), 0);
      } finally {
        await fx.close();
      }
    });
  }

  it("revokes after a restart when the run is cancelled", async () => {
    const fx = await createFixture();
    const world = createWorld();
    try {
      const first = await startHub(fx, world);
      const supersededRunId = await first.run(5);
      await first.stop();

      const second = await startHub(fx, world);
      await second.run(5);
      await second.stop();

      assert.equal(await runStatus(fx, supersededRunId), "cancelled");
      assert.deepEqual(world.world.revokedTokens, [world.world.mintedTokens[0]]);
      assert.equal(await count(fx, "select count(*) from execution_credential_leases"), 1);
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
      assert.equal(world.world.createdAgents.length, 0);

      world.world.loseAgentCreation = false;
      const second = await startHub(fx, world);
      await second.reconnectDaemon();
      await second.stop();

      assert.equal(world.world.createdAgents.length, 0);
      assert.equal(await runStatus(fx, runId), "failed");
      assert.deepEqual(world.world.revokedTokens, world.world.mintedTokens);
      assert.equal(await count(fx, "select count(*) from execution_credential_leases"), 0);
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
