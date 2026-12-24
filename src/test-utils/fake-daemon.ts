import type { DaemonConnection } from "../daemons/index.js";
import type { ExecutionAuthority } from "../execution-authority/index.js";

interface FakeDaemonObserver {
  prompted?(agentId: string, prompt: string): void;
  controlled?(agentId: string, workspaceId: string, action: string): void;
  watched?(agentId: string): void;
}

/**
 * A connected daemon that accepts every request. Agents it creates are `agent-1`, `agent-2` and so
 * on, in workspaces `ws-1`, `ws-2`.
 */
export function fakeDaemonConnection(observer: FakeDaemonObserver = {}): DaemonConnection {
  let agents = 0;
  return {
    agents: {
      create: async () => {
        agents += 1;
        return { id: `agent-${agents}`, workspaceId: `ws-${agents}`, status: "running" };
      },
      get: async (agentId) => ({ id: agentId, workspaceId: "ws-1", status: "running" }),
      send: async (agentId, _messageId, prompt) => observer.prompted?.(agentId, prompt),
      restore: async () => true,
      control: async (agentId, workspaceId, action) =>
        observer.controlled?.(agentId, workspaceId, action),
      watch: async (agentId) => {
        observer.watched?.(agentId);
        return () => {};
      },
    },
    getProviderSnapshot: async () => ({
      requestId: "req-1",
      entries: [],
      generatedAt: new Date().toISOString(),
    }),
    refreshProviderSnapshot: async () => {},
    listProjects: async () => [],
    validateAgentConfiguration: async () => ({ valid: true }),
  };
}

/** An authority for workflows whose steps ask for no credentials. */
export function authorityWithoutCredentials(
  released: (executionId: string) => void = () => {},
): ExecutionAuthority {
  return {
    leaseGitHubToken: () => Promise.reject(new Error("unused")),
    revokeLease: async () => {},
    materialize: async () => ({ env: {} }),
    canResume: async () => true,
    onExecutionTerminal: async (executionId) => released(executionId),
    recover: async () => {},
    resourceCounts: () => ({ executionStates: 0, leases: 0, pendingMaterializations: 0 }),
    stop: async () => {},
  };
}
