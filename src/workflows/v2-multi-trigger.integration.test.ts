import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { validateWorkflowIR } from "@getpaseo/workflows/ir";
import { describe, it } from "vitest";
import type { AuthServer } from "../auth/server.js";
import { createDispatcherWithEngine } from "../dispatcher/index.js";
import { HomeDashboard } from "../home/dashboard.js";
import { TriggerDocumentError } from "../triggers/configuration/index.js";
import { TriggerDashboard } from "../triggers/dashboard.js";
import { configuredTriggerEvents } from "../triggers/store.js";
import {
  connectGitHub,
  createWorkflowV2Fixture,
  recordLaunches,
  type WorkflowV2Fixture,
} from "../test-utils/workflow-v2-fixture.js";
import { migrateLegacyWorkflowIrTriggers } from "./v2-migration.js";

function makeAccountAuth(organizationId: string, userId: string): AuthServer {
  return {
    handle: () => Promise.resolve(new Response()),
    resources: () => Promise.reject(new Error("unused")),
    resolveOrganizationAccess: () => Promise.reject(new Error("unused")),
    resolveAccount: () =>
      Promise.resolve({
        session: { id: "session-1", activeOrganizationId: organizationId },
        account: { id: userId, name: "Alice", email: "alice@example.test" },
        isInstanceOperator: false,
      }),
    rejectCookieMutation: () => undefined,
    close: () => Promise.resolve(),
  };
}

async function addMemberAndGetSlug(fx: WorkflowV2Fixture): Promise<string> {
  await fx.runtime.query(
    `insert into member (id, organization_id, user_id, role) values ($1, $2, $3, 'owner')`,
    [`mem_${randomUUID()}`, fx.organizationId, fx.userId],
  );
  const { rows } = await fx.runtime.query<{ slug: string }>(
    `select slug from organization where id = $1`,
    [fx.organizationId],
  );
  return rows[0]!.slug;
}

async function deliverGitHubIssueEvent(input: {
  fx: WorkflowV2Fixture;
  installationId: number;
  repositoryId: number;
  projectId: string;
  deliveryId: string;
  action: string;
  issueNumber: number;
  senderLogin: string;
  authorAssociation?: string;
  labelName?: string;
  issueLabels?: readonly string[];
  receivedAt: Date;
}) {
  const accepted = await input.fx.database.acceptGitHubEvent({
    installationId: input.installationId,
    repositoryId: input.repositoryId,
    deliveryId: input.deliveryId,
    source: "github.issues",
    repo: "getpaseo/paseo",
    payload: {
      id: input.deliveryId,
      type: "issues",
      repo: "getpaseo/paseo",
      repositoryId: input.repositoryId,
      installationId: input.installationId,
      createdAt: input.receivedAt.toISOString(),
      payload: {
        action: input.action,
        ...(input.labelName === undefined ? {} : { label: { name: input.labelName } }),
        issue: {
          number: input.issueNumber,
          title: `Issue #${String(input.issueNumber)}`,
          user: { login: input.senderLogin },
          ...(input.authorAssociation === undefined
            ? {}
            : { author_association: input.authorAssociation }),
          labels: (input.issueLabels ?? []).map((name) => ({ name })),
        },
        repository: { id: input.repositoryId, full_name: "getpaseo/paseo" },
        sender: { id: 42, login: input.senderLogin, type: "User" },
      },
    },
    receivedAt: input.receivedAt,
  });
  assert.equal(accepted.status, "accepted");
  const event = accepted.events.find((candidate) => candidate.projectId === input.projectId);
  assert.ok(event !== undefined);
  return { receiptId: accepted.receiptId, event };
}

async function deliverManualRunEvent(input: {
  fx: WorkflowV2Fixture;
  triggerName: string;
  organizationId: string;
  projectId: string;
  deliveryId: string;
  payloadInput?: string | Record<string, unknown>;
  receivedAt: Date;
}) {
  const persisted = await input.fx.database.persistManualEvent({
    organizationId: input.organizationId,
    projectId: input.projectId,
    deliveryId: input.deliveryId,
    source: "manual.run",
    payload: {
      trigger: input.triggerName,
      ...(input.payloadInput === undefined ? {} : { input: input.payloadInput }),
    },
    receivedAt: input.receivedAt,
  });
  assert.equal(persisted.status, "accepted");
  return { receiptId: persisted.event.providerEventReceiptId, event: persisted.event };
}

const FIVE_TRIGGER_WORKFLOW_YAML = `version: 2
name: multi-entry-factory
on:
  - event: github.issue_created
    connection: getpaseo
    filters:
      repo: getpaseo/paseo
      author_associations: [OWNER, MEMBER, CONTRIBUTOR]
    next: triage
  - event: github.issue_label_added
    connection: getpaseo
    filters:
      repo: getpaseo/paseo
      label: factory-v2
      from_users: [boudra]
    next: diagnose
  - event: github.issue_label_added
    connection: getpaseo
    filters:
      repo: getpaseo/paseo
      label: triaged
      labels: [bug]
      from_users: [boudra]
    next: fix
  - event: github.issue_label_added
    connection: getpaseo
    filters:
      repo: getpaseo/paseo
      label: factory-v2
      from_users: [boudra, alice]
    next: fallback
  - event: manual.run
    next: diagnose
states:
  triage:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "triage:#\${{ event.issue.number }}"
    on:
      ok:
        terminal: done
  diagnose:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "diagnose:#\${{ event.issue.number ?? 'manual' }}"
    on:
      ok:
        terminal: done
  fix:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "fix:#\${{ event.issue.number }}"
    on:
      ok:
        terminal: done
  fallback:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "fallback:#\${{ event.issue.number }}"
    on:
      ok:
        terminal: done
`;

describe("Workflows v2 multi-trigger (PGlite)", () => {
  it("deploys a version: 2 workflow with two GitHub events on the same repository and deduplicates dashboard events", async () => {
    const fx = await createWorkflowV2Fixture();
    await connectGitHub(fx);

    const yaml = `version: 2
name: two-events-same-repo
on:
  - event: github.issue_created
    connection: getpaseo
    filters:
      repo: getpaseo/paseo
      author_associations: [OWNER, MEMBER]
    next: triage
  - event: github.issue_label_added
    connection: getpaseo
    filters:
      repo: getpaseo/paseo
      label: factory-v2
      from_users: [boudra]
    next: diagnose
  - event: github.issue_label_added
    connection: getpaseo
    filters:
      repo: getpaseo/paseo
      label: hotfix
      from_users: [boudra]
    next: diagnose
states:
  triage:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Triage"
    on:
      ok:
        terminal: done
  diagnose:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Diagnose"
    on:
      ok:
        terminal: done
`;

    const { trigger } = await fx.triggerStore.save({ yaml, userId: fx.userId });
    assert.equal(trigger.name, "two-events-same-repo");

    const revision = await fx.triggerStore.activeRevision(trigger);
    assert.deepEqual(configuredTriggerEvents(trigger.format, revision), [
      "github.issue_created",
      "github.issue_label_added",
    ]);

    const { rows: orgRoutes } = await fx.runtime.query<{ configured_event_name: string }>(
      `select configured_event_name from organization_trigger_routes where trigger_id = $1 order by configured_event_name`,
      [trigger.id],
    );
    assert.deepEqual(
      orgRoutes.map((row) => row.configured_event_name),
      ["github.issue_created", "github.issue_label_added"],
    );

    const { rows: projectRoutes } = await fx.runtime.query<{ trigger_name: string }>(
      `select trigger_name from project_trigger_routes where project_id = $1`,
      [trigger.runtimeProjectId],
    );
    assert.deepEqual(
      projectRoutes.map((row) => row.trigger_name),
      ["two-events-same-repo"],
    );
  });

  it("refuses map-shaped version: 2 files, empty lists, unreachable duplicates, and reports list-indexed error paths", async () => {
    const fx = await createWorkflowV2Fixture();
    await connectGitHub(fx);

    const expectError = async (yaml: string): Promise<TriggerDocumentError> => {
      try {
        await fx.triggerStore.validate(yaml);
      } catch (error) {
        assert.ok(error instanceof TriggerDocumentError);
        return error;
      }
      throw new Error("expected TriggerDocumentError");
    };

    const hasPath = (error: TriggerDocumentError, expected: readonly (string | number)[]) =>
      error.issues.some((issue) => {
        try {
          assert.deepEqual(issue.path, expected);
          return true;
        } catch {
          return false;
        }
      });

    // Old map-shaped version: 2 file is refused cleanly.
    const mapError = await expectError(`version: 2
name: legacy-map
on:
  manual.run: {}
initial: work
states:
  work:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Work"
    on:
      ok:
        terminal: done
`);
    assert.ok(
      mapError.issues.some(
        (issue) =>
          issue.path.length === 1 &&
          issue.path[0] === "on" &&
          issue.message.includes('"on" must be a list of triggers, each with an "event"'),
      ),
    );

    // Empty trigger list is refused cleanly.
    const emptyError = await expectError(`version: 2
name: empty-list
on: []
states:
  work:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Work"
    on:
      ok:
        terminal: done
`);
    assert.ok(hasPath(emptyError, ["on"]));

    // Invalid next step reports indexed path ["on", 1, "next"] with a numeric index segment.
    const badNextError = await expectError(`version: 2
name: bad-next
on:
  - event: manual.run
    next: work
  - event: github.issue_created
    connection: getpaseo
    filters:
      repo: getpaseo/paseo
      author_associations: [OWNER]
    next: missing_step
states:
  work:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Work"
    on:
      ok:
        terminal: done
`);
    assert.ok(hasPath(badNextError, ["on", 1, "next"]));

    // Unknown repo reports indexed path ["on", 1, "filters", "repo"] with a numeric index segment.
    const badRepoError = await expectError(`version: 2
name: bad-repo
on:
  - event: manual.run
    next: work
  - event: github.issue_created
    connection: getpaseo
    filters:
      repo: getpaseo/missing
      author_associations: [OWNER]
    next: work
states:
  work:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Work"
    on:
      ok:
        terminal: done
`);
    assert.ok(hasPath(badRepoError, ["on", 1, "filters", "repo"]));

    // Duplicate unconditioned manual.run is refused at ["on", 1].
    const dupManualError = await expectError(`version: 2
name: dup-manual
on:
  - event: manual.run
    next: work
  - event: manual.run
    next: work
states:
  work:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Work"
    on:
      ok:
        terminal: done
`);
    assert.ok(
      dupManualError.issues.some((issue) => {
        try {
          assert.deepEqual(issue.path, ["on", 1]);
          return issue.message.includes('earlier "manual.run" trigger always matches first');
        } catch {
          return false;
        }
      }),
    );

    // manual.run with connection is rejected so it cannot shadow a following manual.run entry.
    const manualConnectionError = await expectError(`version: 2
name: manual-connection
on:
  - event: manual.run
    connection: getpaseo
    next: deploy
  - event: manual.run
    next: preview
states:
  deploy:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Deploy"
    on:
      ok:
        terminal: done
  preview:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Preview"
    on:
      ok:
        terminal: done
`);
    assert.ok(hasPath(manualConnectionError, ["on", 0, "connection"]));
  });

  it("deduplicates connection-wide routes when filters.repo is omitted", async () => {
    const fx = await createWorkflowV2Fixture();
    await connectGitHub(fx);

    const yaml = `version: 2
name: connection-wide-dedupe
on:
  - event: github.issue_label_added
    connection: getpaseo
    filters:
      label: a
      from_users: [alice]
    next: work
  - event: github.issue_label_added
    connection: getpaseo
    filters:
      label: b
      from_users: [bob]
    next: work
states:
  work:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Work"
    on:
      ok:
        terminal: done
`;
    const { trigger } = await fx.triggerStore.save({ yaml, userId: fx.userId });

    const { rows: orgRoutes } = await fx.runtime.query<{
      configured_event_name: string;
      resource_id: string | null;
    }>(
      `select configured_event_name, resource_id from organization_trigger_routes where trigger_id = $1`,
      [trigger.id],
    );
    assert.deepEqual(orgRoutes, [
      { configured_event_name: "github.issue_label_added", resource_id: null },
    ]);

    const { rows: projectRoutes } = await fx.runtime.query<{
      trigger_name: string;
      resource_id: string | null;
    }>(`select trigger_name, resource_id from project_trigger_routes where project_id = $1`, [
      trigger.runtimeProjectId,
    ]);
    assert.deepEqual(projectRoutes, [
      { trigger_name: "connection-wide-dedupe", resource_id: null },
    ]);
  });

  it("routes a 5-trigger workflow with declaration-order first-match-wins, drops unmatched events/filters, and handles manual.run", async () => {
    const fx = await createWorkflowV2Fixture();
    const { installationId, repositoryId } = await connectGitHub(fx);

    const { trigger } = await fx.triggerStore.save({
      yaml: FIVE_TRIGGER_WORKFLOW_YAML,
      userId: fx.userId,
    });
    const activeRevision = await fx.database.findActiveProjectConfiguration(
      trigger.runtimeProjectId,
    );
    assert.ok(activeRevision !== undefined);

    const { launched, dispatchLaunchMachineIntent } = recordLaunches(fx);
    const now = new Date("2026-12-30T10:00:00.000Z");
    const { handler, v2Engine } = createDispatcherWithEngine({
      database: fx.database,
      entitlements: fx.entitlements,
      dispatchableDaemonIds: () => [fx.daemonId],
      now: () => now,
      dispatchLaunchMachineIntent,
    });

    // 1. github.issue_created -> triage
    const created = await deliverGitHubIssueEvent({
      fx,
      installationId,
      repositoryId,
      projectId: trigger.runtimeProjectId,
      deliveryId: "mt-created",
      action: "opened",
      issueNumber: 101,
      senderLogin: "alice",
      authorAssociation: "CONTRIBUTOR",
      receivedAt: now,
    });
    await handler(created.event);
    await v2Engine.processAvailable();
    assert.equal(launched.length, 1);
    assert.equal(launched[0]?.prompt, "triage:#101");

    // 2. github.issue_label_added (factory-v2 from boudra) matches trigger index 1 (diagnose), NOT index 3 (fallback)
    const labeledFactory = await deliverGitHubIssueEvent({
      fx,
      installationId,
      repositoryId,
      projectId: trigger.runtimeProjectId,
      deliveryId: "mt-factory-boudra",
      action: "labeled",
      issueNumber: 102,
      senderLogin: "boudra",
      labelName: "factory-v2",
      receivedAt: now,
    });
    await handler(labeledFactory.event);
    await v2Engine.processAvailable();
    assert.equal(launched.length, 2);
    assert.equal(launched[1]?.prompt, "diagnose:#102");
    const { rows: runsForReceipt } = await fx.runtime.query<{ count: string }>(
      `select count(*)::text as count from trigger_runs where provider_event_receipt_id = $1`,
      [labeledFactory.receiptId],
    );
    assert.equal(runsForReceipt[0]?.count, "1");

    // 3. github.issue_label_added (triaged + bug from boudra) -> fix
    const labeledBug = await deliverGitHubIssueEvent({
      fx,
      installationId,
      repositoryId,
      projectId: trigger.runtimeProjectId,
      deliveryId: "mt-triaged-bug",
      action: "labeled",
      issueNumber: 103,
      senderLogin: "boudra",
      labelName: "triaged",
      issueLabels: ["triaged", "bug"],
      receivedAt: now,
    });
    await handler(labeledBug.event);
    await v2Engine.processAvailable();
    assert.equal(launched.length, 3);
    assert.equal(launched[2]?.prompt, "fix:#103");

    // 4. github.issue_label_added (factory-v2 from alice) skips index 1 and matches index 3 -> fallback
    const labeledAlice = await deliverGitHubIssueEvent({
      fx,
      installationId,
      repositoryId,
      projectId: trigger.runtimeProjectId,
      deliveryId: "mt-factory-alice",
      action: "labeled",
      issueNumber: 104,
      senderLogin: "alice",
      labelName: "factory-v2",
      receivedAt: now,
    });
    await handler(labeledAlice.event);
    await v2Engine.processAvailable();
    assert.equal(launched.length, 4);
    assert.equal(launched[3]?.prompt, "fallback:#104");

    // 5. manual.run -> diagnose
    const manual = await deliverManualRunEvent({
      fx,
      triggerName: trigger.name,
      organizationId: fx.organizationId,
      projectId: trigger.runtimeProjectId,
      deliveryId: "mt-manual",
      receivedAt: now,
    });
    await handler(manual.event);
    await v2Engine.processAvailable();
    assert.equal(launched.length, 5);
    assert.equal(launched[4]?.prompt, "diagnose:#manual");

    // Unmatched filters -> trigger_filters_rejected
    const rejectedFilter = await deliverGitHubIssueEvent({
      fx,
      installationId,
      repositoryId,
      projectId: trigger.runtimeProjectId,
      deliveryId: "mt-unmatched-filter",
      action: "labeled",
      issueNumber: 105,
      senderLogin: "stranger",
      labelName: "factory-v2",
      receivedAt: now,
    });
    await handler(rejectedFilter.event);
    const rejectedReceipt = await fx.database.findProviderEventReceiptById(
      rejectedFilter.receiptId,
    );
    assert.equal(rejectedReceipt?.droppedReason, "trigger_filters_rejected");

    // Unmatched event -> no_trigger_for_source
    const unmatchedEvent = await deliverGitHubIssueEvent({
      fx,
      installationId,
      repositoryId,
      projectId: trigger.runtimeProjectId,
      deliveryId: "mt-unmatched-event",
      action: "closed",
      issueNumber: 106,
      senderLogin: "boudra",
      receivedAt: now,
    });
    await handler(unmatchedEvent.event);
    const unmatchedReceipt = await fx.database.findProviderEventReceiptById(
      unmatchedEvent.receiptId,
    );
    assert.equal(unmatchedReceipt?.droppedReason, "no_trigger_for_source");

    assert.equal(launched.length, 5);
  });

  it("refuses manual.run when no manual.run trigger is declared", async () => {
    const fx = await createWorkflowV2Fixture();
    await connectGitHub(fx);

    const yaml = `version: 2
name: github-only
on:
  - event: github.issue_created
    connection: getpaseo
    filters:
      repo: getpaseo/paseo
      author_associations: [OWNER]
    next: triage
states:
  triage:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Triage"
    on:
      ok:
        terminal: done
`;
    const { trigger } = await fx.triggerStore.save({ yaml, userId: fx.userId });
    const activeRevision = await fx.database.findActiveProjectConfiguration(
      trigger.runtimeProjectId,
    );
    assert.ok(activeRevision !== undefined);

    const { launched, dispatchLaunchMachineIntent } = recordLaunches(fx);
    const now = new Date("2026-12-30T10:00:00.000Z");
    const { handler, v2Engine } = createDispatcherWithEngine({
      database: fx.database,
      entitlements: fx.entitlements,
      dispatchableDaemonIds: () => [fx.daemonId],
      now: () => now,
      dispatchLaunchMachineIntent,
    });

    const manual = await deliverManualRunEvent({
      fx,
      triggerName: trigger.name,
      organizationId: fx.organizationId,
      projectId: trigger.runtimeProjectId,
      deliveryId: "mt-no-manual",
      receivedAt: now,
    });
    await handler(manual.event);
    await v2Engine.processAvailable();
    assert.equal(launched.length, 0);
    const receipt = await fx.database.findProviderEventReceiptById(manual.receiptId);
    assert.equal(receipt?.droppedReason, "no_trigger_for_source");
  });

  it("preserves each queued run's per-trigger entry state across subject conflicts (ignore, queue, cancel_previous)", async () => {
    const fx = await createWorkflowV2Fixture();
    const { installationId, repositoryId } = await connectGitHub(fx);

    const makeYaml = (name: string, policy: "ignore" | "queue" | "cancel_previous") => `version: 2
name: ${name}
on:
  - event: github.issue_created
    connection: getpaseo
    filters:
      repo: getpaseo/paseo
      author_associations: [OWNER]
    next: triage
  - event: github.issue_label_added
    connection: getpaseo
    filters:
      repo: getpaseo/paseo
      label: factory-v2
      from_users: [boudra]
    next: diagnose
subject:
  key: "issue-\${{ event.issue.number }}"
  on_conflict: ${policy}
states:
  triage:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "triage:#\${{ event.issue.number }}"
    on:
      ok:
        terminal: done
  diagnose:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "diagnose:#\${{ event.issue.number }}"
    on:
      ok:
        terminal: done
`;

    const now = new Date("2026-12-30T10:00:00.000Z");
    const { launched, dispatchLaunchMachineIntent } = recordLaunches(fx);
    const { handler, v2Engine } = createDispatcherWithEngine({
      database: fx.database,
      entitlements: fx.entitlements,
      dispatchableDaemonIds: () => [fx.daemonId],
      now: () => now,
      dispatchLaunchMachineIntent,
    });

    // Queue: first run starts at triage, second queues with current_state = diagnose.
    const queued = await fx.triggerStore.save({
      yaml: makeYaml("conflict-queue", "queue"),
      userId: fx.userId,
    });
    const q1 = await deliverGitHubIssueEvent({
      fx,
      installationId,
      repositoryId,
      projectId: queued.trigger.runtimeProjectId,
      deliveryId: "q-1",
      action: "opened",
      issueNumber: 1,
      senderLogin: "boudra",
      authorAssociation: "OWNER",
      receivedAt: now,
    });
    await handler(q1.event);
    await v2Engine.processAvailable();
    assert.equal(launched.length, 1);
    assert.equal(launched[0]?.prompt, "triage:#1");

    const q2 = await deliverGitHubIssueEvent({
      fx,
      installationId,
      repositoryId,
      projectId: queued.trigger.runtimeProjectId,
      deliveryId: "q-2",
      action: "labeled",
      issueNumber: 1,
      senderLogin: "boudra",
      labelName: "factory-v2",
      receivedAt: now,
    });
    await handler(q2.event);
    await v2Engine.processAvailable();

    const { rows: queuedRows } = await fx.runtime.query<{ status: string; current_state: string }>(
      `select status, current_state from trigger_runs where provider_event_receipt_id = $1`,
      [q2.receiptId],
    );
    assert.deepEqual(queuedRows, [{ status: "queued", current_state: "diagnose" }]);

    // Complete q1 -> q2 dequeues and launches diagnose:#1 (not triage:#1).
    const firstStepRunId = launched[0]?.workflowStepRunId;
    assert.ok(firstStepRunId !== undefined);
    const exec1 = await fx.database.findAgentExecutionByWorkflowStepRunId(firstStepRunId);
    assert.ok(exec1 !== undefined);
    await fx.database.completeWorkflowAgentExecution({
      executionId: exec1.id,
      executionStatus: "succeeded",
      stepStatus: "succeeded",
      result: { output: {} },
      stepOutput: {},
      observedAt: now,
    });
    await v2Engine.processAvailable();
    assert.equal(launched.length, 2);
    assert.equal(launched[1]?.prompt, "diagnose:#1");

    // Ignore: second event does not create a run.
    const ignored = await fx.triggerStore.save({
      yaml: makeYaml("conflict-ignore", "ignore"),
      userId: fx.userId,
    });
    const i1 = await deliverGitHubIssueEvent({
      fx,
      installationId,
      repositoryId,
      projectId: ignored.trigger.runtimeProjectId,
      deliveryId: "i-1",
      action: "opened",
      issueNumber: 2,
      senderLogin: "boudra",
      authorAssociation: "OWNER",
      receivedAt: now,
    });
    await handler(i1.event);
    await v2Engine.processAvailable();
    const i2 = await deliverGitHubIssueEvent({
      fx,
      installationId,
      repositoryId,
      projectId: ignored.trigger.runtimeProjectId,
      deliveryId: "i-2",
      action: "labeled",
      issueNumber: 2,
      senderLogin: "boudra",
      labelName: "factory-v2",
      receivedAt: now,
    });
    await handler(i2.event);
    await v2Engine.processAvailable();
    const { rows: ignoredRows } = await fx.runtime.query<{ count: string }>(
      `select count(*)::text as count from trigger_runs where provider_event_receipt_id = $1`,
      [i2.receiptId],
    );
    assert.equal(ignoredRows[0]?.count, "0");

    // cancel_previous: second run cancels the first and starts at diagnose.
    const cancelling = await fx.triggerStore.save({
      yaml: makeYaml("conflict-cancel", "cancel_previous"),
      userId: fx.userId,
    });
    const c1 = await deliverGitHubIssueEvent({
      fx,
      installationId,
      repositoryId,
      projectId: cancelling.trigger.runtimeProjectId,
      deliveryId: "c-1",
      action: "opened",
      issueNumber: 3,
      senderLogin: "boudra",
      authorAssociation: "OWNER",
      receivedAt: now,
    });
    await handler(c1.event);
    await v2Engine.processAvailable();
    const c2 = await deliverGitHubIssueEvent({
      fx,
      installationId,
      repositoryId,
      projectId: cancelling.trigger.runtimeProjectId,
      deliveryId: "c-2",
      action: "labeled",
      issueNumber: 3,
      senderLogin: "boudra",
      labelName: "factory-v2",
      receivedAt: now,
    });
    await handler(c2.event);
    await v2Engine.processAvailable();
    assert.equal(launched.at(-1)?.prompt, "diagnose:#3");
    const { rows: cancelledRows } = await fx.runtime.query<{ status: string }>(
      `select status from trigger_runs where provider_event_receipt_id = $1`,
      [c1.receiptId],
    );
    assert.equal(cancelledRows[0]?.status, "cancelled");
  });

  it("idempotently converts stored 0.5.0 workflow_ir maps to lists, leaves version: 1 rows untouched, and loads on Triggers and Home", async () => {
    const fx = await createWorkflowV2Fixture();
    await connectGitHub(fx);
    const orgSlug = await addMemberAndGetSlug(fx);

    // Save a version: 1 trigger (workflow_ir must stay null).
    const v1Yaml = `name: legacy-v1
on:
  manual.run: {}
run:
  target:
    daemon: devbox
    cwd: /workspace/app
  agent:
    provider: codex
  prompt: "Run v1"
`;
    const { trigger: v1Trigger } = await fx.triggerStore.save({ yaml: v1Yaml, userId: fx.userId });

    // Save a version: 2 trigger, then rewrite its stored workflow_ir into the 0.5.0 object-map shape.
    const v2Yaml = `version: 2
name: legacy-v2
on:
  - event: github.issue_label_added
    connection: getpaseo
    filters:
      repo: getpaseo/paseo
      label: factory-v2
      from_users: [boudra]
    next: triage
  - event: manual.run
    next: triage
states:
  triage:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Triage"
    on:
      ok:
        terminal: done
`;
    const { trigger: v2Trigger } = await fx.triggerStore.save({ yaml: v2Yaml, userId: fx.userId });
    const v2Rev = await fx.triggerStore.activeRevision(v2Trigger);
    assert.ok(v2Rev.workflowIr !== null);
    const { on: _on, ...restIr } = v2Rev.workflowIr;
    const old050Ir = {
      ...restIr,
      initial: "triage",
      on: {
        "github.issue_label_added": {
          connection: "getpaseo",
          filters: { repo: "getpaseo/paseo", label: "factory-v2", from_users: ["boudra"] },
        },
        "manual.run": {},
      },
    };
    await fx.runtime.query(
      `update organization_trigger_revisions set workflow_ir = $1::jsonb where id = $2`,
      [JSON.stringify(old050Ir), v2Rev.id],
    );
    await fx.runtime.query(
      `update project_configuration_revisions set workflow_ir = $1::jsonb where project_id = $2`,
      [JSON.stringify(old050Ir), v2Trigger.runtimeProjectId],
    );

    // Also save an already-converted 0.6.0 workflow to prove it is skipped untouched.
    const modernYaml = `version: 2
name: modern-v2
on:
  - event: manual.run
    next: work
states:
  work:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Work"
    on:
      ok:
        terminal: done
`;
    await fx.triggerStore.save({ yaml: modernYaml, userId: fx.userId });

    const firstPass = await migrateLegacyWorkflowIrTriggers(fx.runtime);
    assert.deepEqual(firstPass, { organizationRevisions: 1, projectRevisions: 1 });

    // Second pass is a strict no-op.
    const secondPass = await migrateLegacyWorkflowIrTriggers(fx.runtime);
    assert.deepEqual(secondPass, { organizationRevisions: 0, projectRevisions: 0 });

    // Converted rows pass validateWorkflowIR and have no `initial` key.
    const convertedOrgRev = await fx.triggerStore.activeRevision(v2Trigger);
    assert.ok(convertedOrgRev.workflowIr !== null);
    assert.ok(Array.isArray(convertedOrgRev.workflowIr.on));
    assert.equal("initial" in convertedOrgRev.workflowIr, false);
    validateWorkflowIR(convertedOrgRev.workflowIr);
    // jsonb orders object keys by length then lexicographically, so `manual.run` precedes `github.issue_label_added`.
    assert.deepEqual(convertedOrgRev.workflowIr.on, [
      {
        event: "manual.run",
        next: "triage",
      },
      {
        connection: "getpaseo",
        filters: { repo: "getpaseo/paseo", label: "factory-v2", from_users: ["boudra"] },
        event: "github.issue_label_added",
        next: "triage",
      },
    ]);

    const convertedProjectRev = await fx.database.findActiveProjectConfiguration(
      v2Trigger.runtimeProjectId,
    );
    assert.ok(convertedProjectRev?.workflowIr !== null && convertedProjectRev !== undefined);
    validateWorkflowIR(convertedProjectRev.workflowIr);

    // version: 1 row is completely untouched.
    const v1RevAfter = await fx.triggerStore.activeRevision(v1Trigger);
    assert.equal(v1RevAfter.workflowIr, null);
    assert.equal(v1RevAfter.yaml, v1Yaml);

    // Triggers and Home dashboards load cleanly with the converted row.
    const auth = makeAccountAuth(fx.organizationId, fx.userId);
    const request = new Request(`https://hub.test/o/${orgSlug}/triggers`);
    const triggerDashboard = new TriggerDashboard(fx.database, auth, {
      validateAgentConfiguration: async () => ({ valid: true as const }),
    });
    const triggersSnapshot = await triggerDashboard.snapshot(request, orgSlug);
    const migratedTriggerView = triggersSnapshot.triggers.find((item) => item.id === v2Trigger.id);
    assert.ok(migratedTriggerView !== undefined);
    assert.equal(migratedTriggerView.event, "manual.run");

    const homeDashboard = new HomeDashboard(fx.database, auth, () => true);
    const homeSnapshot = await homeDashboard.snapshot(request, orgSlug, "7d");
    const migratedHomeView = homeSnapshot.triggers.find((item) => item.id === v2Trigger.id);
    assert.ok(migratedHomeView !== undefined);
    assert.deepEqual(migratedHomeView.events, ["manual.run", "github.issue_label_added"]);
  });
});
