import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { createGitHubAuth } from "../auth/github.js";
import { compiledConfigurationHash, compileHubConfig } from "../config/compiler.js";
import { createDatabase } from "../db/pg.js";
import { embeddedDatabaseRuntime } from "../db/runtime/index.js";
import { UNLIMITED_TEMPLATE } from "../entitlements/catalog.js";
import { EntitlementsService } from "../entitlements/service.js";
import { createExecutionAuthority } from "../execution-authority/index.js";
import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";
import { HubAgentRunner } from "./hub-agent-runner.js";
import { HubWorkflowStore } from "./hub-store.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function setupRunnerFixture() {
  const dir = await mkdtemp(join(tmpdir(), "paseo-hub-runner-"));
  tempDirs.push(dir);
  const bundle = await embeddedDatabaseRuntime(dir);
  await bundle.runtime.migrate();
  const database = createDatabase(bundle.runtime, bundle.locks);

  const organizationId = `org_${randomUUID()}`;
  const userId = `user_${randomUUID()}`;
  await bundle.runtime.query(`insert into organization (id, name, slug) values ($1, 'Org', $2)`, [
    organizationId,
    `org-${randomUUID().slice(0, 8)}`,
  ]);
  await bundle.runtime.query(
    `insert into "user" (id, name, email, email_verified) values ($1, 'User', $2, true)`,
    [userId, `${userId}@example.test`],
  );
  await bundle.runtime.query(
    `insert into member (id, organization_id, user_id, role) values ($1, $2, $3, 'owner')`,
    [randomUUID(), organizationId, userId],
  );
  const entitlements = new EntitlementsService(database, { seats: async () => 0 });
  await entitlements.stamp(organizationId, UNLIMITED_TEMPLATE, {
    source: "provisioning",
    planId: null,
  });

  const project = await database.createProject({
    organizationId,
    name: "Runner Project",
    slug: `proj-${randomUUID().slice(0, 8)}`,
    createdByUserId: userId,
  });

  const daemonId = randomUUID();
  const tokenVerifier = `ver-${randomUUID()}`;
  await database.insertMachine({
    orgId: organizationId,
    source: { kind: "daemon", daemonId },
    status: "alive",
  });
  await database.issueEnrollmentToken({
    id: randomUUID(),
    verifier: tokenVerifier,
    organizationId,
    expiresAt: new Date("2099-01-01T00:00:00.000Z"),
    consumedAt: null,
  });
  const enrolled = await database.enrollDaemon({
    daemonId,
    idempotencyKey: `idem-${randomUUID()}`,
    suggestedSlug: "factory",
    tokenVerifier,
    serverId: "srv-1",
    daemonPublicKey: "pk-1",
    credentialVerifier: "cv-1",
    permissions: [],
    now: new Date(),
  });
  if (enrolled === undefined || !("id" in enrolled)) {
    throw new Error("failed to enroll test daemon");
  }
  const enrolledDaemonId = enrolled.id;

  const compiled = compileHubConfig({
    environments: [{ name: "target", kind: "daemon", daemon: "factory", cwd: "/repo" }],
    triggers: [
      {
        name: "gh-task",
        on: "manual.run",
        max_runtime: "1h",
        steps: [
          {
            id: "work",
            environment: "target",
            max_runtime: "10m",
            idle_timeout: "1m",
            agent: { provider: "codex" },
            github: {
              connection: "gh",
              repositories: ["getpaseo/hub"],
              permissions: { contents: "read", issues: "write" },
            },
            prompt: [{ text: "Work" }],
          },
        ],
      },
    ],
  });
  const hubConfig = {
    environments: compiled.environments.map((env) => ({ ...env, daemonId: enrolledDaemonId })),
    triggers: compiled.triggers,
  };
  const revision = await database.insertProjectConfigurationRevision({
    projectId: project.id,
    sourceKind: "manual",
    sourceEvidence: { kind: "test" },
    normalizedConfiguration: hubConfig,
    contentHash: compiledConfigurationHash(hubConfig),
    createdByUserId: userId,
  });
  await database.activateProjectConfigurationRevision(project.id, revision.id);

  const revokedTokens: string[] = [];
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const githubAuth = createGitHubAuth({
    appId: "123",
    privateKey: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    fetch: async (input, init) => {
      let url: string;
      if (typeof input === "string") url = input;
      else if (input instanceof URL) url = input.toString();
      else url = input.url;
      if (init?.method === "DELETE" && url.endsWith("/installation/token")) {
        const authHeader = new Headers(init.headers).get("authorization") ?? "";
        revokedTokens.push(authHeader);
        return new Response(null, { status: 204 });
      }
      return Response.json(
        { token: "ghs_test_token_123", expires_at: "2099-01-01T00:00:00.000Z" },
        { status: 201 },
      );
    },
  });

  const executionAuthority = createExecutionAuthority({
    database,
    connectionsForProject: () => async () => {
      throw new Error("no connection");
    },
    githubAuthority: {
      mint: async () => ({
        token: "ghs_test_token_123",
        expiresAt: new Date("2099-01-01T00:00:00.000Z").getTime(),
        botUserId: 42,
        botLogin: "paseo-bot[bot]",
      }),
      revoke: async (token) => {
        await githubAuth.revokeInstallationToken(token);
      },
    },
    isExecutionActive: async (executionId) => {
      const exec = await database.findAgentExecutionById(executionId);
      return exec === undefined || exec.status === "spawning" || exec.status === "running";
    },
  });

  const store = new HubWorkflowStore({
    runtime: bundle.runtime,
    locks: bundle.locks,
    scope: {
      organizationId,
      projectId: project.id,
      configurationRevisionId: revision.id,
    },
  });

  return {
    bundle,
    database,
    entitlements,
    executionAuthority,
    store,
    organizationId,
    projectId: project.id,
    revisionId: revision.id,
    daemonId,
    hubConfig,
    revokedTokens,
  };
}

describe("HubAgentRunner", () => {
  it("meters executions.monthly atomically per agent step and denies once limit is reached", async () => {
    const fixture = await setupRunnerFixture();
    try {
      await fixture.entitlements.override(
        fixture.organizationId,
        { meters: { "executions.monthly": { limit: 1 } } },
        "admin-1",
        "cap",
      );

      const dispatches: string[] = [];
      const runner = new HubAgentRunner({
        database: fixture.database,
        entitlements: fixture.entitlements,
        executionAuthority: fixture.executionAuthority,
        dispatchLaunchMachineIntent: async (intent) => {
          dispatches.push(intent.workflowStepRunId!);
          const execution = await fixture.database.findAgentExecutionByWorkflowStepRunId(
            intent.workflowStepRunId!,
          );
          return { execution };
        },
      });

      const now = new Date("2026-11-29T12:00:00.000Z");
      const accepted1 = await fixture.store.acceptRun({
        workflowId: "gh-task",
        initialState: "work",
        subjectData: {},
        inputs: {},
        now,
      });
      assert.equal(accepted1.action, "started");
      const attempt1 = await fixture.store.beginStepAttempt({
        runId: accepted1.run.id,
        stepId: "work",
        incrementLoop: true,
        now,
      });

      const res1 = await runner.start({
        runId: accepted1.run.id,
        workflowId: "gh-task",
        stepId: "work",
        attempt: 1,
        executionId: attempt1.executionId,
        prompt: "Work 1",
        target: { daemon: "factory", cwd: "/repo" },
        agent: { provider: "codex" },
        env: {},
      });
      assert.equal(res1.status, "running");
      assert.equal(
        (await fixture.entitlements.usage(fixture.organizationId, "executions.monthly")).used,
        1,
      );

      // Second attempt hits limit and creates no execution
      const accepted2 = await fixture.store.acceptRun({
        workflowId: "gh-task",
        initialState: "work",
        subjectData: {},
        inputs: {},
        now,
      });
      assert.equal(accepted2.action, "started");
      const attempt2 = await fixture.store.beginStepAttempt({
        runId: accepted2.run.id,
        stepId: "work",
        incrementLoop: true,
        now,
      });
      const res2 = await runner.start({
        runId: accepted2.run.id,
        workflowId: "gh-task",
        stepId: "work",
        attempt: 1,
        executionId: attempt2.executionId,
        prompt: "Work 2",
        target: { daemon: "factory", cwd: "/repo" },
        agent: { provider: "codex" },
        env: {},
      });
      assert.equal(res2.status, "failed");
      assert.match(res2.error, /executions\.monthly/);
      assert.equal(dispatches.length, 1);
      assert.equal(
        await fixture.database.findAgentExecutionByWorkflowStepRunId(attempt2.id),
        undefined,
      );
    } finally {
      await fixture.executionAuthority.stop();
      await fixture.bundle.runtime.close();
    }
  });

  it("revokes ExecutionAuthority credential leases on cancel and failure", async () => {
    const fixture = await setupRunnerFixture();
    try {
      const events: string[] = [];
      const runner = new HubAgentRunner({
        database: fixture.database,
        entitlements: fixture.entitlements,
        executionAuthority: fixture.executionAuthority,
        onCancelExecution: async () => {
          events.push("onCancelExecution");
        },
        onReleaseAuthority: async (executionId) => {
          const current = await fixture.database.findAgentExecutionById(executionId);
          events.push(`onReleaseAuthority:${current?.status ?? "missing"}`);
          await fixture.executionAuthority.onExecutionTerminal(executionId);
        },
        dispatchLaunchMachineIntent: async (intent) => {
          const execution = await fixture.database.findAgentExecutionByWorkflowStepRunId(
            intent.workflowStepRunId!,
          );
          await fixture.executionAuthority.materialize({
            executionId: execution!.id,
            projectId: intent.projectId,
            triggerContext: intent.triggerContext,
            github: {
              connection: "gh",
              repositories: ["getpaseo/hub"],
              permissions: { contents: "read", issues: "write" },
              durationMs: 600_000,
            },
          });
          return { execution };
        },
      });

      const now = new Date("2026-11-29T12:00:00.000Z");
      const accepted = await fixture.store.acceptRun({
        workflowId: "gh-task",
        initialState: "work",
        subjectData: {},
        inputs: {},
        now,
      });
      assert.equal(accepted.action, "started");
      const attempt = await fixture.store.beginStepAttempt({
        runId: accepted.run.id,
        stepId: "work",
        incrementLoop: true,
        now,
      });

      const started = await runner.start({
        runId: accepted.run.id,
        workflowId: "gh-task",
        stepId: "work",
        attempt: 1,
        executionId: attempt.executionId,
        prompt: "Work",
        target: { daemon: "factory", cwd: "/repo" },
        agent: { provider: "codex" },
        env: {},
      });
      assert.equal(started.status, "running");
      const execId = started.executionId!;
      assert.equal(fixture.executionAuthority.resourceCounts().leases, 1);

      await runner.cancel(execId, "cancelled_by_test");
      assert.equal(fixture.revokedTokens.length, 1);
      assert.equal(fixture.executionAuthority.resourceCounts().leases, 0);
      assert.deepEqual(events, ["onCancelExecution", "onReleaseAuthority:failed"]);
    } finally {
      await fixture.executionAuthority.stop();
      await fixture.bundle.runtime.close();
    }
  });

  it("forwards native tools, continuation, and evaluated worktree expressions into LaunchMachineIntent", async () => {
    const fixture = await setupRunnerFixture();
    try {
      const capturedIntents: LaunchMachineIntent[] = [];
      const runner = new HubAgentRunner({
        database: fixture.database,
        entitlements: fixture.entitlements,
        executionAuthority: fixture.executionAuthority,
        dispatchLaunchMachineIntent: async (intent) => {
          capturedIntents.push(intent);
          const execution = await fixture.database.findAgentExecutionByWorkflowStepRunId(
            intent.workflowStepRunId!,
          );
          return { execution };
        },
      });

      const now = new Date("2026-11-29T12:30:00.000Z");
      const accepted = await fixture.store.acceptRun({
        workflowId: "native-wf",
        initialState: "run",
        subjectData: {},
        inputs: { branchPrefix: "fix", prNumber: 99 },
        now,
      });
      assert.equal(accepted.action, "started");
      await fixture.bundle.runtime.query(
        `update trigger_runs set conversation = $2 where id = $1`,
        [accepted.run.id, JSON.stringify({ key: "slack:C123:170000.1", label: "#eng thread" })],
      );
      const attempt = await fixture.store.beginStepAttempt({
        runId: accepted.run.id,
        stepId: "run",
        incrementLoop: true,
        now,
      });

      const started = await runner.start({
        runId: accepted.run.id,
        workflowId: "native-wf",
        stepId: "run",
        attempt: attempt.attempt,
        executionId: attempt.executionId,
        prompt: "Inspect thread",
        target: {
          daemon: "factory",
          cwd: "/repo",
          worktree: {
            mode: "branch-off",
            newBranch: {
              kind: "template",
              parts: [
                { kind: "path", path: { namespace: "inputs", name: "branchPrefix" } },
                "-",
                { kind: "path", path: { namespace: "execution", field: "id" } },
              ],
            },
            base: "main",
          },
        },
        agent: { provider: "codex" },
        continuation: { mode: "conversation" },
        tools: {
          slack: {
            connection: "team-slack",
            actions: ["post", "read"],
            channels: ["C123"],
          },
        },
        env: { FOO: "bar" },
      });
      assert.equal(started.status, "running");
      assert.equal(capturedIntents.length, 1);
      const intent = capturedIntents[0]!;
      assert.deepEqual(intent.tools, {
        slack: {
          connection: "team-slack",
          actions: ["read", "post"],
          channels: ["C123"],
        },
      });
      assert.equal(intent.continuation?.key, "slack:C123:170000.1");
      assert.deepEqual(intent.environment.worktree, {
        mode: "branch-off",
        newBranch: `fix-${attempt.executionId}`,
        base: "main",
      });
    } finally {
      await fixture.executionAuthority.stop();
      await fixture.bundle.runtime.close();
    }
  });
});
