import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { createMemoryDatabase } from "../db/memory.js";
import { acceptingAgentValidator } from "../test-utils/agent-validator.js";
import { enrollTestDaemon } from "../test-utils/project-configuration.js";
import { OrganizationTriggerStore } from "../triggers/store.js";
import { createDatabasePublicOperationRepository } from "./database-adapter.js";

describe("public manual-run project resolution", () => {
  it("prefers an organization trigger runtime and retains the legacy project fallback", async () => {
    const database = createMemoryDatabase({ organizationIds: ["org"] });
    await enrollTestDaemon(database, "org");
    const legacy = await database.createProject({
      organizationId: "org",
      name: "Default",
      slug: "default",
      createdByUserId: null,
    });
    const { trigger } = await new OrganizationTriggerStore(
      database,
      "org",
      acceptingAgentValidator(),
    ).save({
      yaml: triggerYaml(true),
      userId: null,
    });
    const repository = createDatabasePublicOperationRepository(database);

    assert.deepEqual(await repository.resolveManualRunProject("org", "deploy", "default"), {
      status: "resolved",
      id: trigger.runtimeProjectId,
    });
    assert.deepEqual(await repository.resolveManualRunProject("org", "legacy", "default"), {
      status: "resolved",
      id: legacy.id,
    });
  });

  it("does not fall through to a legacy project when the organization trigger is disabled", async () => {
    const database = createMemoryDatabase({ organizationIds: ["org"] });
    await enrollTestDaemon(database, "org");
    await database.createProject({
      organizationId: "org",
      name: "Default",
      slug: "default",
      createdByUserId: null,
    });
    await new OrganizationTriggerStore(database, "org", acceptingAgentValidator()).save({
      yaml: triggerYaml(false),
      userId: null,
    });

    assert.deepEqual(
      await createDatabasePublicOperationRepository(database).resolveManualRunProject(
        "org",
        "deploy",
        "default",
      ),
      { status: "disabled" },
    );
  });
});

describe("public trigger execution lookup", () => {
  it("returns a summary only to the execution's organization and exact run and target daemon", async () => {
    const database = createMemoryDatabase({ organizationIds: ["org-a", "org-b"] });
    const execution = await database.insertAgentExecution({
      organizationId: "org-a",
      projectId: "project",
      machineId: null,
      daemonId: "daemon-a",
      triggerContext: {},
      outputContext: {},
      configurationRevisionId: "revision",
      launchIntent: {
        kind: "launch_machine",
        organizationId: "org-a",
        projectId: "project",
        triggerRunId: "run-a",
        triggerName: "demo",
        environmentName: "runner",
        environment: {
          kind: "daemon",
          daemonId: "daemon-a",
          authoredSlug: "runner",
          cwd: "/workspace",
        },
        prompt: "Summarize the event",
        agent: { provider: "codex", mode: "default" },
        allowOutputs: [],
        autoArchive: true,
        background: false,
        triggerContext: {},
        outputContext: {},
        configurationRevisionId: "revision",
        hubConfig: { environments: [], triggers: [] },
      },
    });
    const lookup = { executionId: execution.id, runId: "run-a", daemonId: "daemon-a" };
    const repository = createDatabasePublicOperationRepository(database);
    assert.deepEqual(await repository.readTriggerExecution("org-a", lookup), { state: "pending" });
    await database.transitionAgentExecution(execution.id, "succeeded", {
      result: {
        status: "succeeded",
        summary: "Verified summary",
        output: { private: "not returned" },
      },
    });
    assert.deepEqual(await repository.readTriggerExecution("org-a", lookup), {
      state: "succeeded",
      summary: "Verified summary",
    });
    assert.equal(await repository.readTriggerExecution("org-b", lookup), undefined);
    assert.equal(
      await repository.readTriggerExecution("org-a", { ...lookup, daemonId: "daemon-b" }),
      undefined,
    );
    assert.equal(
      await repository.readTriggerExecution("org-a", { ...lookup, runId: "run-b" }),
      undefined,
    );
  });
});

function triggerYaml(enabled: boolean): string {
  return `name: deploy
enabled: ${String(enabled)}
on:
  manual.run: {}
run:
  target: { daemon: daemon-10000000, cwd: /workspace }
  agent: { provider: codex, mode: full-access }
  prompt: Handle it
`;
}
