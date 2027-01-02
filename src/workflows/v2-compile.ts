import { createHash } from "node:crypto";
import { load } from "js-yaml";
import { z } from "zod";
import { WorkflowValidationError, type AgentSpecIR, type WorkflowIR } from "@getpaseo/workflows";
import { validateWorkflowIR, type IntegrationStepIR, type TriggerIR } from "@getpaseo/workflows/ir";
import { compileWorkflowObject, WorkflowYamlError } from "@getpaseo/workflows/yaml";
import type { CompiledEnvironment } from "../config/compiler.js";
import {
  GITHUB_WORKFLOW_INTEGRATION_ID,
  describeGitHubWorkflowIntegration,
  GitHubAuthGrantSchema,
  validateGitHubIntegrationStep,
} from "../integrations/github/index.js";
import {
  createMockWorkflowIntegration,
  MOCK_WORKFLOW_INTEGRATION_ID,
  validateMockIntegrationStep,
} from "../integrations/mock/index.js";
import type { TriggerAgentConfig } from "../triggers/index.js";
import {
  TriggerDocumentError,
  type TriggerDocumentIssue,
} from "../triggers/configuration/index.js";
import { IDENTIFIER } from "../triggers/configuration/schema.js";
import {
  GitHubAuthorAssociationSchema,
  reportsAuthorAssociation,
} from "../triggers/github/author-association.js";
import type { HubWorkflowIntegration } from "./integration-contract.js";
import { toHubJsonRecord } from "./json-bridge.js";
import { isRecord } from "./step-context.js";

/**
 * Single strict schema for `version: 2` GitHub trigger filters, shared by deploy-time
 * validation and runtime matching so the two key sets can never drift apart.
 */
export const V2GitHubTriggerFilterSchema = z
  .object({
    repo: z.string().min(1).optional(),
    label: z.string().min(1).optional(),
    labels: z.array(z.string().min(1)).min(1).optional(),
    draft: z.boolean().optional(),
    from_users: z.array(z.string().min(1)).min(1).optional(),
    author_associations: z.array(GitHubAuthorAssociationSchema).min(1).optional(),
    pattern: z.string().min(1).optional(),
    contains: z.string().min(1).optional(),
    exclude_contains: z.string().min(1).optional(),
  })
  .strict();

export interface CompiledWorkflowV2AgentTarget {
  readonly stateId: string;
  readonly daemonSlug: string;
  readonly cwd: string;
  readonly agent: TriggerAgentConfig;
}

/** A GitHub connection a step or its `auth` grant needs the organization to have. */
export interface CompiledWorkflowV2ConnectionRequirement {
  readonly connection: string;
  /** Where the document names it, for reporting one that does not exist. */
  readonly path: readonly (string | number)[];
}

export interface CompiledWorkflowV2Document {
  readonly name: string;
  readonly enabled: boolean;
  readonly workflowIr: WorkflowIR;
  readonly environments: readonly CompiledEnvironment[];
  readonly agentTargets: readonly CompiledWorkflowV2AgentTarget[];
  readonly githubConnections: readonly CompiledWorkflowV2ConnectionRequirement[];
  readonly authoredHash: string;
}

/** True when raw YAML is a mapping with `version: 2`. */
export function isWorkflowV2Yaml(yaml: string): boolean {
  try {
    const parsed = load(yaml);
    return isRecord(parsed) && parsed["version"] === 2;
  } catch {
    return false;
  }
}

/**
 * Parses and compiles an explicit `version: 2` workflow YAML document into a validated
 * `@getpaseo/workflows` `WorkflowIR` plus the daemon environments and event bindings
 * Hub needs to validate and route it.
 */
const DEFAULT_ENABLED_INTEGRATIONS: ReadonlySet<string> = new Set([GITHUB_WORKFLOW_INTEGRATION_ID]);

export function compileWorkflowV2Document(
  yaml: string,
  options: {
    readonly enforceAbsoluteCwd?: boolean;
    readonly enabledIntegrations?: ReadonlySet<string>;
  } = {},
): CompiledWorkflowV2Document {
  const raw = parseRawV2Mapping(yaml);
  validateV2Envelope(raw);
  const { version: _version, ...stripped } = raw;
  const enabledIntegrations = options.enabledIntegrations ?? DEFAULT_ENABLED_INTEGRATIONS;
  const integrationDescriptors = resolveEnabledIntegrations(enabledIntegrations);
  const workflowIr = compileWorkflowIr(stripped, integrationDescriptors);
  const { environments, agentTargets, issues } = collectV2AgentTargets(
    workflowIr,
    options.enforceAbsoluteCwd !== false,
  );
  if (workflowIr.on.length === 0) {
    issues.push({ path: ["on"], message: "at least one trigger is required" });
  }
  collectV2EventBindingIssues(workflowIr.on, issues);
  const githubConnections = [
    ...collectV2IntegrationStepConnectionsAndIssues(workflowIr, issues, integrationDescriptors),
    ...collectV2AuthConnectionsAndIssues(workflowIr, issues),
  ];
  if (issues.length > 0) {
    throw new TriggerDocumentError(issues);
  }

  return {
    name: workflowIr.id,
    enabled: workflowIr.enabled,
    workflowIr,
    environments,
    agentTargets,
    githubConnections,
    authoredHash: createHash("sha256").update(yaml).digest("hex"),
  };
}

/** Extracts the runtime signature (targets + agents) to decide whether daemon validation is required. */
export function workflowV2RuntimeSignature(workflowIr: WorkflowIR): string {
  const entries = Object.entries(workflowIr.states)
    .filter(([, step]) => step.kind === "agent")
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([stateId, step]) => ({
      stateId,
      target: step.kind === "agent" ? step.target : undefined,
      agent: step.kind === "agent" ? step.agent : undefined,
    }));
  return JSON.stringify(entries);
}

function parseRawV2Mapping(yaml: string): Record<string, unknown> {
  let raw: unknown;
  try {
    raw = load(yaml);
  } catch (error) {
    throw new TriggerDocumentError([
      { path: [], message: error instanceof Error ? error.message : "invalid YAML" },
    ]);
  }
  if (!isRecord(raw) || raw["version"] !== 2) {
    throw new TriggerDocumentError([{ path: ["version"], message: "expected version: 2" }]);
  }
  return raw;
}

function readAuthoredName(raw: Record<string, unknown>): string | undefined {
  if (typeof raw["name"] === "string") return raw["name"];
  if (typeof raw["id"] === "string") return raw["id"];
  return undefined;
}

function validateV2Envelope(raw: Record<string, unknown>): void {
  const issues: TriggerDocumentIssue[] = [];
  if (raw["run"] !== undefined) {
    issues.push({
      path: ["run"],
      message: 'version: 2 workflows require "on" triggers with "next" and "states" (not "run")',
    });
  }
  if (!Array.isArray(raw["on"])) {
    issues.push({
      path: ["on"],
      message: '"on" must be a list of triggers, each with an "event"',
    });
  } else if (raw["on"].length === 0) {
    issues.push({
      path: ["on"],
      message: "at least one trigger is required",
    });
  }
  const rawStates = raw["states"] ?? raw["steps"];
  if (!isRecord(rawStates) || Object.keys(rawStates).length === 0) {
    issues.push({
      path: ["states"],
      message: 'version: 2 workflows require a non-empty "states" (or "steps") mapping',
    });
  }
  const authoredName = readAuthoredName(raw);
  if (authoredName === undefined || !IDENTIFIER.test(authoredName)) {
    issues.push({
      path: [raw["name"] !== undefined ? "name" : "id"],
      message: "must match /^[a-z][a-z0-9_-]*$/",
    });
  }
  if (issues.length > 0) {
    throw new TriggerDocumentError(issues);
  }
}

function resolveEnabledIntegrations(
  enabledIntegrations: ReadonlySet<string>,
): readonly HubWorkflowIntegration[] {
  return [
    describeGitHubWorkflowIntegration(),
    ...(enabledIntegrations.has(MOCK_WORKFLOW_INTEGRATION_ID)
      ? [createMockWorkflowIntegration()]
      : []),
  ];
}

function compileWorkflowIr(
  stripped: Record<string, unknown>,
  integrationDescriptors: readonly HubWorkflowIntegration[],
): WorkflowIR {
  try {
    // Compiling alone does not check `on:` against what an integration step can report.
    return validateWorkflowIR(compileWorkflowObject(stripped), {
      integrations: integrationDescriptors,
    });
  } catch (error) {
    if (error instanceof WorkflowYamlError) {
      throw new TriggerDocumentError([
        { path: parseErrorPath(error.path), message: error.message },
      ]);
    }
    if (error instanceof WorkflowValidationError) {
      throw new TriggerDocumentError(
        error.issues.map((issue) => ({
          path: parseErrorPath(issue.path),
          message: issue.message,
        })),
      );
    }
    throw new TriggerDocumentError([
      { path: [], message: error instanceof Error ? error.message : "workflow compilation failed" },
    ]);
  }
}

function validateV2AgentContinuation(
  stateId: string,
  continuation: Extract<WorkflowIR["states"][string], { kind: "agent" }>["continuation"],
  issues: TriggerDocumentIssue[],
): void {
  if (continuation === undefined) return;
  if (continuation.mode !== "conversation" && continuation.mode !== "new") {
    issues.push({
      path: ["states", stateId, "continuation", "mode"],
      message: `unsupported continuation.mode "${continuation.mode}" (supported: "conversation", "new")`,
    });
  }
}

function collectV2AgentTarget(
  stateId: string,
  step: Extract<WorkflowIR["states"][string], { kind: "agent" }>,
  enforceAbsoluteCwd: boolean,
  issues: TriggerDocumentIssue[],
): CompiledWorkflowV2AgentTarget | undefined {
  const daemonSlug = step.target?.daemon?.trim() ?? "";
  const cwd = step.target?.cwd?.trim() ?? "";
  const provider = step.agent?.provider?.trim() ?? "";
  if (daemonSlug.length === 0) {
    issues.push({
      path: ["states", stateId, "target", "daemon"],
      message: "agent state requires target.daemon",
    });
  }
  if (cwd.length === 0) {
    issues.push({
      path: ["states", stateId, "target", "cwd"],
      message: "agent state requires target.cwd",
    });
  } else if (enforceAbsoluteCwd && !cwd.startsWith("/")) {
    issues.push({
      path: ["states", stateId, "target", "cwd"],
      message: "must be an absolute path",
    });
  }
  if (provider.length === 0) {
    issues.push({
      path: ["states", stateId, "agent", "provider"],
      message: "agent state requires agent.provider",
    });
  }
  validateV2AgentContinuation(stateId, step.continuation, issues);
  if (
    daemonSlug.length === 0 ||
    cwd.length === 0 ||
    step.agent === undefined ||
    provider.length === 0
  ) {
    return undefined;
  }
  return {
    stateId,
    daemonSlug,
    cwd,
    agent: toTriggerAgentConfig(step.agent, provider),
  };
}

function collectV2AgentTargets(
  workflowIr: WorkflowIR,
  enforceAbsoluteCwd: boolean,
): {
  environments: CompiledEnvironment[];
  agentTargets: CompiledWorkflowV2AgentTarget[];
  issues: TriggerDocumentIssue[];
} {
  const issues: TriggerDocumentIssue[] = [];
  const environmentsByDaemon = new Map<string, CompiledEnvironment>();
  const agentTargets: CompiledWorkflowV2AgentTarget[] = [];

  for (const [stateId, step] of Object.entries(workflowIr.states)) {
    if (step.kind !== "agent") continue;
    const target = collectV2AgentTarget(stateId, step, enforceAbsoluteCwd, issues);
    if (target === undefined) continue;
    if (!environmentsByDaemon.has(target.daemonSlug)) {
      environmentsByDaemon.set(target.daemonSlug, {
        name: target.daemonSlug,
        kind: "daemon",
        daemon: target.daemonSlug,
        cwd: target.cwd,
      });
    }
    agentTargets.push(target);
  }
  return {
    environments: Array.from(environmentsByDaemon.values()),
    agentTargets,
    issues,
  };
}

function toTriggerAgentConfig(agent: AgentSpecIR, provider: string): TriggerAgentConfig {
  return {
    provider,
    ...(agent.model === undefined ? {} : { model: agent.model }),
    ...(agent.mode === undefined ? {} : { mode: agent.mode }),
    ...(agent.thinkingOptionId === undefined ? {} : { thinkingOptionId: agent.thinkingOptionId }),
    ...(agent.options === undefined ? {} : { options: toHubJsonRecord(agent.options) }),
  };
}

function isSupportedV2TriggerEvent(eventName: string): boolean {
  return (
    eventName === "manual.run" || eventName === "workflow.call" || eventName.startsWith("github.")
  );
}

function collectV2EventBindingIssues(
  triggers: WorkflowIR["on"],
  issues: TriggerDocumentIssue[],
): void {
  for (let index = 0; index < triggers.length; index += 1) {
    const trigger = triggers[index]!;
    if (!isSupportedV2TriggerEvent(trigger.event)) {
      issues.push({
        path: ["on", index],
        message: `"${trigger.event}" triggers are not supported in version: 2 workflows yet (supported: manual.run, workflow.call, github.*)`,
      });
      continue;
    }
    collectV2FilterIssues(index, trigger, issues);
  }
}

function collectV2FilterIssues(
  index: number,
  trigger: TriggerIR,
  issues: TriggerDocumentIssue[],
): void {
  const eventName = trigger.event;
  const filters = trigger.filters;
  if (eventName === "manual.run" || eventName === "workflow.call") {
    if (trigger.connection !== undefined) {
      issues.push({
        path: ["on", index, "connection"],
        message: `${eventName} triggers do not accept connection`,
      });
    }
    if (filters !== undefined && Object.keys(filters).length > 0) {
      issues.push({
        path: ["on", index, "filters"],
        message: `${eventName} triggers do not accept filters`,
      });
    }
    return;
  }
  const parsed = V2GitHubTriggerFilterSchema.safeParse(filters ?? {});
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      issues.push({
        path: ["on", index, "filters", ...issue.path.map((segment) => String(segment))],
        message: issue.message,
      });
    }
    return;
  }
  if (parsed.data.author_associations !== undefined && !reportsAuthorAssociation(eventName)) {
    issues.push({
      path: ["on", index, "filters", "author_associations"],
      message: `filters.author_associations is not available for ${eventName}`,
    });
  }
  if (parsed.data.from_users === undefined && parsed.data.author_associations === undefined) {
    issues.push({
      path: ["on", index, "filters"],
      message: `${eventName} requires a non-empty filters.from_users or filters.author_associations allowlist`,
    });
  }
}

function parseErrorPath(path: string): readonly (string | number)[] {
  if (path === "$" || path.trim().length === 0) return [];
  return path
    .replace(/^\$\.?/u, "")
    .split(".")
    .filter((segment) => segment.length > 0)
    .map((segment) => (/^\d+$/u.test(segment) ? Number(segment) : segment));
}

function collectV2IntegrationStepConnectionsAndIssues(
  workflowIr: WorkflowIR,
  issues: TriggerDocumentIssue[],
  integrationDescriptors: readonly HubWorkflowIntegration[],
): CompiledWorkflowV2ConnectionRequirement[] {
  const connections: CompiledWorkflowV2ConnectionRequirement[] = [];

  for (const [stateId, step] of Object.entries(workflowIr.states)) {
    if (step.kind !== "integration") continue;
    const required = validateV2IntegrationStep(stateId, step, issues, integrationDescriptors);
    if (required !== undefined) {
      connections.push(required);
    }
  }

  return connections;
}

function collectV2AuthConnectionsAndIssues(
  workflowIr: WorkflowIR,
  issues: TriggerDocumentIssue[],
): CompiledWorkflowV2ConnectionRequirement[] {
  const connections: CompiledWorkflowV2ConnectionRequirement[] = [];
  for (const [stateId, step] of Object.entries(workflowIr.states)) {
    if (step.kind !== "agent" && step.kind !== "integration") continue;
    for (const [integration, grant] of Object.entries(step.auth ?? {})) {
      const path = ["states", stateId, "auth", integration];
      if (integration !== GITHUB_WORKFLOW_INTEGRATION_ID) {
        issues.push({
          path,
          message: `"${integration}" does not provide auth (supported: github)`,
        });
        continue;
      }
      const parsed = GitHubAuthGrantSchema.safeParse(grant);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          issues.push({ path: [...path, ...issue.path.map(String)], message: issue.message });
        }
        continue;
      }
      connections.push({ connection: parsed.data.connection, path: [...path, "connection"] });
    }
  }
  return connections;
}

function validateV2IntegrationStep(
  stateId: string,
  step: IntegrationStepIR,
  issues: TriggerDocumentIssue[],
  integrationDescriptors: readonly HubWorkflowIntegration[],
): CompiledWorkflowV2ConnectionRequirement | undefined {
  if (
    step.integration === MOCK_WORKFLOW_INTEGRATION_ID &&
    integrationDescriptors.some((item) => item.id === MOCK_WORKFLOW_INTEGRATION_ID)
  ) {
    const mockIssues = validateMockIntegrationStep(stateId, step);
    for (const issue of mockIssues) {
      issues.push({ path: issue.path, message: issue.message });
    }
    return undefined;
  }

  if (step.integration !== GITHUB_WORKFLOW_INTEGRATION_ID) {
    const supported = integrationDescriptors
      .flatMap((integration) =>
        Object.keys(integration.steps ?? {}).map((name) => `${integration.id}.${name}`),
      )
      .join(", ");
    issues.push({
      path: ["states", stateId, "kind"],
      message: `unsupported integration step "${step.integration}.${step.step}" (supported: ${supported})`,
    });
    return undefined;
  }

  const validated = validateGitHubIntegrationStep(stateId, step);
  for (const issue of validated.issues) {
    issues.push({ path: issue.path, message: issue.message });
  }
  if (validated.connection?.connection === undefined) {
    return undefined;
  }
  return {
    connection: validated.connection.connection,
    path: validated.connection.connectionPath,
  };
}
