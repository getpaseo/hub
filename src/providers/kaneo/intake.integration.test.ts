import { createHmac } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { deriveAgentExecutionCompletionToken } from "../../agent-executions/completion-token.js";
import { createHubApplication } from "../../app.js";
import { OutputExecutorRegistry } from "../../execution-capabilities/outputs.js";
import { takeResponseLifecycle } from "../../http/response-lifecycle.js";
import { authorityWithoutCredentials, fakeDaemonConnection } from "../../test-utils/fake-daemon.js";
import { readMcpMessage } from "../../test-utils/mcp-response.js";
import { createWorkflowV2Fixture } from "../../test-utils/workflow-v2-fixture.js";
import { webhookYaml } from "../../triggers/webhook/test-fixture.js";
import { kaneoRegistrations } from "./index.js";

it("dispatches duplicate signed moves once and requires one reply on the original card", async () => {
  const fx = await createWorkflowV2Fixture();
  onTestFinished(() => fx.close());
  const { database, runtime, entitlements } = fx;
  const { initialWebhookSecret } = await fx.triggerStore.save({
    yaml: webhookYaml + "  outputs:\n    kaneo.reply: { max: 1, required: true }\n",
    userId: fx.userId,
  });
  const [endpoint] = await database.webhooks.list(fx.organizationId);
  const secret = "test-signing-secret";
  const task = {
    id: "card",
    title: "Issue",
    number: 1,
    description: "Work",
    projectId: "project",
    status: "in-progress",
  };
  const comments: unknown[] = [];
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
    async (url, init) => {
      if (url === "https://kaneo.test/api/activity/comment" && typeof init?.body === "string") {
        comments.push(JSON.parse(init.body));
        return Response.json({ id: "comment", taskId: task.id, type: "comment" });
      }
      if (url === "https://kaneo.test/api/label/task/card")
        return Response.json([{ name: "agent" }]);
      if (url === "https://kaneo.test/api/task/card") return Response.json(task);
      throw new Error("Unexpected Kaneo request");
    },
  );
  const body = JSON.stringify({
    event: "task.status_changed",
    timestamp: new Date().toISOString(),
    project: { id: task.projectId },
    task: { id: task.id },
    data: { oldStatus: "to-do", newStatus: task.status },
  });
  const post = () =>
    registration!.requests[0]!.handle(
      new Request("https://hub.test/api/integrations/kaneo/events", {
        method: "POST",
        body,
        headers: { "X-Kaneo-Signature": createHmac("sha256", secret).update(body).digest("hex") },
      }),
    );
  const [first, replay] = await Promise.all([post(), post()]);
  expect([first.status, replay.status]).toEqual([202, 202]);
  const accepted = z
    .object({ runId: z.uuid(), status: z.literal("accepted") })
    .parse(await first.json());
  expect(await replay.json()).toEqual(accepted);
  const runs = await runtime.query("select output_context from trigger_runs");
  expect(runs.rows).toMatchObject([
    {
      output_context: {
        provider: "kaneo",
        taskId: task.id,
        projectId: task.projectId,
        endpointId: endpoint!.endpointId,
      },
    },
  ]);
  expect((await runtime.query("select * from workflow_wakeups")).rows).toHaveLength(1);

  const outputRegistry = new OutputExecutorRegistry();
  outputRegistry.register(registration!.outputs[0]!);
  const prompted = vi.fn();
  const connection = fakeDaemonConnection({ prompted });
  const completionTokenSecret = "test-execution-secret";
  const app = createHubApplication({
    database,
    entitlements,
    outputRegistry,
    completionTokenSecret,
    publicBaseUrl: "http://localhost:3000",
    publicApi: { status: "unavailable" },
    executionAuthority: authorityWithoutCredentials(),
    daemonConnections: { connection: () => connection, dispatchableDaemonIds: () => [fx.daemonId] },
  });
  onTestFinished(() => app.hub.stop());
  await app.hub.processWorkflowOutbox();
  await vi.waitFor(() => expect(prompted).toHaveBeenCalledTimes(1));
  const [step] = await database.listWorkflowStepRunsForTriggerRun(accepted.runId);
  const executionId = z.uuid().parse(step?.agentExecutionId);
  const token = deriveAgentExecutionCompletionToken(completionTokenSecret, executionId);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const response = await app.operations.handleExecutionCapabilities(
      new Request(`http://localhost:3000/agent-executions/${executionId}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      }),
      executionId,
    );
    try {
      return await readMcpMessage(response);
    } finally {
      await takeResponseLifecycle(response)?.onFinish();
    }
  };
  expect(await call("finish_execution")).toMatchObject({
    result: {
      isError: true,
      content: [
        {
          text: "Required output missing: kaneo.reply (call `reply`). Call the named Hub tool, then retry `finish_execution`.",
        },
      ],
    },
  });
  expect(await call("reply", { content: "Test passed", taskId: "other" })).toMatchObject({
    result: { isError: true },
  });
  expect(comments).toEqual([]);
  expect(await call("reply", { content: "Test passed" })).toMatchObject({
    result: { content: [{ text: "Output sent" }] },
  });
  expect(await call("reply", { content: "Again" })).toMatchObject({ result: { isError: true } });
  expect(comments).toEqual([{ taskId: "card", comment: "Test passed" }]);
  expect(await call("finish_execution")).toMatchObject({
    result: { content: [{ text: "Execution finished" }] },
  });
  await app.hub.processWorkflowOutbox();
  expect(await database.findTriggerRunById(accepted.runId)).toMatchObject({ status: "succeeded" });
  expect(await database.findAgentExecutionById(executionId)).toMatchObject({
    outputEmissions: { "kaneo.reply": 1 },
  });
}, 60_000);
