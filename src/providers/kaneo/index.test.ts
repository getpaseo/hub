import { createHmac } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createMemoryDatabase } from "../../db/memory.js";
import { EntitlementsService } from "../../entitlements/service.js";
import { compileTriggerDocument } from "../../triggers/configuration/index.js";
import { webhookYaml } from "../../triggers/webhook/test-fixture.js";
import type { WebhookStore } from "../../triggers/webhook/index.js";
import { kaneoRegistrations } from "./index.js";

const env = {
  PASEO_HUB_KANEO_ORIGIN: "https://kaneo.test",
  PASEO_HUB_KANEO_PROJECT_ID: "project",
  PASEO_HUB_KANEO_ENDPOINT_ID: "wh_" + "a".repeat(32),
  PASEO_HUB_KANEO_ENDPOINT_TOKEN: "whsec_" + "b".repeat(43),
  PASEO_HUB_KANEO_SECRET: "a-test-webhook-secret",
  PASEO_HUB_KANEO_API_KEY: "private-key",
  PASEO_HUB_KANEO_STATUS: "in-progress",
  PASEO_HUB_KANEO_LABEL: "agent",
};
const task = {
  id: "card",
  projectId: "project",
  number: 12,
  title: "Test",
  description: "Details",
  status: "in-progress",
};
function setup() {
  const database = createMemoryDatabase({});
  const service = new EntitlementsService(database, { seats: async () => 0 });
  vi.spyOn(service, "usage").mockResolvedValue({
    meter: "executions.monthly",
    used: 0,
    limit: null,
  });
  const accept = vi
    .fn<WebhookStore["accept"]>()
    .mockResolvedValue({ status: "accepted", runId: "run" });
  const store = { ...database.webhooks, authenticate: async () => "org", accept };
  const send = vi
    .fn<typeof fetch>()
    .mockImplementation(async (url) =>
      Response.json(
        typeof url === "string" && url.includes("/label/") ? [{ name: "agent" }] : task,
      ),
    );
  const [provider] = kaneoRegistrations(env, store, service, send);
  const event = {
    event: "task.status_changed",
    timestamp: new Date().toISOString(),
    project: { id: "project" },
    task: { id: "card" },
    data: { oldStatus: "todo", newStatus: "in-progress" },
  };
  function post(
    changes: Record<string, unknown> = {},
    secret: string | null = env.PASEO_HUB_KANEO_SECRET,
  ) {
    const body = JSON.stringify({ ...event, ...changes });
    return provider!.requests[0]!.handle(
      new Request("https://hub.test/api/integrations/kaneo/events", {
        method: "POST",
        body,
        headers:
          secret === null
            ? {}
            : { "X-Kaneo-Signature": createHmac("sha256", secret).update(body).digest("hex") },
      }),
    );
  }
  return { post, send, accept, reply: provider!.outputs[0]!, store, service };
}

it("requires operator configuration and an explicit output grant", () => {
  const { store, service } = setup();
  expect(kaneoRegistrations({}, store, service)).toEqual([]);
  expect(() => kaneoRegistrations({ ...env, PASEO_HUB_KANEO_SECRET: "" }, store, service)).toThrow(
    /configuration/,
  );
  const yaml = webhookYaml + "  outputs:\n    kaneo.reply: { max: 1 }\n";
  expect(compileTriggerDocument(yaml).events[0]?.steps[0]?.allowOutputs).toMatchObject([
    { type: "kaneo.reply", max: 1 },
  ]);
});
it("rejects forged and expired events and ignores unrelated deliveries before API reads", async () => {
  const { post, send } = setup();
  expect((await post({}, null)).status).toBe(401);
  expect((await post({}, "wrong")).status).toBe(401);
  expect((await post({ padding: "x".repeat(32 * 1024) })).status).toBe(413);
  expect((await post({ timestamp: new Date(0).toISOString() })).status).toBe(401);
  expect((await post({ event: "task.comment_created" })).status).toBe(204);
  expect((await post({ project: { id: "another" } })).status).toBe(204);
  expect((await post({ data: { oldStatus: "todo", newStatus: "done" } })).status).toBe(204);
  expect((await post({ data: { oldStatus: task.status, newStatus: task.status } })).status).toBe(
    204,
  );
  expect((await post({ task: { id: ".." } })).status).toBe(400);
  expect(send).not.toHaveBeenCalled();
});
it("checks current project, status and label and fails closed on API errors", async () => {
  const { post, send, accept } = setup();
  for (const data of [
    { ...task, id: "another" },
    { ...task, status: "done" },
    { ...task, projectId: "another" },
  ]) {
    send.mockResolvedValueOnce(Response.json(data));
    expect((await post()).status).toBe(204);
  }
  send.mockResolvedValueOnce(Response.json(task)).mockResolvedValueOnce(Response.json([]));
  expect((await post()).status).toBe(204);
  send.mockResolvedValueOnce(new Response(null, { status: 403 }));
  expect((await post()).status).toBe(502);
  expect(accept).not.toHaveBeenCalled();
});
it("uses stable delivery keys and scopes the reply to the verified task", async () => {
  const { post, send, accept, reply } = setup();
  expect((await post()).status).toBe(202);
  expect((await post()).status).toBe(202);
  const input = accept.mock.calls[0]![0];
  expect(input.idempotencyKey).toMatch(/^kaneo-[a-f0-9]{64}$/u);
  expect(input.idempotencyKey).toBe(accept.mock.calls[1]![0].idempotencyKey);
  expect(JSON.parse(input.delivery.body)).toMatchObject({ task });
  expect(JSON.stringify(input.delivery)).not.toContain(env.PASEO_HUB_KANEO_API_KEY);
  expect(reply.available?.({ provider: "webhook" })).toBe(false);
  expect(reply.available?.(input.replyTarget)).toBe(true);
  const call = {
    agentExecutionId: "execution",
    toolType: "kaneo.reply",
    args: { content: "Ready", taskId: "other" },
    outputContext: input.replyTarget,
  };
  send.mockClear();
  for (const content of [" \n ", "x".repeat(10_001)]) {
    await expect(reply.execute({ ...call, args: { content } })).rejects.toThrow();
  }
  expect(send).not.toHaveBeenCalled();
  send
    .mockResolvedValueOnce(Response.json(task))
    .mockResolvedValueOnce(Response.json({ id: "comment", taskId: task.id, type: "comment" }));
  await reply.execute(call);
  expect(send).toHaveBeenLastCalledWith(
    "https://kaneo.test/api/activity/comment",
    expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ taskId: "card", comment: "Ready" }),
    }),
  );
  send
    .mockResolvedValueOnce(Response.json(task))
    .mockResolvedValueOnce(Response.json({ id: "comment", taskId: "other", type: "comment" }));
  await expect(reply.execute(call)).rejects.toThrow(/confirm/);
  send.mockResolvedValueOnce(Response.json({ ...task, projectId: "other" }));
  await expect(reply.execute(call)).rejects.toThrow(/left/);
  await expect(
    reply.execute({ ...call, outputContext: { ...input.replyTarget, endpointId: "other" } }),
  ).rejects.toThrow();
});
