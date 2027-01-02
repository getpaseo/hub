import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { withExecutionLink } from "../../agent-executions/reply-link.js";
import type { EntitlementsService } from "../../entitlements/service.js";
import { replyOutputTool } from "../../execution-capabilities/outputs.js";
import { readBoundedRequestBody } from "../../http/request-body.js";
import { handleWebhookDelivery, type WebhookStore } from "../../triggers/webhook/index.js";
import type { ProviderRegistration } from "../registration.js";

const id = z.string().regex(/^[\w-]+$/u);
const configuration = z.object({
  origin: z
    .string()
    .url()
    .refine((value) => new URL(value).protocol === "https:" && new URL(value).origin === value),
  projectId: id,
  endpointId: z.string().regex(/^wh_[\w-]{32}$/u),
  token: z.string().regex(/^whsec_[\w-]{43}$/u),
  secret: z.string().min(16),
  apiKey: z.string().min(1),
  status: z.string().min(1),
  label: z.string().min(1),
});
const transition = z.object({
  timestamp: z.string().datetime(),
  project: z.object({ id }),
  task: z.object({ id }),
  data: z.object({ oldStatus: z.string(), newStatus: z.string() }),
});
const taskSchema = z.object({
  id,
  projectId: id,
  status: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  number: z.number(),
});

export function kaneoRegistrations(
  env: NodeJS.ProcessEnv,
  store: WebhookStore,
  entitlements: EntitlementsService,
  send: typeof fetch = fetch,
): ProviderRegistration[] {
  if (!env["PASEO_HUB_KANEO_ORIGIN"]) return [];
  const result = configuration.safeParse({
    origin: env["PASEO_HUB_KANEO_ORIGIN"],
    projectId: env["PASEO_HUB_KANEO_PROJECT_ID"],
    endpointId: env["PASEO_HUB_KANEO_ENDPOINT_ID"],
    token: env["PASEO_HUB_KANEO_ENDPOINT_TOKEN"],
    secret: env["PASEO_HUB_KANEO_SECRET"],
    apiKey: env["PASEO_HUB_KANEO_API_KEY"],
    status: env["PASEO_HUB_KANEO_STATUS"],
    label: env["PASEO_HUB_KANEO_LABEL"],
  });
  if (!result.success) throw new Error("Invalid Paseo Hub Kaneo configuration");
  const { origin, projectId, endpointId, token, secret, apiKey, status, label } = result.data;
  const target = z.object({
    provider: z.literal("kaneo"),
    origin: z.literal(origin),
    projectId: z.literal(projectId),
    endpointId: z.literal(endpointId),
    taskId: id,
  });
  async function api(path: string, body?: string) {
    const response = await send(origin + "/api/" + path, {
      headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      ...(body === undefined ? {} : { method: "POST", body }),
    });
    if (!response.ok) throw new Error("Kaneo request failed (" + response.status + ")");
    return response;
  }
  async function readTask(taskId: string) {
    const task = taskSchema.parse(await (await api("task/" + taskId)).json());
    return task.id === taskId && task.projectId === projectId ? task : undefined;
  }
  async function handle(request: Request) {
    const signature = request.headers.get("x-kaneo-signature") ?? "";
    if (!/^[a-f0-9]{64}$/u.test(signature)) return new Response(null, { status: 401 });
    const bytes = await readBoundedRequestBody(request, 32 * 1024);
    if (bytes instanceof Response) return bytes;
    const expected = createHmac("sha256", secret).update(bytes).digest();
    if (!timingSafeEqual(expected, Buffer.from(signature, "hex")))
      return new Response(null, { status: 401 });
    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      return new Response(null, { status: 400 });
    }
    const ignored = new Response(null, { status: 204 });
    if (!z.object({ event: z.literal("task.status_changed") }).safeParse(payload).success)
      return ignored;
    const parsed = transition.safeParse(payload);
    if (!parsed.success) return new Response(null, { status: 400 });
    const event = parsed.data;
    if (Math.abs(Date.now() - Date.parse(event.timestamp)) > 300_000)
      return new Response(null, { status: 401 });
    if (
      event.project.id !== projectId ||
      event.data.newStatus !== status ||
      event.data.oldStatus === status
    )
      return ignored;
    const taskId = event.task.id;
    let task;
    try {
      task = await readTask(taskId);
      if (!task || task.status !== status) return ignored;
      const labels = z
        .array(z.object({ name: z.string() }))
        .parse(await (await api("label/task/" + taskId)).json());
      if (!labels.some((item) => item.name === label)) return ignored;
    } catch {
      return new Response(null, { status: 502 });
    }

    // Only the verified delivery can supply a reply target. Never infer one from a generic webhook body.
    const delivery = new Request(request.url, {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
        "idempotency-key": "kaneo-" + createHash("sha256").update(bytes).digest("hex"),
      },
      body: JSON.stringify({ event: "task.status_changed", task, label, ...event.data }),
    });
    return handleWebhookDelivery(delivery, endpointId, store, entitlements, {
      provider: "kaneo",
      origin,
      endpointId,
      projectId,
      taskId,
    });
  }
  return [
    {
      connection: { name: "kaneo", status: () => ({}), actions: {} },
      triggerProviders: [],
      sources: [],
      requests: [{ name: "kaneo.events", handle }],
      outputs: [
        {
          type: "kaneo.reply",
          tool: replyOutputTool,
          available: (context) => target.safeParse(context).success,
          async execute(input) {
            const { taskId } = target.parse(input.outputContext);
            const content = z.string().regex(/\S/u).parse(input.args["content"]);
            const comment = z
              .string()
              .max(10000)
              .parse(withExecutionLink(content, input.openInPaseoUrl));
            if (!(await readTask(taskId)))
              throw new Error("Kaneo task left the configured project");
            const response = await api("activity/comment", JSON.stringify({ taskId, comment }));
            const created = z.object({ id, type: z.literal("comment"), taskId: z.literal(taskId) });
            if (!created.safeParse(await response.json().catch(() => null)).success) {
              throw new Error("Kaneo did not confirm the comment on the triggering task");
            }
          },
        },
      ],
    },
  ];
}
