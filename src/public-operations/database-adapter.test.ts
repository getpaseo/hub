import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  ProjectConfigurationStore,
  validateHubBundleForOrganization,
} from "../configuration/store.js";
import { createMemoryDatabase } from "../db/memory.js";
import { acceptingAgentValidator } from "../test-utils/agent-validator.js";
import { enrollTestDaemon } from "../test-utils/project-configuration.js";
import { OrganizationTriggerStore } from "../triggers/store.js";
import { createDatabasePublicOperationRepository } from "./database-adapter.js";
import { createPublicOperations } from "./index.js";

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

describe("public manual-run dispatch without a run", () => {
  const authorization = {
    kind: "apiKey" as const,
    credentialId: "key",
    organizationId: "org",
    scopes: ["runs:dispatch" as const],
  };

  async function dispatchWith(outcome: { ignoredForActiveSubject?: true }) {
    const database = createMemoryDatabase({ organizationIds: ["org"] });
    await enrollTestDaemon(database, "org");
    await new OrganizationTriggerStore(database, "org", acceptingAgentValidator()).save({
      yaml: triggerYaml(true),
      userId: null,
    });
    const operations = createPublicOperations(createDatabasePublicOperationRepository(database), {
      configurationForProject: (projectId) => new ProjectConfigurationStore(database, projectId),
      validateBundleForOrganization: (organizationId, bundle) =>
        validateHubBundleForOrganization(database, organizationId, bundle),
      dispatchManualEvent: () => Promise.resolve({ providerEventReceiptId: "no-run", ...outcome }),
    });
    return operations.dispatchManualRun(authorization, {
      projectSlug: "default",
      trigger: "deploy",
      actor: "mo",
      deliveryKey: "key-1",
      input: {},
    });
  }

  it("keeps the retry answer when the receipt has no run yet", async () => {
    assert.deepEqual(await dispatchWith({}), { status: "dispatch_conflict" });
  });

  it("says the dispatch was ignored when the subject already has an active run", async () => {
    assert.deepEqual(await dispatchWith({ ignoredForActiveSubject: true }), {
      status: "subject_run_active",
    });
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
