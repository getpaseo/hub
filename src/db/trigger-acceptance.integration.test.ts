import assert from "node:assert/strict";
import { afterAll, beforeAll, describe, it } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { setTimeout as delay } from "node:timers/promises";
import { createPostgresQueryRuntime, createPostgresTestRuntime } from "./test-utils/runtime.js";
import { createDatabase } from "./test-utils/runtime.js";
import { activityQuery } from "../activity/query-contract.js";

const UNMATCHED_EVER = activityQuery({ view: "unmatched", range: "all" });

describe("trigger acceptance persistence", () => {
  let postgres: StartedPostgreSqlContainer;
  let databaseUrl: string;

  beforeAll(async () => {
    postgres = await new PostgreSqlContainer("postgres:17-alpine").start();
    databaseUrl = postgres.getConnectionUri();
  }, 120_000);

  afterAll(async () => {
    await postgres.stop();
  }, 120_000);

  it("closes the connection when a webhook acceptance cannot begin its transaction", async () => {
    const { runtime, database } = await createPostgresTestRuntime(databaseUrl);
    const admin = await createPostgresQueryRuntime(databaseUrl);
    try {
      // The pool hands out its most recently returned client, so this backend serves the
      // acceptance below. Stopping it makes BEGIN hit the client deadline, like a stalled host.
      const backend = await runtime.query<{ pid: number }>("select pg_backend_pid() as pid");
      const pid = String(backend.rows[0]!.pid);
      await postgres.exec(["kill", "-STOP", pid]);
      try {
        await assert.rejects(
          database.acceptGitHubEvent({
            installationId: 1,
            deliveryId: "stalled-begin",
            source: "github.issues",
            payload: {},
            receivedAt: new Date(),
          }),
        );
      } finally {
        await postgres.exec(["kill", "-CONT", pid]);
      }
      assert.equal(await backendEnds(admin, pid), true);
    } finally {
      await admin.close();
      await database.close();
    }
  }, 120_000);

  it("does not resolve another organization when delivery keys collide", async () => {
    const database = await createDatabase(databaseUrl);
    const client = await createPostgresQueryRuntime(databaseUrl);

    await client.query(`
      insert into organization (id, name, slug) values
        ('manual-org-a', 'Manual A', 'manual-a'),
        ('manual-org-b', 'Manual B', 'manual-b');
      insert into projects (id, organization_id, name, slug)
      values
        ('10000000-0000-4000-8000-000000000001', 'manual-org-a', 'Default', 'same-project'),
        ('20000000-0000-4000-8000-000000000001', 'manual-org-b', 'Default', 'same-project');
    `);
    await client.close();
    for (const [projectId, contentHash] of [
      ["10000000-0000-4000-8000-000000000001", "manual-org-a-config"],
      ["20000000-0000-4000-8000-000000000001", "manual-org-b-config"],
    ] as const) {
      const revision = await database.insertProjectConfigurationRevision({
        projectId,
        sourceKind: "manual",
        sourceEvidence: { kind: "test" },
        normalizedConfiguration: { environments: [], triggers: [] },
        contentHash,
      });
      await database.activateProjectConfigurationRevision(projectId, revision.id);
    }

    const first = await database.persistManualEvent(
      input("manual-org-a", "10000000-0000-4000-8000-000000000001"),
    );
    const second = await database.persistManualEvent(
      input("manual-org-b", "20000000-0000-4000-8000-000000000001"),
    );
    assert.equal(first.status, "accepted");
    assert.equal(second.status, "accepted");
    if (first.status !== "accepted" || second.status !== "accepted")
      throw new Error("expected accepted triggers");
    assert.notEqual(first.event.providerEventReceiptId, second.event.providerEventReceiptId);

    const duplicate = await database.persistManualEvent(
      input("manual-org-a", "10000000-0000-4000-8000-000000000001"),
    );
    assert.equal(duplicate.status, "accepted");
    if (duplicate.status !== "accepted") throw new Error("expected replayed accepted trigger");
    assert.equal(duplicate.event.providerEventReceiptId, first.event.providerEventReceiptId);
    assert.equal(duplicate.event.organizationId, "manual-org-a");
    assert.equal(duplicate.event.projectId, "10000000-0000-4000-8000-000000000001");
    await database.close();
  }, 120_000);

  it("lists only receipts with a committed bounded drop reason", async () => {
    const database = await createDatabase(databaseUrl);
    const client = await createPostgresQueryRuntime(databaseUrl);

    await client.query(`
      insert into organization (id, name, slug)
      values ('drop-reason-org', 'Drop Reason', 'drop-reason');
      insert into projects (id, organization_id, name, slug)
      values ('30000000-0000-4000-8000-000000000001', 'drop-reason-org', 'Default', 'default');
    `);
    await client.close();
    const revision = await database.insertProjectConfigurationRevision({
      projectId: "30000000-0000-4000-8000-000000000001",
      sourceKind: "manual",
      sourceEvidence: { kind: "test" },
      normalizedConfiguration: { environments: [], triggers: [] },
      contentHash: "drop-reason-config",
    });
    await database.activateProjectConfigurationRevision(
      "30000000-0000-4000-8000-000000000001",
      revision.id,
    );
    const receipt = await database.persistManualEvent({
      organizationId: "drop-reason-org",
      projectId: "30000000-0000-4000-8000-000000000001",
      source: "manual.run",
      deliveryId: "drop-reason-delivery",
      receivedAt: new Date(),
      payload: { private: "PRIVATE-EVENT-BODY" },
    });
    if (receipt.status !== "accepted") throw new Error("expected accepted receipt");

    const unmatched = () =>
      database.activity.listUnmatched("drop-reason-org", UNMATCHED_EVER, new Date());
    assert.deepEqual((await unmatched()).rows, []);
    await database.markProviderEventDropped(
      receipt.event.providerEventReceiptId,
      "trigger_filters_rejected",
    );
    const [unrouted] = (await unmatched()).rows;
    assert.equal(unrouted?.reason, "trigger_filters_rejected");
    assert.equal("payload" in (unrouted ?? {}), false);
    await database.close();
  }, 120_000);

  it("lists the runs any of the given Linear comments started within one project, newest first", async () => {
    const database = await createDatabase(databaseUrl);
    const client = await createPostgresQueryRuntime(databaseUrl);
    const projectId = "60000000-0000-4000-8000-000000000001";
    const otherProjectId = "60000000-0000-4000-8000-000000000002";

    await client.query(`
      insert into organization (id, name, slug)
      values ('comment-runs-org', 'Comment Runs', 'comment-runs');
      insert into projects (id, organization_id, name, slug)
      values
        ('${projectId}', 'comment-runs-org', 'Default', 'default'),
        ('${otherProjectId}', 'comment-runs-org', 'Other', 'other');
    `);
    await client.close();
    const revisions = new Map<string, string>();
    for (const id of [projectId, otherProjectId]) {
      const revision = await database.insertProjectConfigurationRevision({
        projectId: id,
        sourceKind: "manual",
        sourceEvidence: { kind: "test" },
        normalizedConfiguration: { environments: [], triggers: [] },
        contentHash: `comment-runs-config-${id}`,
      });
      await database.activateProjectConfigurationRevision(id, revision.id);
      revisions.set(id, revision.id);
    }
    const run = async (
      runProjectId: string,
      deliveryId: string,
      commentId: string | null,
      createdAt: Date,
    ) => {
      const receipt = await database.persistManualEvent({
        organizationId: "comment-runs-org",
        projectId: runProjectId,
        source: "manual.run",
        deliveryId,
        receivedAt: createdAt,
        payload: {},
      });
      if (receipt.status !== "accepted") throw new Error("expected accepted receipt");
      return (
        await database.createAcceptedTriggerRun({
          organizationId: "comment-runs-org",
          projectId: runProjectId,
          configurationRevisionId: revisions.get(runProjectId)!,
          providerEventReceiptId: receipt.event.providerEventReceiptId,
          configuredTriggerName: commentId === null ? "agent-session" : "comment",
          prompt: "raw",
          inputs: {},
          triggerContext: {
            provider: "linear",
            event: {
              linear: {
                comment:
                  commentId === null ? null : { id: commentId, body: "raw", parent_id: null },
              },
            },
          },
          outputContext: { provider: "linear" },
          deadlineAt: new Date("2099-01-01T00:00:00.000Z"),
          stepIds: ["work"],
          createdAt,
        })
      ).run;
    };
    const earlier = await run(projectId, "comment-1-earlier", "comment-1", new Date(1_000));
    const later = await run(projectId, "comment-1-later", "comment-1", new Date(2_000));
    const other = await run(projectId, "comment-2", "comment-2", new Date(3_000));
    await run(projectId, "session", null, new Date(4_000));
    await run(otherProjectId, "comment-1-elsewhere", "comment-1", new Date(5_000));

    const ids = async (commentIds: readonly string[]) =>
      (await database.listTriggerRunsForLinearComments(projectId, commentIds)).map((r) => r.id);
    assert.deepEqual(await ids(["comment-1"]), [later.id, earlier.id]);
    assert.deepEqual(await ids(["comment-2", "comment-1"]), [other.id, later.id, earlier.id]);
    assert.deepEqual(await ids(["comment-3"]), []);
    assert.deepEqual(await ids([]), []);
    await database.close();
  }, 120_000);

  it("persists Linear comment and stop suppression at run creation", async () => {
    const database = await createDatabase(databaseUrl);
    const client = await createPostgresQueryRuntime(databaseUrl);
    const organizationId = "linear-control-org";
    const projectId = "61000000-0000-4000-8000-000000000001";
    await client.query(`
      insert into organization (id, name, slug)
      values ('${organizationId}', 'Linear Control', 'linear-control');
      insert into projects (id, organization_id, name, slug)
      values ('${projectId}', '${organizationId}', 'Default', 'default');
    `);
    await client.close();
    const revision = await database.insertProjectConfigurationRevision({
      projectId,
      sourceKind: "manual",
      sourceEvidence: { kind: "test" },
      normalizedConfiguration: { environments: [], triggers: [] },
      contentHash: "linear-control-config",
    });
    await database.activateProjectConfigurationRevision(projectId, revision.id);
    const receipt = async (deliveryId: string, eventOccurredAt: Date, payload: unknown = {}) => {
      const persisted = await database.persistManualEvent({
        organizationId,
        projectId,
        source: "linear.agent_session",
        deliveryId,
        payload,
        receivedAt: eventOccurredAt,
      });
      if (persisted.status !== "accepted") throw new Error("expected accepted receipt");
      return persisted.event.providerEventReceiptId;
    };
    const runInput = (providerEventReceiptId: string, configuredTriggerName: string) => ({
      organizationId,
      projectId,
      configurationRevisionId: revision.id,
      providerEventReceiptId,
      configuredTriggerName,
      prompt: "raw",
      inputs: {},
      triggerContext: {},
      outputContext: { provider: "linear" },
      conversation: {
        key: JSON.stringify(["linear", "linear-control-workspace", "issue-1"]),
        label: "Linear issue",
      },
      deadlineAt: new Date("2099-01-01T00:00:00.000Z"),
      stepIds: ["work"],
    });
    const commentReceipt = await receipt("linear-control-comment", new Date("2026-01-01"));
    const sessionReceipt = await receipt("linear-control-session", new Date("2026-01-02"));
    await database.recordLinearTriggerSuppressions({
      organizationId,
      projectId,
      providerEventReceiptId: sessionReceipt,
      reason: "superseded_by_agent_session",
      externalIds: ["comment-1"],
      eventOccurredAt: new Date("2026-01-02"),
    });
    const comment = await database.createAcceptedLinearTriggerRun({
      ...runInput(commentReceipt, "comment"),
      linearTrigger: {
        kind: "comment",
        externalId: "comment-1",
      },
    });
    assert.deepEqual(comment, {
      created: false,
      suppressionReason: "superseded_by_agent_session",
    });

    const oldSessionReceipt = await receipt("linear-control-old-session", new Date("2026-01-03"));
    const stopReceipt = await receipt(
      "linear-control-stop",
      new Date("2026-01-04"),
      sessionPayload("session-1"),
    );
    const stopSuppression = {
      organizationId,
      projectId,
      providerEventReceiptId: stopReceipt,
      reason: "stopped_by_user" as const,
      externalIds: ["session-1"],
      eventOccurredAt: new Date("2026-01-04"),
    };
    const concurrentClaims = await Promise.all([
      database.recordLinearTriggerSuppressions(stopSuppression),
      database.recordLinearTriggerSuppressions(stopSuppression),
    ]);
    assert.equal(concurrentClaims.filter(Boolean).length, 1);
    let confirmationAttempts = 0;
    const confirmationInput = {
      organizationId,
      providerEventReceiptId: stopReceipt,
      agentSessionId: "session-1",
      linearOrganizationId: "linear-control-workspace",
      eventOccurredAt: new Date("2026-01-04"),
    };
    await assert.rejects(
      database.confirmLinearAgentSessionStop(confirmationInput, async () => {
        confirmationAttempts += 1;
        throw new Error("Linear unavailable");
      }),
      /Linear unavailable/,
    );
    assert.equal(
      await database.confirmLinearAgentSessionStop(confirmationInput, async () => {
        confirmationAttempts += 1;
      }),
      true,
    );
    assert.equal(
      await database.confirmLinearAgentSessionStop(confirmationInput, async () => {
        confirmationAttempts += 1;
      }),
      false,
    );
    assert.equal(confirmationAttempts, 2);
    const oldStopReceipt = await receipt(
      "linear-control-old-stop-confirmation",
      new Date("2026-01-06"),
      {
        ...sessionPayload("session-2"),
        occurredAt: "2026-01-06T00:00:00.000Z",
        agentActivity: { signal: "stop" },
      },
    );
    await receipt("linear-control-newer-turn", new Date("2026-01-07"), {
      ...sessionPayload("session-2"),
      occurredAt: "2026-01-07T00:00:00.000Z",
      agentActivity: { type: "prompt" },
    });
    let staleConfirmationAttempts = 0;
    assert.equal(
      await database.confirmLinearAgentSessionStop(
        {
          organizationId,
          providerEventReceiptId: oldStopReceipt,
          agentSessionId: "session-2",
          linearOrganizationId: "linear-stop-workspace",
          eventOccurredAt: new Date("2026-01-06"),
        },
        async () => {
          staleConfirmationAttempts += 1;
        },
      ),
      false,
    );
    assert.equal(staleConfirmationAttempts, 0);
    await receipt("linear-control-later-stop-boundary", new Date("2026-01-08"), {
      ...sessionPayload("session-3"),
      occurredAt: "2026-01-08T00:00:00.000Z",
      agentActivity: { signal: "stop" },
    });
    const beforeLaterStop = {
      agentSessionId: "session-3",
      linearOrganizationId: "linear-stop-workspace",
      eventOccurredAt: new Date("2026-01-07T00:00:00.000Z"),
    };
    assert.equal(await database.hasLaterLinearAgentSessionTurn(beforeLaterStop), false);
    assert.equal(await database.hasLaterLinearAgentSessionTerminalBoundary(beforeLaterStop), true);
    const stopped = await database.createAcceptedLinearTriggerRun({
      ...runInput(oldSessionReceipt, "old-session"),
      linearTrigger: {
        kind: "agent_session",
        externalId: "session-1",
        eventOccurredAt: new Date("2026-01-03"),
      },
    });
    assert.deepEqual(stopped, { created: false, suppressionReason: "stopped_by_user" });

    const laterReceipt = await receipt("linear-control-later-session", new Date("2026-01-05"));
    const later = await database.createAcceptedLinearTriggerRun({
      ...runInput(laterReceipt, "later-session"),
      linearTrigger: {
        kind: "agent_session",
        externalId: "session-1",
        eventOccurredAt: new Date("2026-01-05"),
      },
    });
    assert.equal(later.created, true);
    assert.equal("suppressionReason" in later, false);
    if (!("run" in later)) throw new Error("expected an accepted Linear run");
    assert.deepEqual(later.run.conversation, {
      key: JSON.stringify(["linear", "linear-control-workspace", "issue-1"]),
      label: "Linear issue",
    });
    await database.close();
  }, 120_000);

  it("durably drops Linear events until the connection has the required scopes", async () => {
    const database = await createDatabase(databaseUrl);
    const client = await createPostgresQueryRuntime(databaseUrl);
    const organizationId = "linear-scope-org";
    const projectId = "40000000-0000-4000-8000-000000000001";
    const connectionId = "40000000-0000-4000-8000-000000000002";

    await client.query(`
      insert into organization (id, name, slug)
      values ('${organizationId}', 'Linear Scope', 'linear-scope');
      insert into projects (id, organization_id, name, slug)
      values ('${projectId}', '${organizationId}', 'Default', 'default');
      insert into linear_connections
        (id, organization_id, linear_organization_id, provider_application_id, slug,
         linear_organization_name, app_user_id, access_token, refresh_token, scopes)
      values
        ('${connectionId}', '${organizationId}', 'linear-scope-workspace', 'linear-app',
         'linear-scope', 'Linear Scope', 'linear-app-user', 'linear-access-token',
         'linear-refresh-token', '["read"]'::jsonb);
    `);
    const revision = await database.insertProjectConfigurationRevision({
      projectId,
      sourceKind: "manual",
      sourceEvidence: { kind: "test" },
      normalizedConfiguration: { environments: [], triggers: [] },
      contentHash: "linear-scope-config",
    });
    await database.activateProjectConfigurationRevision(projectId, revision.id, [
      {
        provider: "linear",
        connectionId,
        resourceId: "linear-project",
        triggerName: "linear-issue",
      },
      {
        provider: "linear",
        connectionId,
        resourceId: "linear-team",
        triggerName: "linear-team-issue",
      },
    ]);

    const dropped = await database.acceptLinearEvent({
      linearOrganizationId: "linear-scope-workspace",
      projectId: "linear-project",
      deliveryId: "linear-under-scoped",
      source: "linear.issue",
      payload: {},
      receivedAt: new Date(0),
    });
    assert.equal(dropped.status, "dropped");
    if (dropped.status !== "dropped") throw new Error("expected an under-scoped drop");
    assert.equal(dropped.reason, "configuration_unavailable");
    assert.equal(
      (await database.findProviderEventReceiptByDeliveryId("linear-under-scoped", organizationId))
        ?.droppedReason,
      "configuration_unavailable",
    );

    await client.query(
      `update linear_connections
       set scopes = '["read", "comments:create"]'::jsonb
       where id = '${connectionId}'`,
    );
    const accepted = await database.acceptLinearEvent({
      linearOrganizationId: "linear-scope-workspace",
      projectId: "linear-project",
      deliveryId: "linear-reauthorized",
      source: "linear.issue",
      payload: {},
      receivedAt: new Date(1),
    });
    assert.equal(accepted.status, "accepted");
    if (accepted.status === "accepted") assert.equal(accepted.events[0]?.projectId, projectId);

    const agentSessionWithoutScopes = await database.acceptLinearEvent({
      linearOrganizationId: "linear-scope-workspace",
      projectId: "linear-project",
      deliveryId: "linear-agent-session-under-scoped",
      source: "linear.agent_session",
      payload: {},
      receivedAt: new Date(2),
    });
    assert.equal(agentSessionWithoutScopes.status, "dropped");
    if (agentSessionWithoutScopes.status === "dropped") {
      assert.equal(agentSessionWithoutScopes.reason, "configuration_unavailable");
    }

    const agentSessionStopWithoutScopes = await database.acceptLinearEvent({
      linearOrganizationId: "linear-scope-workspace",
      projectId: "linear-project",
      deliveryId: "linear-agent-session-stop-under-scoped",
      source: "linear.agent_session",
      payload: { type: "agent_session", agentActivity: { signal: "stop" } },
      receivedAt: new Date(2),
    });
    assert.equal(agentSessionStopWithoutScopes.status, "accepted");

    await client.query(
      `update linear_connections
       set scopes = '["read", "write", "app:assignable", "app:mentionable"]'::jsonb
       where id = '${connectionId}'`,
    );
    const acceptedAgentSession = await database.acceptLinearEvent({
      linearOrganizationId: "linear-scope-workspace",
      projectId: "linear-project",
      deliveryId: "linear-agent-session-reauthorized",
      source: "linear.agent_session",
      payload: {},
      receivedAt: new Date(3),
    });
    assert.equal(acceptedAgentSession.status, "accepted");

    const acceptedByTeam = await database.acceptLinearEvent({
      linearOrganizationId: "linear-scope-workspace",
      teamId: "linear-team",
      deliveryId: "linear-team-route",
      source: "linear.issue",
      payload: {},
      receivedAt: new Date(2),
    });
    assert.equal(acceptedByTeam.status, "accepted");
    if (acceptedByTeam.status === "accepted") {
      assert.equal(acceptedByTeam.events[0]?.projectId, projectId);
      assert.equal(acceptedByTeam.events[0]?.resourceId, "linear-team");
    }

    await client.query(
      `update linear_connections
       set refresh_token = null, access_token_expires_at = '1970-01-01T00:00:00.000Z'
       where id = '${connectionId}'`,
    );
    const expired = await database.acceptLinearEvent({
      linearOrganizationId: "linear-scope-workspace",
      projectId: "linear-project",
      deliveryId: "linear-expired-without-refresh",
      source: "linear.issue",
      payload: {},
      receivedAt: new Date(120_000),
    });
    assert.equal(expired.status, "dropped");
    if (expired.status !== "dropped") throw new Error("expected an expired-token drop");
    assert.equal(expired.reason, "configuration_unavailable");

    const expiredStop = await database.acceptLinearEvent({
      linearOrganizationId: "linear-scope-workspace",
      projectId: "linear-project",
      deliveryId: "linear-expired-agent-session-stop",
      source: "linear.agent_session",
      payload: { type: "agent_session", agentActivity: { signal: "stop" } },
      receivedAt: new Date(120_000),
    });
    assert.equal(expiredStop.status, "accepted");

    await client.close();
    await database.close();
  }, 120_000);

  it("routes Linear stops through matching active session work after routes change", async () => {
    const database = await createDatabase(databaseUrl);
    const client = await createPostgresQueryRuntime(databaseUrl);
    const organizationId = "linear-stop-route-org";
    const projectId = "50000000-0000-4000-8000-000000000001";
    const connectionId = "50000000-0000-4000-8000-000000000002";
    await client.query(`
      insert into organization (id, name, slug)
      values ('${organizationId}', 'Linear Stop Route', 'linear-stop-route');
      insert into projects (id, organization_id, name, slug)
      values ('${projectId}', '${organizationId}', 'Default', 'default');
      insert into linear_connections
        (id, organization_id, linear_organization_id, provider_application_id, slug,
         linear_organization_name, app_user_id, access_token, refresh_token, scopes)
      values
        ('${connectionId}', '${organizationId}', 'linear-stop-workspace', 'linear-app',
         'linear-stop', 'Linear Stop', 'linear-app-user', 'linear-access-token',
         'linear-refresh-token', '["read", "write", "app:assignable", "app:mentionable"]'::jsonb);
    `);
    await client.close();
    const revision = await database.insertProjectConfigurationRevision({
      projectId,
      sourceKind: "manual",
      sourceEvidence: { kind: "test" },
      normalizedConfiguration: { environments: [], triggers: [] },
      contentHash: "linear-stop-session-config",
    });
    await database.activateProjectConfigurationRevision(projectId, revision.id, [
      {
        provider: "linear",
        connectionId,
        resourceId: "linear-project",
        triggerName: "agent-session",
      },
    ]);
    const started = await database.acceptLinearEvent({
      linearOrganizationId: "linear-stop-workspace",
      projectId: "linear-project",
      deliveryId: "linear-stop-session-started",
      source: "linear.agent_session",
      payload: sessionPayload("session-1"),
      receivedAt: new Date("2026-01-01T00:00:00.000Z"),
    });
    assert.equal(started.status, "accepted");
    if (started.status !== "accepted") throw new Error("expected accepted session event");
    const delayed = await database.acceptLinearEvent({
      linearOrganizationId: "linear-stop-workspace",
      projectId: "linear-project",
      deliveryId: "linear-stop-session-delayed",
      source: "linear.agent_session",
      payload: sessionPayload("session-delayed"),
      receivedAt: new Date("2026-01-01T00:00:01.000Z"),
    });
    assert.equal(delayed.status, "accepted");
    if (delayed.status !== "accepted") throw new Error("expected delayed session event");
    await database.createRejectedTriggerRun({
      organizationId,
      projectId,
      configurationRevisionId: revision.id,
      providerEventReceiptId: delayed.receiptId,
      configuredTriggerName: "rejected-session-match",
      prompt: "Help",
      inputs: {},
      triggerContext: {},
      outputContext: { provider: "linear" },
      rejection: { code: "missing_required", inputName: "priority" },
    });
    await database.markProviderEventDropped(delayed.receiptId, "trigger_filters_rejected");
    await database.createAcceptedLinearTriggerRun({
      organizationId,
      projectId,
      configurationRevisionId: revision.id,
      providerEventReceiptId: started.receiptId,
      configuredTriggerName: "agent-session",
      prompt: "Help",
      inputs: {},
      triggerContext: {},
      outputContext: {
        provider: "linear",
        linearOrganizationId: "linear-stop-workspace",
        issueId: "issue-1",
        agentSessionId: "session-1",
        threadRootCommentId: null,
      },
      deadlineAt: new Date("2099-01-01T00:00:00.000Z"),
      stepIds: ["work"],
      linearTrigger: {
        kind: "agent_session",
        externalId: "session-1",
        eventOccurredAt: new Date("2026-01-01T00:00:00.000Z"),
      },
    });
    const replacement = await database.insertProjectConfigurationRevision({
      projectId,
      sourceKind: "manual",
      sourceEvidence: { kind: "test" },
      normalizedConfiguration: { environments: [], triggers: [] },
      contentHash: "linear-stop-config-without-route",
    });
    await database.activateProjectConfigurationRevision(projectId, replacement.id, []);

    const stoppedBeforeRun = await database.acceptLinearEvent({
      linearOrganizationId: "linear-stop-workspace",
      projectId: "linear-project",
      deliveryId: "linear-stop-session-delayed-stop",
      source: "linear.agent_session",
      payload: stopPayload("session-delayed"),
      receivedAt: new Date("2026-01-01T00:00:30.000Z"),
    });
    assert.equal(stoppedBeforeRun.status, "accepted");
    if (stoppedBeforeRun.status !== "accepted") {
      throw new Error("expected delayed session stop event to be accepted");
    }
    assert.deepEqual(
      stoppedBeforeRun.events.map((event) => ({
        projectId: event.projectId,
        configurationRevisionId: event.configurationRevisionId,
      })),
      [{ projectId, configurationRevisionId: revision.id }],
    );

    const stopped = await database.acceptLinearEvent({
      linearOrganizationId: "linear-stop-workspace",
      projectId: "linear-project",
      deliveryId: "linear-stop-session-stopped",
      source: "linear.agent_session",
      payload: stopPayload("session-1"),
      receivedAt: new Date("2026-01-01T00:01:00.000Z"),
    });
    assert.equal(stopped.status, "accepted");
    if (stopped.status !== "accepted") throw new Error("expected accepted stop event");
    assert.deepEqual(
      stopped.events.map((event) => ({
        projectId: event.projectId,
        configurationRevisionId: event.configurationRevisionId,
      })),
      [{ projectId, configurationRevisionId: revision.id }],
    );

    const archiveClient = await createPostgresQueryRuntime(databaseUrl);
    await archiveClient.query(
      `update projects
       set status = 'archived', active_configuration_revision_id = null,
           archived_at = now(), updated_at = now()
       where id = $1`,
      [projectId],
    );
    await archiveClient.close();
    const stoppedAfterArchive = await database.acceptLinearEvent({
      linearOrganizationId: "linear-stop-workspace",
      projectId: "linear-project",
      deliveryId: "linear-stop-session-stopped-after-archive",
      source: "linear.agent_session",
      payload: stopPayload("session-1"),
      receivedAt: new Date("2026-01-01T00:01:30.000Z"),
    });
    assert.equal(stoppedAfterArchive.status, "accepted");
    if (stoppedAfterArchive.status !== "accepted") {
      throw new Error("expected archived session stop event to be accepted");
    }
    assert.deepEqual(
      stoppedAfterArchive.events.map((event) => ({
        projectId: event.projectId,
        configurationRevisionId: event.configurationRevisionId,
      })),
      [{ projectId, configurationRevisionId: revision.id }],
    );

    const unrelated = await database.acceptLinearEvent({
      linearOrganizationId: "linear-stop-workspace",
      projectId: "linear-project",
      deliveryId: "unrelated-linear-stop-session-stopped",
      source: "linear.agent_session",
      payload: stopPayload("session-2"),
      receivedAt: new Date("2026-01-01T00:02:00.000Z"),
    });
    assert.equal(unrelated.status, "dropped");
    if (unrelated.status === "dropped") assert.equal(unrelated.reason, "no_project_route");

    const disconnectClient = await createPostgresQueryRuntime(databaseUrl);
    await disconnectClient.query(`delete from project_trigger_routes where connection_id = $1`, [
      connectionId,
    ]);
    await disconnectClient.query(`delete from linear_connections where id = $1`, [connectionId]);
    await disconnectClient.close();
    const stoppedAfterDisconnect = await database.acceptLinearEvent({
      linearOrganizationId: "linear-stop-workspace",
      projectId: "linear-project",
      deliveryId: "linear-stop-session-stopped-after-disconnect",
      source: "linear.agent_session",
      payload: stopPayload("session-1"),
      receivedAt: new Date("2026-01-01T00:03:00.000Z"),
    });
    assert.equal(stoppedAfterDisconnect.status, "accepted");
    if (stoppedAfterDisconnect.status !== "accepted") {
      throw new Error("expected disconnected session stop event to be accepted");
    }
    assert.deepEqual(
      stoppedAfterDisconnect.events.map((event) => ({
        projectId: event.projectId,
        configurationRevisionId: event.configurationRevisionId,
      })),
      [{ projectId, configurationRevisionId: revision.id }],
    );

    const replacementConnectionId = "50000000-0000-4000-8000-000000000003";
    const reconnectClient = await createPostgresQueryRuntime(databaseUrl);
    await reconnectClient.query(`
      insert into linear_connections
        (id, organization_id, linear_organization_id, provider_application_id, slug,
         linear_organization_name, app_user_id, access_token, refresh_token, scopes)
      values
        ('${replacementConnectionId}', '${organizationId}', 'linear-stop-workspace', 'linear-app',
         'linear-stop-reconnected', 'Linear Stop', 'linear-app-user', 'replacement-access-token',
         'replacement-refresh-token', '["read", "write", "app:assignable", "app:mentionable"]'::jsonb);
    `);
    await reconnectClient.close();
    const stoppedAfterReconnect = await database.acceptLinearEvent({
      linearOrganizationId: "linear-stop-workspace",
      projectId: "linear-project",
      deliveryId: "linear-stop-session-stopped-after-reconnect",
      source: "linear.agent_session",
      payload: stopPayload("session-1"),
      receivedAt: new Date("2026-01-01T00:04:00.000Z"),
    });
    assert.equal(stoppedAfterReconnect.status, "accepted");
    if (stoppedAfterReconnect.status !== "accepted") {
      throw new Error("expected reconnected session stop event to be accepted");
    }
    assert.deepEqual(
      stoppedAfterReconnect.events.map((event) => ({
        organizationId: event.organizationId,
        projectId: event.projectId,
        configurationRevisionId: event.configurationRevisionId,
      })),
      [{ organizationId, projectId, configurationRevisionId: revision.id }],
    );

    const reboundOrganizationId = "linear-stop-route-rebound-org";
    const reboundConnectionId = "50000000-0000-4000-8000-000000000004";
    const reboundProjectId = "50000000-0000-4000-8000-000000000005";
    const rebindClient = await createPostgresQueryRuntime(databaseUrl);
    await rebindClient.query(`delete from linear_connections where id = $1`, [
      replacementConnectionId,
    ]);
    await rebindClient.query(
      `insert into organization (id, name, slug)
       values ($1, 'Linear Stop Rebound', 'linear-stop-rebound')`,
      [reboundOrganizationId],
    );
    await rebindClient.query(
      `insert into projects (id, organization_id, name, slug)
       values ($1, $2, 'Rebound', 'rebound')`,
      [reboundProjectId, reboundOrganizationId],
    );
    await rebindClient.query(
      `insert into linear_connections
         (id, organization_id, linear_organization_id, provider_application_id, slug,
          linear_organization_name, app_user_id, access_token, refresh_token, scopes)
       values
         ($1, $2, 'linear-stop-workspace', 'linear-app', 'linear-stop-rebound',
          'Linear Stop', 'linear-app-user', 'rebound-access-token',
          'rebound-refresh-token', '["read", "write", "app:assignable", "app:mentionable"]'::jsonb)`,
      [reboundConnectionId, reboundOrganizationId],
    );
    await rebindClient.close();
    const reboundRevision = await database.insertProjectConfigurationRevision({
      projectId: reboundProjectId,
      sourceKind: "manual",
      sourceEvidence: { kind: "test" },
      normalizedConfiguration: { environments: [], triggers: [] },
      contentHash: "linear-stop-rebound-session-config",
    });
    await database.activateProjectConfigurationRevision(reboundProjectId, reboundRevision.id, [
      {
        provider: "linear",
        connectionId: reboundConnectionId,
        resourceId: "linear-project",
        triggerName: "agent-session",
      },
    ]);
    const newerReboundTurn = await database.acceptLinearEvent({
      linearOrganizationId: "linear-stop-workspace",
      projectId: "linear-project",
      deliveryId: "linear-newer-session-turn-after-tenant-rebind",
      source: "linear.agent_session",
      payload: sessionPayload("session-1", "2026-01-01T00:06:00.000Z"),
      receivedAt: new Date("2026-01-01T00:06:00.000Z"),
    });
    assert.equal(newerReboundTurn.status, "accepted");
    if (newerReboundTurn.status !== "accepted") {
      throw new Error("expected the newer rebound session turn to be accepted");
    }
    await database.createAcceptedLinearTriggerRun({
      organizationId: reboundOrganizationId,
      projectId: reboundProjectId,
      configurationRevisionId: reboundRevision.id,
      providerEventReceiptId: newerReboundTurn.receiptId,
      configuredTriggerName: "agent-session",
      prompt: "Keep going",
      inputs: {},
      triggerContext: {},
      outputContext: {
        provider: "linear",
        linearOrganizationId: "linear-stop-workspace",
        issueId: "issue-1",
        agentSessionId: "session-1",
        threadRootCommentId: null,
      },
      deadlineAt: new Date("2099-01-01T00:00:00.000Z"),
      stepIds: ["work"],
      linearTrigger: {
        kind: "agent_session",
        externalId: "session-1",
        eventOccurredAt: new Date("2026-01-01T00:06:00.000Z"),
      },
    });
    const stoppedAfterTenantRebind = await database.acceptLinearEvent({
      linearOrganizationId: "linear-stop-workspace",
      projectId: "linear-project",
      deliveryId: "linear-stop-session-stopped-after-tenant-rebind",
      source: "linear.agent_session",
      payload: stopPayload("session-1", "2026-01-01T00:05:00.000Z"),
      receivedAt: new Date("2026-01-01T00:07:00.000Z"),
    });
    assert.equal(stoppedAfterTenantRebind.status, "accepted");
    if (stoppedAfterTenantRebind.status !== "accepted") {
      throw new Error("expected rebound session stop event to retain its original authority");
    }
    assert.deepEqual(
      stoppedAfterTenantRebind.events.map((event) => ({
        organizationId: event.organizationId,
        projectId: event.projectId,
        configurationRevisionId: event.configurationRevisionId,
      })),
      [{ organizationId, projectId, configurationRevisionId: revision.id }],
    );
    let staleStopConfirmationAttempts = 0;
    assert.equal(
      await database.confirmLinearAgentSessionStop(
        {
          organizationId,
          providerEventReceiptId: stoppedAfterTenantRebind.receiptId,
          linearOrganizationId: "linear-stop-workspace",
          agentSessionId: "session-1",
          eventOccurredAt: new Date("2026-01-01T00:05:00.000Z"),
        },
        async () => {
          staleStopConfirmationAttempts += 1;
        },
      ),
      false,
    );
    assert.equal(staleStopConfirmationAttempts, 0);
    await database.close();
  }, 120_000);
});

function sessionPayload(agentSessionId: string, occurredAt?: string) {
  return {
    type: "agent_session",
    organizationId: "linear-stop-workspace",
    agentSession: { id: agentSessionId },
    ...(occurredAt === undefined ? {} : { occurredAt }),
  };
}

function stopPayload(agentSessionId: string, occurredAt?: string) {
  return {
    type: "agent_session",
    agentSession: { id: agentSessionId },
    agentActivity: { signal: "stop" },
    ...(occurredAt === undefined ? {} : { occurredAt }),
  };
}

function input(organizationId: string, projectId: string) {
  return {
    organizationId,
    projectId,
    source: "manual.run",
    deliveryId: "same-delivery-key",
    receivedAt: new Date(),
    payload: { authenticatedBy: { kind: "api-key", keyId: `key-${organizationId}` } },
  } as const;
}

async function backendEnds(
  admin: Awaited<ReturnType<typeof createPostgresQueryRuntime>>,
  pid: string,
): Promise<boolean> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const found = await admin.query("select 1 from pg_stat_activity where pid = $1", [pid]);
    if (found.rowCount === 0) return true;
    await delay(100);
  }
  return false;
}
