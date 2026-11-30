import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  HubExecutionAgentStreamEventSchema,
  HubExecutionAgentSnapshotSchema,
} from "../../hub/protocol.js";
import type { DaemonCreateAgentOptions, DaemonAgentStreamEvent } from "../protocol.js";
import { DaemonResponseLostError } from "../protocol.js";

const SnapshotSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  status: HubExecutionAgentSnapshotSchema.shape.status,
  archivedAt: z.unknown().optional(),
});
export type AgentSnapshot = z.infer<typeof SnapshotSchema>;
export type AgentEvent =
  | { type: "agent_update" | "agent_snapshot"; agent: AgentSnapshot; timestamp: string }
  | { type: "agent_stream"; agentId: string; event: DaemonAgentStreamEvent; timestamp: string };
export interface AgentConnection {
  create(
    key: string,
    options: DaemonCreateAgentOptions,
    timeoutMs?: number,
  ): Promise<AgentSnapshot>;
  get(agentId: string): Promise<AgentSnapshot>;
  send(agentId: string, messageId: string, text: string, timeoutMs?: number): Promise<void>;
  restore(workspaceId: string, timeoutMs?: number): Promise<boolean>;
  control(agentId: string, workspaceId: string, action: "interrupt" | "archive"): Promise<void>;
  watch(agentId: string, listener: (event: AgentEvent) => void): Promise<() => void>;
}

const EnvelopeSchema = z.object({
  type: z.literal("session"),
  message: z.object({
    type: z.string(),
    payload: z.record(z.string(), z.unknown()),
  }),
});
const ResultSchema = z
  .object({ error: z.string().nullable().optional(), accepted: z.boolean().optional() })
  .passthrough();

export class DaemonAgentError extends Error {}

class DaemonAgentCreateError extends DaemonAgentError {
  constructor(
    message: string,
    private readonly code: unknown,
  ) {
    super(message);
  }

  isToolPolicyUnsupported(provider: string): boolean {
    if (this.code === "tool_policy_unsupported") return true;
    if (this.code !== "unknown" && this.code !== undefined) return false;
    // Released daemons flatten provider errors to "unknown" on the create status response.
    return [
      // Built-in providers without exact tool grants.
      `Provider '${provider}' cannot preapprove exact MCP tools for unattended execution`,
      // Plugin providers that do not declare the permission.tool_policy capability.
      "Provider does not support permission.tool_policy",
      `Provider '${provider}' cannot preapprove exact MCP tools: its connection does not offer permission.tool_policy`,
    ].some((message) => this.message === message || this.message.startsWith(`${message}; `));
  }
}

/** The ordinary daemon protocol. This channel knows nothing about Hub executions or triggers. */
export class DaemonAgents implements AgentConnection {
  private supported = false;
  private readonly pending = new Map<
    string,
    { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }
  >();
  private readonly listeners = new Map<string, Set<(event: AgentEvent) => void>>();
  private observing = false;
  constructor(
    private readonly sendFrame: (frame: string) => void,
    private readonly now: () => Date = () => new Date(),
    private readonly reportFailure: (error: unknown, operation: string) => void = () => {},
  ) {}

  receive(value: unknown): boolean {
    const envelope = EnvelopeSchema.safeParse(value);
    if (!envelope.success) return false;
    const { type, payload } = envelope.data.message;
    if (type === "server_info" || (type === "status" && payload["status"] === "server_info")) {
      const features = z
        .object({ hubAgentRpc: z.literal(true), agentRequestReceipts: z.literal(true) })
        .safeParse(payload["features"]);
      this.supported = features.success;
      return false;
    }
    const requestId = payload["requestId"];
    const pending = typeof requestId === "string" ? this.pending.get(requestId) : undefined;
    if (pending) {
      if (type === "status" && payload["status"] === "agent_create_failed") {
        pending.reject(
          new DaemonAgentCreateError(
            z.string().catch("Daemon request rejected").parse(payload["error"]),
            payload["errorCode"],
          ),
        );
      } else if (type === "rpc_error") {
        pending.reject(
          new DaemonAgentError(z.string().catch("Daemon request rejected").parse(payload["error"])),
        );
      } else pending.resolve(payload);
      return true;
    }
    if (type === "agent_update" && payload["kind"] === "upsert") {
      const agent = SnapshotSchema.safeParse(payload["agent"]);
      if (agent.success)
        this.emit(agent.data.id, { type, agent: agent.data, timestamp: this.now().toISOString() });
      return true;
    }
    if (type === "agent_stream") {
      const stream = z
        .object({
          agentId: z.string(),
          timestamp: z.string(),
          event: HubExecutionAgentStreamEventSchema,
        })
        .safeParse(payload);
      if (stream.success)
        this.emit(stream.data.agentId, {
          type,
          ...stream.data,
          timestamp: this.now().toISOString(),
        });
      return true;
    }
    return false;
  }

  close(): void {
    for (const pending of this.pending.values()) pending.reject(new DaemonResponseLostError());
    this.pending.clear();
    this.listeners.clear();
  }

  async create(
    key: string,
    options: DaemonCreateAgentOptions,
    timeoutMs?: number,
  ): Promise<AgentSnapshot> {
    const { toolPolicy } = options;
    const config = {
      provider: options.provider,
      title: options.title,
      cwd: options.cwd,
      model: options.model,
      modeId: options.mode,
      thinkingOptionId: options.thinkingOptionId,
      providerOptions: options.providerOptions,
      mcpServers: options.mcpServers,
    };
    const request = {
      type: "create_agent_request",
      idempotencyKey: key,
      config: { ...config, toolPolicy },
      env: options.env,
      worktree: options.worktree,
      background: options.background,
    };
    const response = await this.request(request, timeoutMs).catch((error: unknown) => {
      if (
        toolPolicy === undefined ||
        !(error instanceof DaemonAgentCreateError) ||
        !error.isToolPolicyUnsupported(config.provider)
      ) {
        throw error;
      }
      // The daemon fingerprints the configuration even when creation failed before agent startup.
      return this.request(
        { ...request, idempotencyKey: `${key}:without-tool-policy`, config },
        timeoutMs,
      );
    });
    const agent = SnapshotSchema.parse(response["agent"]);
    if (options.workspaceTitle !== undefined)
      await this.titleWorkspace(agent.workspaceId, options.workspaceTitle);
    return agent;
  }
  /**
   * The daemon takes no workspace title on create and never auto-names a workspace whose agent
   * starts without a prompt, so the workspace is titled after the agent exists. The agent is
   * already created and titled, so a failure here is reported and the dispatch continues.
   */
  private async titleWorkspace(workspaceId: string, title: string): Promise<void> {
    try {
      await this.request({ type: "workspace.title.set.request", workspaceId, title });
    } catch (error) {
      this.reportFailure(error, "daemon.workspace.title.set");
    }
  }
  async get(agentId: string): Promise<AgentSnapshot> {
    const response = await this.request({ type: "fetch_agent_request", agentId });
    if (response["agent"] === null)
      throw new DaemonAgentError(
        "Continuation agent was deleted; use a new key or choose a new agent",
      );
    return SnapshotSchema.parse(response["agent"]);
  }
  async send(agentId: string, messageId: string, text: string, timeoutMs?: number): Promise<void> {
    await this.request(
      {
        type: "send_agent_message_request",
        agentId,
        messageId,
        text,
        activeTurnBehavior: "steer",
      },
      timeoutMs,
    );
  }
  async restore(workspaceId: string, timeoutMs?: number): Promise<boolean> {
    const result = await this.request({ type: "workspace.recovery.inspect.request", workspaceId });
    const state = z
      .object({ kind: z.string(), reason: z.string().optional() })
      .parse(result["state"]);
    if (state.kind === "unavailable" && state.reason === "workspace_not_archived") return false;
    if (state.kind !== "recoverable")
      throw new DaemonAgentError(
        "Workspace cannot be restored; inspect its recovery state in Paseo",
      );
    await this.request({ type: "workspace.recovery.restore.request", workspaceId }, timeoutMs);
    return true;
  }
  async control(
    agentId: string,
    workspaceId: string,
    action: "interrupt" | "archive",
  ): Promise<void> {
    await this.request(
      action === "archive"
        ? { type: "archive_workspace_request", workspaceId }
        : { type: "cancel_agent_request", agentId },
    );
  }
  async watch(agentId: string, listener: (event: AgentEvent) => void): Promise<() => void> {
    const listeners = this.listeners.get(agentId) ?? new Set();
    listeners.add(listener);
    this.listeners.set(agentId, listeners);
    try {
      if (!this.observing) {
        await this.request({
          type: "fetch_agents_request",
          includeBackground: true,
          subscribe: { subscriptionId: "hub-continuation" },
        });
        this.observing = true;
      }
      await this.request({
        type: "agent.timeline.set_subscription.request",
        agentIds: [...this.listeners.keys()],
      });
      // Subscribe before reading so a state change after the snapshot is still observed.
      // Fetch individually: the directory is paginated and later watches share its subscription.
      try {
        const response = await this.request({ type: "fetch_agent_request", agentId });
        const agent = SnapshotSchema.safeParse(response["agent"]);
        if (agent.success && agent.data.id === agentId)
          listener({
            type: "agent_snapshot",
            agent: agent.data,
            timestamp: this.now().toISOString(),
          });
      } catch (error) {
        // Snapshot reads are best effort; older daemons keep their live subscription usable.
        this.reportFailure(error, "daemon.agent.watch.snapshot");
      }
    } catch (error) {
      listeners.delete(listener);
      throw error;
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(agentId);
    };
  }
  private emit(agentId: string, event: AgentEvent): void {
    for (const listener of this.listeners.get(agentId) ?? []) listener(event);
  }
  private async request(
    message: Record<string, unknown>,
    timeoutMs = 30_000,
  ): Promise<Record<string, unknown>> {
    if (!this.supported) throw new DaemonAgentError("Update the Paseo daemon to run Hub agents");
    const requestId = randomUUID();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
        this.pending.set(requestId, { resolve, reject });
        timeout = setTimeout(() => reject(new DaemonResponseLostError()), timeoutMs);
        this.sendFrame(JSON.stringify({ type: "session", message: { ...message, requestId } }));
      });
      const parsed = ResultSchema.parse(result);
      if (parsed.error || parsed.accepted === false)
        throw new DaemonAgentError(parsed.error ?? "Daemon request rejected");
      return result;
    } finally {
      clearTimeout(timeout);
      this.pending.delete(requestId);
    }
  }
}
