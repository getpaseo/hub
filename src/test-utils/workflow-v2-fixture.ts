import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { createDatabase } from "../db/pg.js";
import { type DatabaseRuntime, embeddedDatabaseRuntime } from "../db/runtime/index.js";
import type { createDispatcherWithEngine } from "../dispatcher/index.js";
import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";
import { UNLIMITED_TEMPLATE } from "../entitlements/catalog.js";
import { EntitlementsService } from "../entitlements/service.js";
import { OrganizationTriggerStore } from "../triggers/store.js";

/**
 * A migrated database holding what a `version: 2` workflow needs to deploy and run: an
 * organization with a member and one connected daemon, `devbox`. Its files are removed when the
 * calling test finishes.
 */
export async function createWorkflowV2Fixture({
  daemonCredentialVerifier = "cred-1",
}: {
  /** Pass the verifier of a credential to let a daemon connect as `devbox`. */
  daemonCredentialVerifier?: string;
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), "paseo-hub-wf-v2-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const { runtime, locks } = await embeddedDatabaseRuntime(dir);
  await runtime.migrate();
  const database = createDatabase(runtime, locks);
  const entitlements = new EntitlementsService(database, { seats: async () => 0 });

  const seeded = await addOrganization({ runtime, database }, daemonCredentialVerifier);

  return {
    runtime,
    locks,
    database,
    entitlements,
    ...seeded,
    close: () => database.close(),
  };
}

/**
 * Another organization in the same database, with its own member and `devbox` daemon.
 */
export async function addOrganization(
  { runtime, database }: { runtime: DatabaseRuntime; database: ReturnType<typeof createDatabase> },
  daemonCredentialVerifier = `cred-${randomUUID()}`,
) {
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
     values ($1, $2, $3, 'devbox', $4, $5, 'srv-1', $6, '["hub.execute"]', 'active', 'connected')`,
    [
      daemonId,
      `enroll-${daemonId}`,
      `ver-${daemonId}`,
      machineId,
      organizationId,
      daemonCredentialVerifier,
    ],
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

  return { organizationId, userId, daemonId, triggerStore };
}

export type WorkflowV2Fixture = Awaited<ReturnType<typeof createWorkflowV2Fixture>>;

/** Adds the `getpaseo` GitHub connection and its `getpaseo/paseo` repository. */
export async function connectGitHub(fx: WorkflowV2Fixture) {
  const githubConnectionId = randomUUID();
  const installationId = 777;
  const repositoryId = 9001;
  await fx.runtime.query(
    `insert into github_connections
       (id, organization_id, installation_id, provider_application_id, slug, account_id, account_login, account_type, status)
     values ($1, $2, $3, 'app-1', 'getpaseo', 'acc-1', 'getpaseo', 'Organization', 'active')`,
    [githubConnectionId, fx.organizationId, installationId],
  );
  await fx.runtime.query(
    `insert into github_repositories
       (organization_id, connection_id, repository_id, full_name, default_branch)
     values ($1, $2, $3, 'getpaseo/paseo', 'main')`,
    [fx.organizationId, githubConnectionId, repositoryId],
  );
  return { githubConnectionId, installationId, repositoryId };
}

/** Submits a manual run, lets the worker take it as far as it goes, and resolves to its run id. */
export async function runManually(
  fx: WorkflowV2Fixture,
  hub: Pick<ReturnType<typeof createDispatcherWithEngine>, "handler" | "v2Engine">,
  request: {
    projectId: string;
    trigger: string;
    input?: Record<string, number>;
    receivedAt: Date;
  },
): Promise<string> {
  const accepted = await fx.database.persistManualEvent({
    organizationId: fx.organizationId,
    projectId: request.projectId,
    deliveryId: `manual-${randomUUID()}`,
    source: "manual.run",
    payload: { trigger: request.trigger, ...request.input },
    receivedAt: request.receivedAt,
  });
  assert.equal(accepted.status, "accepted");
  await hub.handler(accepted.event);
  await hub.v2Engine.processAvailable();
  const [run] = await fx.database.findTriggerRunsByProviderEventReceiptId(
    accepted.event.providerEventReceiptId,
  );
  return run!.id;
}

/** Answers each machine launch with the fixture's execution for that step and keeps the intents. */
export function recordLaunches(fx: WorkflowV2Fixture) {
  const launched: LaunchMachineIntent[] = [];
  return {
    launched,
    dispatchLaunchMachineIntent: async (intent: LaunchMachineIntent) => {
      assert.ok(intent.workflowStepRunId !== undefined);
      launched.push(intent);
      const execution = await fx.database.findAgentExecutionByWorkflowStepRunId(
        intent.workflowStepRunId,
      );
      return { execution };
    },
  };
}
