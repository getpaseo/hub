import { createHmac, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { it, expect } from "vitest";
import { createDatabase } from "../../db/pg.js";
import { embeddedDatabaseRuntime } from "../../db/runtime/index.js";
import { UNLIMITED_TEMPLATE } from "../../entitlements/catalog.js";
import { EntitlementsService } from "../../entitlements/service.js";
import { acceptingAgentValidator } from "../../test-utils/agent-validator.js";
import { OrganizationTriggerStore } from "../../triggers/store.js";
import { webhookYaml } from "../../triggers/webhook/test-fixture.js";
import { kaneoRegistrations } from "./index.js";

it("persists one run with the verified reply target across duplicate Kaneo deliveries", async () => {
  const root = await mkdtemp(join(tmpdir(), "hub-kaneo-"));
  const { runtime, locks } = await embeddedDatabaseRuntime(join(root, "db"));
  try {
    await runtime.migrate();
    const database = createDatabase(runtime, locks);
    await runtime.query(
      "insert into organization (id, name, slug) values ('webhook-org', 'Webhook', 'webhook')",
    );
    const entitlements = new EntitlementsService(database, { seats: async () => 0 });
    await entitlements.stamp("webhook-org", UNLIMITED_TEMPLATE, {
      source: "provisioning",
      planId: null,
    });
    await database.issueEnrollmentToken({
      id: randomUUID(),
      verifier: "test-webhook-enrollment",
      organizationId: "webhook-org",
      expiresAt: new Date(Date.now() + 60_000),
      consumedAt: null,
    });
    await database.enrollDaemon({
      daemonId: randomUUID(),
      idempotencyKey: randomUUID(),
      suggestedSlug: "devbox",
      tokenVerifier: "test-webhook-enrollment",
      serverId: randomUUID(),
      credentialVerifier: "credential",
      permissions: ["hub.execute"],
      now: new Date(),
    });

    const store = new OrganizationTriggerStore(database, "webhook-org", acceptingAgentValidator());
    const { initialWebhookSecret } = await store.save({
      yaml: webhookYaml + "  outputs:\n    kaneo.reply: { max: 1 }\n",
      userId: null,
    });
    const [endpoint] = await database.webhooks.list("webhook-org");
    const secret = "test-signing-secret";
    const task = {
      id: "card",
      title: "Issue",
      number: 1,
      description: "Work",
      projectId: "project",
      status: "active",
    };
    const [registration] = kaneoRegistrations(
      {
        PASEO_HUB_KANEO_ORIGIN: "https://kaneo.test",
        PASEO_HUB_KANEO_PROJECT_ID: task.projectId,
        PASEO_HUB_KANEO_ENDPOINT_ID: endpoint!.endpointId,
        PASEO_HUB_KANEO_ENDPOINT_TOKEN: initialWebhookSecret!,
        PASEO_HUB_KANEO_SECRET: secret,
        PASEO_HUB_KANEO_API_KEY: "key",
        PASEO_HUB_KANEO_STATUS: task.status,
        PASEO_HUB_KANEO_LABEL: "agent",
      },
      database.webhooks,
      entitlements,
      async (url) =>
        Response.json(
          typeof url === "string" && url.includes("/label/") ? [{ name: "agent" }] : task,
        ),
    );
    const body = JSON.stringify({
      event: "task.status_changed",
      timestamp: new Date().toISOString(),
      project: { id: task.projectId },
      task: { id: task.id },
      data: { oldStatus: "todo", newStatus: task.status },
    });
    const post = () =>
      registration!.requests[0]!.handle(
        new Request("https://hub.test/api/integrations/kaneo/events", {
          method: "POST",
          body,
          headers: { "X-Kaneo-Signature": createHmac("sha256", secret).update(body).digest("hex") },
        }),
      );
    const first = await post();
    expect(first.status).toBe(202);
    expect(await (await post()).json()).toEqual(await first.json());
    const runs = await runtime.query("select output_context from trigger_runs");
    expect(runs.rows).toMatchObject([
      {
        output_context: {
          provider: "kaneo",
          taskId: "card",
          projectId: "project",
          endpointId: endpoint!.endpointId,
        },
      },
    ]);
    expect((await runtime.query("select * from workflow_wakeups")).rows).toHaveLength(1);
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});
