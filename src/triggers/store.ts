import type { WorkflowIR } from "@getpaseo/workflows";
import { parseCompiledHubConfig } from "../config/compiler.js";
import type {
  Database,
  OrganizationTriggerRecord,
  OrganizationTriggerRevisionRecord,
  OrganizationTriggerSnapshot,
  SavedOrganizationTrigger,
} from "../db/types.js";
import {
  resolveTriggerConfigurationForOrganization,
  resolveWorkflowV2ConfigurationForOrganization,
  type CompiledProjectConfiguration,
  type DaemonAgentConfigurationValidator,
} from "../configuration/store.js";
import {
  compileWorkflowV2Document,
  isWorkflowV2Yaml,
  workflowV2RuntimeSignature,
  type CompiledWorkflowV2Document,
} from "../workflows/v2-compile.js";
import { validateWorkflowV2Composition } from "../workflows/v2-composition-validation.js";
import {
  compileTriggerDocument,
  parseTriggerDocument,
  TriggerDocumentError,
  type CompiledTriggerDocument,
  type TriggerDocument,
  type TriggerDocumentIssue,
} from "./configuration/index.js";

export interface SaveTriggerInput {
  triggerId?: string;
  yaml: string;
  userId: string | null;
  sourceKind?: "manual" | "github";
  sourceEvidence?: unknown;
}

type AuthoredAgent = Extract<TriggerDocument["run"]["agent"], { provider: string }>;

/** Legacy records retain their source YAML even when they have no compiled run. */
export function configuredTriggerEvents(
  format: OrganizationTriggerRecord["format"],
  revision: OrganizationTriggerRevisionRecord | undefined,
): readonly string[] {
  if (revision === undefined) return [];
  if (format === "workflow_v2") {
    return revision.workflowIr !== null
      ? [...new Set(revision.workflowIr.on.map((trigger) => trigger.event))]
      : [];
  }
  if (format === "legacy_multistep") {
    const inline = /^on:\s+([a-z]+(?:\.[a-z_]+)+)\s*$/mu.exec(revision.yaml)?.[1];
    const nested = /^on:\s*$[\s\S]*?^\s{2}([a-z]+(?:\.[a-z_]+)+):\s*$/mu.exec(revision.yaml)?.[1];
    const event = inline ?? nested;
    return event === undefined ? [] : [event];
  }
  return parseCompiledHubConfig(revision.normalizedConfiguration).triggers.map(({ on }) => on);
}

export class OrganizationTriggerStore {
  constructor(
    private readonly database: Database,
    private readonly organizationId: string,
    /**
     * The daemon's own answer about an agent. Provider, model, mode, thinking option, and options
     * are facts about the daemon that will run the trigger, not about the document, so the store
     * asks that daemon before anything is stored.
     */
    private readonly agentValidator: DaemonAgentConfigurationValidator,
    private readonly options: { readonly enabledIntegrations?: ReadonlySet<string> } = {},
  ) {}

  list(): Promise<OrganizationTriggerRecord[]> {
    return this.database.listOrganizationTriggers(this.organizationId);
  }

  async activeRevision(
    trigger: OrganizationTriggerRecord,
  ): Promise<OrganizationTriggerRevisionRecord> {
    if (trigger.organizationId !== this.organizationId) {
      throw new Error("organization trigger not found");
    }
    const revision = await this.database.findOrganizationTriggerRevision(
      trigger.id,
      trigger.activeRevisionId,
    );
    if (revision === undefined) throw new Error("active trigger revision not found");
    return revision;
  }

  async save(
    input: SaveTriggerInput,
  ): Promise<SavedOrganizationTrigger & { readonly warnings?: readonly string[] }> {
    const previousYaml = await this.activeYaml(input.triggerId);
    const prepared = await this.validateSingleDocument(
      input.yaml,
      previousYaml === undefined ? {} : { previousYaml },
    );
    if (prepared.format === "workflow_v2") {
      return this.database.withOrganizationTriggerLock(this.organizationId, async (tx) => {
        const snapshots = await tx.listWorkflowSnapshots();
        const { existingWorkflows, previousName } = buildExistingWorkflowMap(
          snapshots,
          input.triggerId,
        );
        const composition = validateWorkflowV2Composition(
          prepared.workflow.workflowIr,
          existingWorkflows,
          previousName === undefined ? {} : { previousName },
        );
        if (composition.issues.length > 0) {
          throw new TriggerDocumentError(composition.issues);
        }
        const saved = await tx.saveTrigger({
          organizationId: this.organizationId,
          ...(input.triggerId === undefined ? {} : { triggerId: input.triggerId }),
          name: prepared.name,
          enabled: prepared.workflow.enabled,
          format: "workflow_v2",
          yaml: input.yaml,
          normalizedConfiguration: prepared.resolved.configuration,
          workflowIr: prepared.workflow.workflowIr,
          contentHash: prepared.workflow.authoredHash,
          sourceKind: input.sourceKind ?? "manual",
          sourceEvidence: input.sourceEvidence ?? {
            kind: "manual",
            authoredFormat: "workflow_v2",
          },
          createdByUserId: input.userId,
          routes: prepared.workflow.enabled ? prepared.resolved.routes : [],
        });
        return composition.warnings.length === 0
          ? saved
          : { ...saved, warnings: composition.warnings };
      });
    }
    const recurrence = prepared.compiled.authored.on["schedule.tick"]?.recurrence;
    return this.database.saveOrganizationTrigger({
      organizationId: this.organizationId,
      ...(input.triggerId === undefined ? {} : { triggerId: input.triggerId }),
      ...(recurrence === undefined ? {} : { recurrence }),
      name: prepared.compiled.authored.name,
      enabled: prepared.compiled.authored.enabled,
      format: "single_run",
      yaml: input.yaml,
      normalizedConfiguration: prepared.resolved.configuration,
      workflowIr: null,
      contentHash: prepared.compiled.authoredHash,
      sourceKind: input.sourceKind ?? "manual",
      sourceEvidence: input.sourceEvidence ?? {
        kind: "manual",
        authoredFormat: "self_contained_trigger_v1",
      },
      createdByUserId: input.userId,
      routes: prepared.compiled.authored.enabled ? prepared.resolved.routes : [],
    });
  }

  /**
   * Everything that has to be true before a document becomes a trigger. `previousYaml` is the
   * revision being replaced: an unchanged document skips the authoring contract (a preserved
   * legacy trigger may be re-saved as it is), and a document that keeps its target and agent
   * skips the daemon — a prompt edit does not need the daemon online, a new agent does.
   */
  async validate(yaml: string, options: { previousYaml?: string; triggerId?: string } = {}) {
    const prepared = await this.validateSingleDocument(yaml, options);
    if (prepared.format !== "workflow_v2") {
      return prepared;
    }
    const warnings = await this.database.withOrganizationTriggerLock(
      this.organizationId,
      async (tx) => {
        const snapshots = await tx.listWorkflowSnapshots();
        const { existingWorkflows, previousName } = buildExistingWorkflowMap(
          snapshots,
          options.triggerId,
        );
        const composition = validateWorkflowV2Composition(
          prepared.workflow.workflowIr,
          existingWorkflows,
          previousName === undefined ? {} : { previousName },
        );
        if (composition.issues.length > 0) {
          throw new TriggerDocumentError(composition.issues);
        }
        return composition.warnings;
      },
    );
    return {
      ...prepared,
      ...(warnings.length === 0 ? {} : { warnings }),
    };
  }

  private async validateSingleDocument(yaml: string, options: { previousYaml?: string } = {}) {
    if (isWorkflowV2Yaml(yaml)) {
      const workflow = compileWorkflowV2Document(yaml, {
        enforceAbsoluteCwd: options.previousYaml !== yaml,
        ...(this.options.enabledIntegrations === undefined
          ? {}
          : { enabledIntegrations: this.options.enabledIntegrations }),
      });
      const resolved = await resolveWorkflowV2ConfigurationForOrganization(
        this.database,
        this.organizationId,
        {
          environments: workflow.environments,
          events: workflow.workflowIr.on,
          githubConnections: workflow.githubConnections,
        },
      );
      if (!resolved.success) {
        throw new TriggerDocumentError(resolved.issues);
      }
      if (
        options.previousYaml === undefined ||
        v2RuntimeChanged(options.previousYaml, workflow, this.options.enabledIntegrations)
      ) {
        await this.validateV2AgainstDaemons(workflow, resolved.configuration);
      }
      return {
        format: "workflow_v2" as const,
        name: workflow.name,
        workflow,
        resolved,
      };
    }

    const compiled = compileTriggerDocument(yaml);
    if (options.previousYaml !== yaml) validateAuthoringContract(compiled.authored);
    const resolved = await resolveTriggerConfigurationForOrganization(
      this.database,
      this.organizationId,
      {
        environments: [compiled.environment],
        triggers: compiled.events,
      },
    );
    if (!resolved.success) {
      throw new TriggerDocumentError(resolved.issues);
    }
    if (options.previousYaml === undefined || runtimeChanged(options.previousYaml, compiled)) {
      await this.validateAgainstDaemon(compiled, resolved.configuration);
    }
    return { format: "single_run" as const, name: compiled.authored.name, compiled, resolved };
  }

  private async activeYaml(triggerId: string | undefined): Promise<string | undefined> {
    if (triggerId === undefined) return undefined;
    const trigger = (await this.list()).find(({ id }) => id === triggerId);
    if (trigger === undefined) return undefined;
    return (await this.activeRevision(trigger)).yaml;
  }

  private async validateAgainstDaemon(
    compiled: CompiledTriggerDocument,
    configuration: CompiledProjectConfiguration,
  ): Promise<void> {
    const target = configuration.environments.find((environment) => environment.kind === "daemon");
    if (target === undefined) throw new Error("compiled trigger target is missing");
    const issues: TriggerDocumentIssue[] = [];
    for (const { path, agent } of authoredAgents(compiled.authored)) {
      let verdict: Awaited<
        ReturnType<DaemonAgentConfigurationValidator["validateAgentConfiguration"]>
      >;
      try {
        verdict = await this.agentValidator.validateAgentConfiguration(
          { daemonId: target.daemonId, cwd: target.cwd },
          agent,
        );
      } catch (error) {
        throw new TriggerDocumentError([
          {
            path: ["run", "target", "daemon"],
            message: daemonUnavailable(compiled.authored.run.target.daemon, error),
          },
        ]);
      }
      if (!verdict.valid) {
        issues.push(
          ...verdict.issues.map((issue) => ({
            path: [...path, ...issue.path.map(authoredFieldName)],
            message: issue.message,
          })),
        );
      }
    }
    if (issues.length > 0) throw new TriggerDocumentError(issues);
  }

  private async validateV2AgainstDaemons(
    workflow: CompiledWorkflowV2Document,
    configuration: CompiledProjectConfiguration,
  ): Promise<void> {
    const daemonIdBySlug = new Map<string, string>();
    for (const environment of configuration.environments) {
      if (environment.kind === "daemon") {
        daemonIdBySlug.set(environment.daemon, environment.daemonId);
      }
    }
    const issues: TriggerDocumentIssue[] = [];
    for (const target of workflow.agentTargets) {
      const daemonId = daemonIdBySlug.get(target.daemonSlug);
      if (daemonId === undefined) {
        issues.push({
          path: ["states", target.stateId, "target", "daemon"],
          message: `"${target.daemonSlug}" is unavailable`,
        });
        continue;
      }
      let verdict: Awaited<
        ReturnType<DaemonAgentConfigurationValidator["validateAgentConfiguration"]>
      >;
      try {
        verdict = await this.agentValidator.validateAgentConfiguration(
          { daemonId, cwd: target.cwd },
          target.agent,
        );
      } catch (error) {
        throw new TriggerDocumentError([
          {
            path: ["states", target.stateId, "target", "daemon"],
            message: daemonUnavailable(target.daemonSlug, error),
          },
        ]);
      }
      if (!verdict.valid) {
        issues.push(
          ...verdict.issues.map((issue) => ({
            path: ["states", target.stateId, "agent", ...issue.path.map(authoredFieldName)],
            message: issue.message,
          })),
        );
      }
    }
    if (issues.length > 0) throw new TriggerDocumentError(issues);
  }
}

/** Every agent the document may launch, each addressed by where it is written. */
function authoredAgents(
  trigger: TriggerDocument,
): readonly { path: readonly string[]; agent: AuthoredAgent }[] {
  if ("choices" in trigger.run.agent) {
    return Object.entries(trigger.run.agent.choices).map(([name, agent]) => ({
      path: ["run", "agent", "choices", name],
      agent,
    }));
  }
  return [{ path: ["run", "agent"], agent: trigger.run.agent }];
}

/** The daemon names fields by its own wire contract; the document names them by its schema. */
function authoredFieldName(segment: string | number): string | number {
  if (segment === "modeId") return "mode";
  if (segment === "providerOptions") return "options";
  return segment;
}

function daemonUnavailable(slug: string, error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  if (reason === "daemon_not_connected") {
    return `"${slug}" is not connected, so Hub cannot check this agent against it. Connect the daemon and save again.`;
  }
  if (reason === "daemon_execution_not_allowed") {
    return `"${slug}" cannot run Hub automations. Run \`paseo hub permissions grant hub.execute\` on it and save again.`;
  }
  return `"${slug}" could not check this agent: ${reason}`;
}

/** Whether the daemon has anything new to say: the target or an agent differs from what runs now. */
function runtimeChanged(previousYaml: string, compiled: CompiledTriggerDocument): boolean {
  let previous: TriggerDocument;
  try {
    previous = parseTriggerDocument(previousYaml);
  } catch {
    return true;
  }
  const runtime = (document: TriggerDocument) =>
    JSON.stringify({ target: document.run.target, agent: document.run.agent });
  return runtime(previous) !== runtime(compiled.authored);
}

function v2RuntimeChanged(
  previousYaml: string,
  compiled: CompiledWorkflowV2Document,
  enabledIntegrations: ReadonlySet<string> | undefined,
): boolean {
  try {
    const previous = compileWorkflowV2Document(previousYaml, {
      enforceAbsoluteCwd: false,
      ...(enabledIntegrations === undefined ? {} : { enabledIntegrations }),
    });
    return (
      workflowV2RuntimeSignature(previous.workflowIr) !==
      workflowV2RuntimeSignature(compiled.workflowIr)
    );
  } catch {
    return true;
  }
}

function buildExistingWorkflowMap(
  snapshots: readonly OrganizationTriggerSnapshot[],
  editingTriggerId: string | undefined,
): {
  readonly existingWorkflows: Map<string, WorkflowIR>;
  readonly previousName: string | undefined;
} {
  const existingWorkflows = new Map<string, WorkflowIR>();
  let previousName: string | undefined;
  for (const snapshot of snapshots) {
    if (editingTriggerId !== undefined && snapshot.id === editingTriggerId) {
      previousName = snapshot.name;
      continue;
    }
    if (snapshot.format !== "workflow_v2" || snapshot.workflowIr === null) continue;
    existingWorkflows.set(snapshot.name, {
      ...snapshot.workflowIr,
      enabled: snapshot.enabled,
    });
  }
  return { existingWorkflows, previousName };
}

function validateAuthoringContract(trigger: TriggerDocument): void {
  const issues: Array<{ path: readonly (string | number)[]; message: string }> = [];
  if (!trigger.run.target.cwd.startsWith("/")) {
    issues.push({ path: ["run", "target", "cwd"], message: "must be an absolute path" });
  }
  if (issues.length > 0) throw new TriggerDocumentError(issues);
}
