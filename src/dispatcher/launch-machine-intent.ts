import type { OutcomeIR } from "@getpaseo/workflows";
import type { IntegrationToolGrants } from "../integration-tools/grants.js";
import type { AllowedOutput } from "../execution-capabilities/outputs.js";
import type { TriggerAgentConfig } from "../triggers/index.js";
import type { WorktreeTarget } from "../config/index.js";
import type { JsonValue } from "../config/compiler.js";
import type { CompiledGitHubAuthority } from "../config/github-authority.js";

export const DEFAULT_STARTUP_TIMEOUT_MS = 120_000;

export interface DaemonEnvironmentTarget {
  kind: "daemon";
  daemonId: string;
  authoredSlug: string;
  cwd: string;
  env?: Record<string, string>;
  worktree?: WorktreeTarget;
}

/** Secret environment values for one launch, held in memory and never persisted with its intent. */
export type LaunchSecrets = Readonly<Record<string, string>>;

export type DispatchLaunchMachineIntent = (
  intent: LaunchMachineIntent,
  secrets?: LaunchSecrets,
) => Promise<unknown>;

export interface LaunchMachineIntent {
  continuation?: { key: string | null; compatibility: unknown };
  kind: "launch_machine";
  organizationId: string;
  projectId: string;
  triggerRunId: string;
  workflowStepRunId?: string;
  /** The trigger's name as the user wrote it; never the internal name of one of its events. */
  triggerName: string;
  environmentName: string;
  environment: DaemonEnvironmentTarget;
  env?: Readonly<Record<string, string>>;
  github?: CompiledGitHubAuthority;
  /**
   * Names of the agent environment variables that are handed to the dispatcher in memory and
   * never stored. An agent must not be created without them.
   */
  secretEnvKeys?: readonly string[];
  tools?: IntegrationToolGrants;
  /** Authored workspace title, already rendered; absent means Hub's default workspace title. */
  title?: string;
  prompt: string;
  agent: TriggerAgentConfig;
  allowOutputs: readonly AllowedOutput[];
  timeoutMs?: number;
  startupTimeoutMs?: number;
  idleTimeoutMs?: number;
  autoArchive: boolean;
  background: boolean;
  triggerContext: unknown;
  outputContext: unknown;
  outputSchema?: JsonValue;
  /** The names the agent picks from when it finishes. Absent means it is not asked for one. */
  outcomes?: readonly OutcomeIR[];
  configurationRevisionId: string;
  deadlineAt?: Date;
}

export function buildLaunchMachineIntent(input: {
  organizationId: string;
  projectId: string;
  triggerRunId: string;
  configurationRevisionId: string;
  triggerName: string;
  environmentName: string;
  environment: DaemonEnvironmentTarget;
  env?: Readonly<Record<string, string>>;
  github?: CompiledGitHubAuthority;
  tools?: IntegrationToolGrants;
  title?: string;
  prompt: string;
  agent: TriggerAgentConfig;
  allowOutputs: readonly AllowedOutput[];
  timeoutMs?: number;
  startupTimeoutMs?: number;
  idleTimeoutMs?: number;
  autoArchive: boolean;
  background: boolean;
  triggerContext: unknown;
  outputContext: unknown;
}): LaunchMachineIntent {
  return {
    kind: "launch_machine",
    organizationId: input.organizationId,
    projectId: input.projectId,
    triggerRunId: input.triggerRunId,
    triggerName: input.triggerName,
    environmentName: input.environmentName,
    environment: input.environment,
    ...(input.env === undefined ? {} : { env: input.env }),
    ...(input.github === undefined ? {} : { github: input.github }),
    ...(input.tools === undefined ? {} : { tools: input.tools }),
    ...(input.title === undefined ? {} : { title: input.title }),
    prompt: input.prompt,
    agent: input.agent,
    allowOutputs: input.allowOutputs,
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    ...(input.startupTimeoutMs === undefined ? {} : { startupTimeoutMs: input.startupTimeoutMs }),
    ...(input.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: input.idleTimeoutMs }),
    autoArchive: input.autoArchive,
    background: input.background,
    triggerContext: input.triggerContext,
    outputContext: input.outputContext,
    configurationRevisionId: input.configurationRevisionId,
  };
}
