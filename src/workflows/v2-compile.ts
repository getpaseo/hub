import { createHash } from "node:crypto";
import { load } from "js-yaml";
import { z } from "zod";
import { WorkflowValidationError, type AgentSpecIR, type WorkflowIR } from "@getpaseo/workflows";
import type { IntegrationStepIR } from "@getpaseo/workflows/ir";
import { compileWorkflowObject, WorkflowYamlError } from "@getpaseo/workflows/yaml";
import type { CompiledEnvironment } from "../config/compiler.js";
import {
  GITHUB_WORKFLOW_INTEGRATION_ID,
  GitHubAuthGrantSchema,
  validateGitHubIntegrationStep,
} from "../integrations/github/index.js";
import {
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

export interface CompiledWorkflowV2EventBinding {
  readonly eventName: string;
  readonly connection?: string;
  readonly filters?: Readonly<Record<string, unknown>>;
}

export interface CompiledWorkflowV2IntegrationStepBinding {
  readonly stateId: string;
  readonly integration: string;
  readonly step: string;
  readonly connection?: string;
  readonly connectionPath: readonly (string | number)[];
}

/** A connection that a step's `auth` grant needs the organization to have. */
export interface CompiledWorkflowV2AuthGrant {
  readonly integration: string;
  readonly connection: string;
  readonly connectionPath: readonly (string | number)[];
}

export interface CompiledWorkflowV2Document {
  readonly name: string;
  readonly enabled: boolean;
  readonly workflowIr: WorkflowIR;
  readonly environments: readonly CompiledEnvironment[];
  readonly agentTargets: readonly CompiledWorkflowV2AgentTarget[];
  readonly eventBindings: readonly CompiledWorkflowV2EventBinding[];
  readonly integrationSteps: readonly CompiledWorkflowV2IntegrationStepBinding[];
  readonly authGrants: readonly CompiledWorkflowV2AuthGrant[];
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
  const workflowIr = compileWorkflowIr(stripped);
  const { environments, agentTargets, issues } = collectV2AgentTargets(
    workflowIr,
    options.enforceAbsoluteCwd !== false,
  );
  if (Object.keys(workflowIr.on).length === 0) {
    issues.push({ path: ["on"], message: "at least one event is required" });
  }
  collectV2EventBindingIssues(workflowIr.on, issues);
  const integrationSteps = collectV2IntegrationStepBindingsAndIssues(
    workflowIr,
    issues,
    options.enabledIntegrations ?? DEFAULT_ENABLED_INTEGRATIONS,
  );
  const authGrants = collectV2AuthGrantsAndIssues(workflowIr, issues);
  if (issues.length > 0) {
    throw new TriggerDocumentError(issues);
  }

  const eventBindings: CompiledWorkflowV2EventBinding[] = [];
  for (const [eventName, binding] of Object.entries(workflowIr.on)) {
    const entry: {
      eventName: string;
      connection?: string;
      filters?: Readonly<Record<string, unknown>>;
    } = { eventName };
    if (binding.connection !== undefined) entry.connection = binding.connection;
    if (binding.filters !== undefined) entry.filters = binding.filters;
    eventBindings.push(entry);
  }

  return {
    name: workflowIr.id,
    enabled: workflowIr.enabled,
    workflowIr,
    environments,
    agentTargets,
    eventBindings,
    integrationSteps,
    authGrants,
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
      message: 'version: 2 workflows require "initial" and "states" (not "run")',
    });
  }
  if (typeof raw["initial"] !== "string" || raw["initial"].trim().length === 0) {
    issues.push({
      path: ["initial"],
      message: 'version: 2 workflows require a non-empty "initial" state',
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

function compileWorkflowIr(stripped: Record<string, unknown>): WorkflowIR {
  try {
    return compileWorkflowObject(stripped);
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
  return eventName === "manual.run" || eventName.startsWith("github.");
}

function collectV2EventBindingIssues(
  bindings: WorkflowIR["on"],
  issues: TriggerDocumentIssue[],
): void {
  for (const [eventName, binding] of Object.entries(bindings)) {
    if (!isSupportedV2TriggerEvent(eventName)) {
      issues.push({
        path: ["on", eventName],
        message: `"${eventName}" triggers are not supported in version: 2 workflows yet (supported: manual.run, github.*)`,
      });
      continue;
    }
    collectV2FilterIssues(eventName, binding.filters, issues);
  }
}

function collectV2FilterIssues(
  eventName: string,
  filters: Readonly<Record<string, unknown>> | undefined,
  issues: TriggerDocumentIssue[],
): void {
  if (eventName === "manual.run") {
    if (filters !== undefined && Object.keys(filters).length > 0) {
      issues.push({
        path: ["on", eventName, "filters"],
        message: "manual.run triggers do not accept filters",
      });
    }
    return;
  }
  const parsed = V2GitHubTriggerFilterSchema.safeParse(filters ?? {});
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      issues.push({
        path: ["on", eventName, "filters", ...issue.path.map((segment) => String(segment))],
        message: issue.message,
      });
    }
    return;
  }
  if (parsed.data.author_associations !== undefined && !reportsAuthorAssociation(eventName)) {
    issues.push({
      path: ["on", eventName, "filters", "author_associations"],
      message: `filters.author_associations is not available for ${eventName}`,
    });
  }
  if (parsed.data.from_users === undefined && parsed.data.author_associations === undefined) {
    issues.push({
      path: ["on", eventName, "filters"],
      message: `${eventName} requires a non-empty filters.from_users or filters.author_associations allowlist`,
    });
  }
}

function parseErrorPath(path: string): readonly (string | number)[] {
  if (path === "$" || path.trim().length === 0) return [];
  return path
    .replace(/^\$\.?/u, "")
    .split(".")
    .filter((segment) => segment.length > 0);
}

function collectV2IntegrationStepBindingsAndIssues(
  workflowIr: WorkflowIR,
  issues: TriggerDocumentIssue[],
  enabledIntegrations: ReadonlySet<string>,
): CompiledWorkflowV2IntegrationStepBinding[] {
  const bindings: CompiledWorkflowV2IntegrationStepBinding[] = [];

  for (const [stateId, step] of Object.entries(workflowIr.states)) {
    if (step.kind !== "integration") continue;
    const binding = validateV2IntegrationStep(stateId, step, issues, enabledIntegrations);
    if (binding !== undefined) {
      bindings.push(binding);
    }
  }

  return bindings;
}

function collectV2AuthGrantsAndIssues(
  workflowIr: WorkflowIR,
  issues: TriggerDocumentIssue[],
): CompiledWorkflowV2AuthGrant[] {
  const grants: CompiledWorkflowV2AuthGrant[] = [];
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
      grants.push({
        integration,
        connection: parsed.data.connection,
        connectionPath: [...path, "connection"],
      });
    }
  }
  return grants;
}

function validateV2IntegrationStep(
  stateId: string,
  step: IntegrationStepIR,
  issues: TriggerDocumentIssue[],
  enabledIntegrations: ReadonlySet<string>,
): CompiledWorkflowV2IntegrationStepBinding | undefined {
  if (
    step.integration === MOCK_WORKFLOW_INTEGRATION_ID &&
    enabledIntegrations.has(MOCK_WORKFLOW_INTEGRATION_ID)
  ) {
    const mockIssues = validateMockIntegrationStep(stateId, step);
    for (const issue of mockIssues) {
      issues.push({ path: issue.path, message: issue.message });
    }
    if (mockIssues.length > 0) {
      return undefined;
    }
    return {
      stateId,
      integration: step.integration,
      step: step.step,
      connectionPath: ["states", stateId, "input"],
    };
  }

  if (step.integration !== GITHUB_WORKFLOW_INTEGRATION_ID) {
    const supported = enabledIntegrations.has(MOCK_WORKFLOW_INTEGRATION_ID)
      ? "github.wait_ci, github.merge_pr, mock.step, mock.wait"
      : "github.wait_ci, github.merge_pr";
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
  if (validated.connection === undefined) {
    return undefined;
  }
  return {
    stateId,
    integration: step.integration,
    step: step.step,
    ...(validated.connection.connection === undefined
      ? {}
      : { connection: validated.connection.connection }),
    connectionPath: validated.connection.connectionPath,
  };
}
