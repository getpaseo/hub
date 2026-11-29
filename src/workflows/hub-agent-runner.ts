import type { ExprNode, ExprPath, WorktreeTargetIR } from "@getpaseo/workflows/ir";
import type {
  AgentRunner as AgentRunnerContract,
  AgentStepRequest as AgentStepReq,
  AgentStepStartResult as AgentStepRes,
} from "@getpaseo/workflows";
import type { Logger } from "pino";
import {
  parseCompiledHubConfig,
  type CompiledHubConfig,
  type JsonValue,
} from "../config/compiler.js";
import { triggerDocumentName } from "../configuration/store.js";
import type { WorktreeTarget } from "../config/index.js";
import type {
  AcceptedTriggerRunRecord,
  AgentExecutionRecord,
  Database,
  MeterReservation,
  MeterReservationDenied,
  WorkflowStepRunRecord,
} from "../db/types.js";
import {
  buildLaunchMachineIntent,
  type LaunchMachineIntent,
} from "../dispatcher/launch-machine-intent.js";
import { EntitlementDenied } from "../entitlements/catalog.js";
import { encodeEntitlementDenialFailureReason } from "../entitlements/denial.js";
import type { EntitlementsService } from "../entitlements/service.js";
import type { ExecutionAuthority } from "../execution-authority/index.js";
import { CompiledIntegrationToolGrantsSchema } from "../integration-tools/grants.js";
import { logger as defaultLogger } from "../logger.js";
import { continuationKey } from "../triggers/continuation.js";
import type { TriggerProvider } from "../triggers/index.js";
import { asTriggerContextValue } from "../triggers/index.js";
import {
  ExpressionEvaluationError,
  expressionPathsInTemplate,
  renderExecutionTemplate,
  renderExpressionTemplate,
  type ExpressionContext,
} from "./expression.js";
import { toHubJsonRecord, toHubJsonValue, toWorkflowJsonObject } from "./json-bridge.js";
import {
  durableExecutionId,
  isRecord,
  isRecoverablePreHandoffExecution,
  legacyExpressionContext,
  readFailureReason,
} from "./step-context.js";

const DEFAULT_STEP_MAX_RUNTIME_MS = 60 * 60_000;
const DEFAULT_STEP_IDLE_TIMEOUT_MS = 10 * 60_000;

export class DaemonDispatchDeferredError extends Error {
  constructor(readonly daemonId: string) {
    super(`daemon ${daemonId} is not currently dispatchable`);
    this.name = "DaemonDispatchDeferredError";
  }
}

export interface HubAgentRunnerOptions {
  readonly database: Database;
  readonly entitlements: EntitlementsService | null;
  readonly executionAuthority?: ExecutionAuthority;
  readonly providers?: readonly TriggerProvider[];
  readonly dispatchLaunchMachineIntent?: (intent: LaunchMachineIntent) => Promise<unknown>;
  readonly dispatchableDaemonIds?: () => readonly string[];
  readonly validateLaunchMachineIntent?: (intent: LaunchMachineIntent) => void;
  readonly onCancelExecution?: (execution: AgentExecutionRecord, reason: string) => Promise<void>;
  readonly onReleaseAuthority?: (executionId: string) => Promise<void>;
  readonly onDispatchDeferred?: (request: AgentStepReq, daemonId: string) => Promise<void> | void;
  readonly onDispatchError?: (request: AgentStepReq, error: unknown) => Promise<void> | void;
  readonly onRunStarted?: (run: AcceptedTriggerRunRecord) => Promise<void>;
  readonly now?: () => Date;
  readonly logger?: Pick<Logger, "warn" | "error">;
}

/**
 * Hub implementation of `@getpaseo/workflows`'s `AgentRunner`.
 * Owns atomic `executions.monthly` metering per agent step attempt, `LaunchMachineIntent`
 * construction, `ExecutionAuthority` credential lease cleanup on every exit path, and
 * pre-handoff crash recovery.
 */
export class HubAgentRunner implements AgentRunnerContract {
  private readonly now: () => Date;
  private readonly logger: Pick<Logger, "warn" | "error">;

  constructor(private readonly options: HubAgentRunnerOptions) {
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger ?? defaultLogger;
  }

  async start(request: AgentStepReq): Promise<AgentStepRes> {
    const run = await this.options.database.findTriggerRunById(request.runId);
    if (run === undefined || run.outcome !== "accepted") {
      return { status: "failed", error: `workflow run not found: ${request.runId}` };
    }

    const steps = await this.options.database.listWorkflowStepRunsForTriggerRun(run.id);
    const stepRun = findMatchingStepRun(steps, request);
    if (stepRun === undefined) {
      return {
        status: "failed",
        error: `workflow step attempt not found: ${request.stepId}#${String(request.attempt)}`,
      };
    }

    // Recovery / replay path: execution was already created (and metered) for this attempt.
    if (stepRun.agentExecutionId !== null) {
      const replayed = await this.replayExistingExecution(
        stepRun.agentExecutionId,
        stepRun.id,
        request,
      );
      if (replayed !== undefined) return replayed;
    }

    const startedAt = this.now();
    const maxRuntimeMs = request.maxRuntimeMs ?? DEFAULT_STEP_MAX_RUNTIME_MS;
    const idleTimeoutMs = request.idleTimeoutMs ?? DEFAULT_STEP_IDLE_TIMEOUT_MS;
    const deadlineAt = new Date(
      Math.min(run.deadlineAt.getTime(), startedAt.getTime() + maxRuntimeMs),
    );
    const idleDeadlineAt = new Date(
      Math.min(run.deadlineAt.getTime(), deadlineAt.getTime(), startedAt.getTime() + idleTimeoutMs),
    );

    const prepared = await this.prepareLaunchIntent(run, steps, stepRun, request, deadlineAt);
    if ("error" in prepared) {
      return { status: "failed", error: prepared.error };
    }
    return this.createAndDispatchExecution(
      run,
      steps,
      stepRun,
      request,
      prepared.executionId,
      prepared.intent,
      {
        startedAt,
        deadlineAt,
        idleDeadlineAt,
      },
    );
  }

  private async replayExistingExecution(
    agentExecutionId: string,
    stepRunId: string,
    request: AgentStepReq,
  ): Promise<AgentStepRes | undefined> {
    const existing = await this.options.database.findAgentExecutionById(agentExecutionId);
    if (existing === undefined) return undefined;
    if (isRecoverablePreHandoffExecution(existing)) {
      if (existing.launchIntent === null) {
        return {
          status: "failed",
          error: `workflow execution missing persisted launch intent: ${existing.id}`,
        };
      }
      return this.dispatchPersistedIntent(existing.launchIntent, existing.id, stepRunId, request);
    }
    return this.resolveNonPreHandoffExecution(existing);
  }

  private async resolveNonPreHandoffExecution(
    execution: Pick<AgentExecutionRecord, "id" | "status" | "result">,
  ): Promise<AgentStepRes> {
    if (execution.status === "succeeded") {
      await this.releaseAuthority(execution.id);
      return completedResultFromExecution(execution);
    }
    if (execution.status === "failed") {
      await this.releaseAuthority(execution.id);
      return {
        status: "failed",
        error: readFailureReason(execution.result) ?? "agent_execution_failed",
      };
    }
    return { status: "running", executionId: execution.id };
  }

  private async createAndDispatchExecution(
    run: AcceptedTriggerRunRecord,
    steps: readonly WorkflowStepRunRecord[],
    stepRun: WorkflowStepRunRecord,
    request: AgentStepReq,
    executionId: string,
    intent: LaunchMachineIntent,
    timing: { startedAt: Date; deadlineAt: Date; idleDeadlineAt: Date },
  ): Promise<AgentStepRes> {
    const dispatchable = this.options.dispatchableDaemonIds?.();
    if (dispatchable !== undefined && !dispatchable.includes(intent.environment.daemonId)) {
      if (this.options.onDispatchDeferred !== undefined) {
        await this.options.onDispatchDeferred(request, intent.environment.daemonId);
        return { status: "running", executionId };
      }
      throw new DaemonDispatchDeferredError(intent.environment.daemonId);
    }

    try {
      this.options.validateLaunchMachineIntent?.(intent);
    } catch (error) {
      return {
        status: "failed",
        error: error instanceof Error ? error.message : "required output capability unavailable",
      };
    }

    const reservation = await this.reserveExecution(run.organizationId);
    const created = await this.options.database.createWorkflowStepExecution({
      triggerRunId: run.id,
      stepId: stepRun.stepId,
      ordinal: stepRun.ordinal,
      executionId,
      execution: {
        id: executionId,
        organizationId: run.organizationId,
        projectId: run.projectId,
        machineId: null,
        daemonId: null,
        triggerContext: run.triggerContext,
        outputContext: run.outputContext,
        configurationRevisionId: run.configurationRevisionId,
        deadlineAt: timing.deadlineAt,
        idleDeadlineAt: timing.idleDeadlineAt,
        startedAt: timing.startedAt,
        workflowStepRunId: stepRun.id,
        launchIntent: intent,
      },
      reservation,
    });

    if (created.reservationDenied !== undefined) {
      await this.releaseAuthority(executionId);
      return {
        status: "failed",
        error: encodeReservationDenial(created.reservationDenied),
      };
    }

    if (created.execution === undefined) {
      return { status: "running", executionId };
    }

    await this.options.database.linkWorkflowStepRunExecution(
      stepRun.id,
      created.execution.id,
      intent,
    );
    await this.options.database.workflows.setAttemptExecutionId(stepRun.id, created.execution.id);

    const previouslyStarted = steps.some(
      (candidate) => candidate.id !== stepRun.id && candidate.startedAt !== null,
    );
    if (!previouslyStarted) {
      await this.options.onRunStarted?.(run);
    }

    if (!created.created) {
      if (isRecoverablePreHandoffExecution(created.execution)) {
        const persistedIntent = created.execution.launchIntent ?? intent;
        return this.dispatchPersistedIntent(
          persistedIntent,
          created.execution.id,
          stepRun.id,
          request,
        );
      }
      return this.resolveNonPreHandoffExecution(created.execution);
    }

    return this.dispatchPersistedIntent(intent, created.execution.id, stepRun.id, request);
  }

  async cancel(executionId: string, reason: string): Promise<void> {
    const execution = await this.options.database.findAgentExecutionById(executionId);
    if (
      execution !== undefined &&
      (execution.status === "spawning" || execution.status === "running")
    ) {
      await this.options.database.transitionAgentExecution(execution.id, "failed", {
        result: { status: "failed", reason },
        hubAction: execution.daemonId === null ? null : "interrupt",
      });
      await this.options.onCancelExecution?.(execution, reason);
    }
    await this.releaseAuthority(executionId);
  }

  async inspect(executionId: string): Promise<AgentStepRes> {
    const execution = await this.options.database.findAgentExecutionById(executionId);
    if (execution === undefined) {
      return { status: "failed", error: `agent execution not found: ${executionId}` };
    }
    if (execution.status === "succeeded") {
      await this.releaseAuthority(execution.id);
      return completedResultFromExecution(execution);
    }
    if (execution.status === "failed") {
      await this.releaseAuthority(execution.id);
      return {
        status: "failed",
        error: readFailureReason(execution.result) ?? "agent_execution_failed",
      };
    }
    return { status: "running", executionId: execution.id };
  }

  private async dispatchPersistedIntent(
    intent: LaunchMachineIntent,
    expectedExecutionId: string,
    stepRunId: string,
    request: AgentStepReq,
  ): Promise<AgentStepRes> {
    const dispatch = this.options.dispatchLaunchMachineIntent;
    if (dispatch === undefined) {
      throw new Error("no durable workflow dispatch handler registered");
    }
    let result: unknown;
    try {
      result = await dispatch(intent);
    } catch (error) {
      if (this.options.onDispatchError !== undefined) {
        await this.options.onDispatchError(request, error);
        return { status: "running", executionId: expectedExecutionId };
      }
      throw error;
    }
    const execution = await this.executionFromDispatchResult(result, intent, stepRunId);
    if (execution.id !== expectedExecutionId) {
      throw new Error(`durable dispatch returned a different execution: ${execution.id}`);
    }
    if (execution.status === "succeeded") {
      await this.releaseAuthority(execution.id);
      return completedResultFromExecution(execution);
    }
    if (execution.status === "failed") {
      await this.releaseAuthority(execution.id);
      return {
        status: "failed",
        error: readFailureReason(execution.result) ?? "agent_execution_failed",
      };
    }
    return { status: "running", executionId: execution.id };
  }

  private async prepareLaunchIntent(
    run: AcceptedTriggerRunRecord,
    steps: readonly WorkflowStepRunRecord[],
    stepRun: WorkflowStepRunRecord,
    request: AgentStepReq,
    deadlineAt: Date,
  ): Promise<{ executionId: string; intent: LaunchMachineIntent } | { error: string }> {
    const revision = await this.options.database.findProjectConfigurationRevision(
      run.projectId,
      run.configurationRevisionId,
    );
    let configuration: CompiledHubConfig | undefined;
    if (revision !== undefined) {
      try {
        configuration = parseCompiledHubConfig(revision.normalizedConfiguration);
      } catch {
        configuration = undefined;
      }
    }

    const legacyTrigger = configuration?.triggers.find(
      (candidate) => candidate.name === run.configuredTriggerName,
    );
    const legacyStep = legacyTrigger?.steps.find((candidate) => candidate.id === stepRun.stepId);
    const triggerName =
      (revision !== undefined ? triggerDocumentName(revision) : undefined) ??
      run.configuredTriggerName;

    const executionId = durableExecutionId({
      triggerRunId: run.id,
      configurationRevisionId: run.configurationRevisionId,
      triggerName,
      workflowStepRunId: stepRun.id,
    });

    if (legacyTrigger !== undefined && legacyStep !== undefined && configuration !== undefined) {
      return this.prepareLegacyStepIntent(
        run,
        steps,
        stepRun,
        configuration,
        triggerName,
        legacyTrigger,
        legacyStep,
        executionId,
        deadlineAt,
      );
    }

    return this.prepareNativeStepIntent(
      run,
      stepRun,
      request,
      configuration,
      executionId,
      deadlineAt,
    );
  }

  private async prepareLegacyStepIntent(
    run: AcceptedTriggerRunRecord,
    steps: readonly WorkflowStepRunRecord[],
    stepRun: WorkflowStepRunRecord,
    configuration: CompiledHubConfig,
    triggerName: string,
    trigger: CompiledHubConfig["triggers"][number],
    step: CompiledHubConfig["triggers"][number]["steps"][number],
    executionId: string,
    deadlineAt: Date,
  ): Promise<{ executionId: string; intent: LaunchMachineIntent } | { error: string }> {
    const baseContext = legacyExpressionContext(run, steps, trigger.values);
    let materializedContext: JsonValue = null;
    if (stepUsesTriggerContext(step)) {
      const provider = providerForTriggerContext(this.options.providers ?? [], run.triggerContext);
      if (provider?.materializeContext === undefined) {
        return { error: "trigger_context_materializer_unavailable" };
      }
      try {
        materializedContext = asTriggerContextValue(
          await provider.materializeContext({
            executionId,
            organizationId: run.organizationId,
            projectId: run.projectId,
            providerEventReceiptId: run.providerEventReceiptId,
            triggerContext: run.triggerContext,
          }),
        );
      } catch (error) {
        return { error: error instanceof Error ? error.message : "trigger_context_unavailable" };
      }
    }

    try {
      const context: ExpressionContext = { ...baseContext, context: materializedContext };
      return await this.buildLegacyStepIntentFromContext(
        run,
        stepRun,
        configuration,
        triggerName,
        step,
        executionId,
        deadlineAt,
        context,
      );
    } catch (error) {
      if (error instanceof ExpressionEvaluationError) {
        return { error: error.message };
      }
      throw error;
    }
  }

  private async buildLegacyStepIntentFromContext(
    run: AcceptedTriggerRunRecord,
    stepRun: WorkflowStepRunRecord,
    configuration: CompiledHubConfig,
    triggerName: string,
    step: CompiledHubConfig["triggers"][number]["steps"][number],
    executionId: string,
    deadlineAt: Date,
    context: ExpressionContext,
  ): Promise<{ executionId: string; intent: LaunchMachineIntent } | { error: string }> {
    const environmentName = authorityString(
      renderExpressionTemplate(step.environment, context),
      "environment",
    );
    const environment = configuration.environments.find(
      (candidate) => candidate.name === environmentName,
    );
    if (
      environment === undefined ||
      environment.kind !== "daemon" ||
      environment.daemonId === undefined
    ) {
      return { error: `workflow environment ${environmentName} is unavailable` };
    }
    const agent = materializeLegacyAgent(step.agent, context);
    const prompt = step.prompt
      .map((block) =>
        renderExpressionTemplate(block.kind === "text" ? block.value : block.content, context),
      )
      .join("\n");
    const continuation = buildLegacyContinuation(
      step,
      run.conversation,
      context,
      agent,
      environment,
    );

    const intent: LaunchMachineIntent = {
      ...buildLaunchMachineIntent({
        organizationId: run.organizationId,
        projectId: run.projectId,
        triggerRunId: run.id,
        triggerName,
        environmentName,
        environment: {
          kind: "daemon",
          daemonId: environment.daemonId,
          authoredSlug: environment.daemon,
          cwd: environment.cwd,
          ...(environment.worktree === undefined
            ? {}
            : { worktree: materializeExecutionWorktree(environment.worktree, executionId) }),
        },
        ...(step.env === undefined ? {} : { env: step.env }),
        ...(step.github === undefined ? {} : { github: step.github }),
        ...(step.tools === undefined ? {} : { tools: step.tools }),
        ...(step.title === undefined
          ? {}
          : { title: renderExecutionTemplate(step.title, executionId) }),
        prompt,
        agent,
        allowOutputs: step.allowOutputs,
        timeoutMs: step.maxRuntimeMs,
        idleTimeoutMs: step.idleTimeoutMs,
        ...(step.startupTimeoutMs === undefined ? {} : { startupTimeoutMs: step.startupTimeoutMs }),
        autoArchive: step.autoArchive,
        background: step.background,
        triggerContext: run.triggerContext,
        outputContext: run.outputContext,
        configurationRevisionId: run.configurationRevisionId,
        hubConfig: configuration,
      }),
      ...(continuation === undefined ? {} : { continuation }),
      workflowStepRunId: stepRun.id,
      ...(step.output === undefined ? {} : { outputSchema: step.output.schema }),
      deadlineAt,
    };
    return { executionId, intent };
  }

  private async prepareNativeStepIntent(
    run: AcceptedTriggerRunRecord,
    stepRun: WorkflowStepRunRecord,
    request: AgentStepReq,
    configuration: CompiledHubConfig | undefined,
    executionId: string,
    deadlineAt: Date,
  ): Promise<{ executionId: string; intent: LaunchMachineIntent } | { error: string }> {
    const resolvedTarget = await this.resolveNativeTarget(run, request, configuration, executionId);
    if ("error" in resolvedTarget) {
      return resolvedTarget;
    }

    let tools: LaunchMachineIntent["tools"];
    if (request.tools !== undefined) {
      const parsedTools = CompiledIntegrationToolGrantsSchema.safeParse(request.tools);
      if (!parsedTools.success) {
        return {
          error: parsedTools.error.issues[0]?.message ?? "invalid integration tool grants",
        };
      }
      tools = parsedTools.data;
    }

    const allowOutputs = buildNativeAllowOutputs(request.allowOutputs);
    const agent = buildNativeAgentConfig(request.agent);
    const outputSchema =
      request.outputSchema === undefined ? undefined : toHubJsonValue(request.outputSchema);
    const continuation = buildNativeContinuation(
      request,
      run.conversation,
      agent,
      resolvedTarget.environment,
    );

    const intent: LaunchMachineIntent = {
      ...buildLaunchMachineIntent({
        organizationId: run.organizationId,
        projectId: run.projectId,
        triggerRunId: run.id,
        triggerName: request.workflowId,
        environmentName: resolvedTarget.environmentName,
        environment: resolvedTarget.environment,
        ...(Object.keys(request.env).length === 0 ? {} : { env: request.env }),
        ...(tools === undefined ? {} : { tools }),
        ...(request.title === undefined ? {} : { title: request.title }),
        prompt: request.prompt,
        agent,
        allowOutputs,
        ...(request.maxRuntimeMs === undefined ? {} : { timeoutMs: request.maxRuntimeMs }),
        ...(request.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: request.idleTimeoutMs }),
        ...(request.startupTimeoutMs === undefined
          ? {}
          : { startupTimeoutMs: request.startupTimeoutMs }),
        autoArchive: request.autoArchive ?? true,
        background: request.background ?? false,
        triggerContext: run.triggerContext,
        outputContext: run.outputContext,
        configurationRevisionId: run.configurationRevisionId,
        hubConfig: configuration ?? { environments: [], triggers: [] },
      }),
      ...(continuation === undefined ? {} : { continuation }),
      workflowStepRunId: stepRun.id,
      ...(outputSchema === undefined ? {} : { outputSchema }),
      deadlineAt,
    };

    return { executionId, intent };
  }

  private async resolveNativeTarget(
    run: AcceptedTriggerRunRecord,
    request: AgentStepReq,
    configuration: CompiledHubConfig | undefined,
    executionId: string,
  ): Promise<
    | {
        environmentName: string;
        environment: LaunchMachineIntent["environment"];
      }
    | { error: string }
  > {
    const targetDaemonSlug = request.target?.daemon;
    const envMatch = configuration?.environments.find(
      (candidate) =>
        candidate.kind === "daemon" &&
        (candidate.name === request.target?.environment ||
          (targetDaemonSlug !== undefined && candidate.daemon === targetDaemonSlug)),
    );
    const resolvedDaemon = await this.resolveNativeDaemonIdentity(
      run.organizationId,
      targetDaemonSlug,
      envMatch,
    );
    const cwd = request.target?.cwd ?? (envMatch?.kind === "daemon" ? envMatch.cwd : undefined);

    if (resolvedDaemon === undefined || cwd === undefined) {
      return { error: "workflow environment is unavailable" };
    }

    const worktree = resolveNativeWorktree(request.target?.worktree, envMatch, {
      executionId,
      run,
    });
    return {
      environmentName: request.target?.environment ?? resolvedDaemon.authoredSlug,
      environment: {
        kind: "daemon",
        daemonId: resolvedDaemon.daemonId,
        authoredSlug: resolvedDaemon.authoredSlug,
        cwd,
        ...(worktree === undefined ? {} : { worktree }),
      },
    };
  }

  private async resolveNativeDaemonIdentity(
    organizationId: string,
    targetDaemonSlug: string | undefined,
    envMatch: CompiledHubConfig["environments"][number] | undefined,
  ): Promise<{ daemonId: string; authoredSlug: string } | undefined> {
    if (envMatch?.kind === "daemon" && envMatch.daemonId !== undefined) {
      return { daemonId: envMatch.daemonId, authoredSlug: envMatch.daemon };
    }
    if (targetDaemonSlug === undefined) return undefined;
    const daemons = await this.options.database.listDaemonsForOrganization(organizationId);
    const found = daemons.find(
      (candidate) => candidate.slug === targetDaemonSlug || candidate.id === targetDaemonSlug,
    );
    return found === undefined ? undefined : { daemonId: found.id, authoredSlug: found.slug };
  }

  private async reserveExecution(organizationId: string): Promise<MeterReservation> {
    if (this.options.entitlements === null) {
      throw new Error("durable workflow engine requires entitlements when a database is wired");
    }
    return this.options.entitlements.meterReservation(organizationId, "executions.monthly");
  }

  private async releaseAuthority(executionId: string): Promise<void> {
    try {
      if (this.options.onReleaseAuthority !== undefined) {
        await this.options.onReleaseAuthority(executionId);
        return;
      }
      await this.options.executionAuthority?.onExecutionTerminal(executionId);
    } catch (error) {
      this.logger.warn(
        {
          component: "workflows",
          operation: "execution-authority.release",
          executionId,
          err: error instanceof Error ? error.message : String(error),
        },
        "failed to release execution authority lease",
      );
    }
  }

  private async executionFromDispatchResult(
    result: unknown,
    intent: LaunchMachineIntent,
    stepRunId: string,
  ): Promise<Pick<AgentExecutionRecord, "id" | "status" | "result">> {
    if (isRecord(result)) {
      const candidate =
        readExecutionCandidate(result["execution"]) ??
        (Array.isArray(result["executions"])
          ? readExecutionCandidate(result["executions"][0])
          : undefined);
      if (candidate !== undefined) return candidate;
    }
    const existing = await this.options.database.findAgentExecutionByWorkflowStepRunId(stepRunId);
    if (existing !== undefined) return existing;
    throw new Error(`durable dispatch returned no execution: ${durableExecutionId(intent)}`);
  }
}

function buildLegacyContinuation(
  step: CompiledHubConfig["triggers"][number]["steps"][number],
  conversation: AcceptedTriggerRunRecord["conversation"],
  context: ExpressionContext,
  agent: ReturnType<typeof materializeLegacyAgent>,
  target: Extract<CompiledHubConfig["environments"][number], { kind: "daemon" }>,
): LaunchMachineIntent["continuation"] | undefined {
  if (step.continuation === undefined) return undefined;
  return {
    key: continuationKey(step.continuation, conversation, (value) =>
      renderExpressionTemplate(value, context),
    ),
    compatibility: {
      agent,
      target,
      ...(step.background ? { background: true } : {}),
      env: step.env ?? {},
      github: step.github ?? null,
    },
  };
}

function buildNativeContinuation(
  request: AgentStepReq,
  conversation: AcceptedTriggerRunRecord["conversation"],
  agent: LaunchMachineIntent["agent"],
  target: LaunchMachineIntent["environment"],
): LaunchMachineIntent["continuation"] | undefined {
  if (request.continuation === undefined) return undefined;
  let key: string | null = null;
  if (request.continuation.mode === "conversation") {
    key = conversation?.key ?? null;
  } else if (request.continuation.mode !== "new") {
    const rawKey = (request.continuation as Readonly<Record<string, unknown>>)["key"];
    key = typeof rawKey === "string" && rawKey.trim().length > 0 ? `custom:${rawKey}` : null;
  }
  return {
    key,
    compatibility: {
      agent,
      target,
      ...(request.background ? { background: true } : {}),
      env: request.env,
      github: null,
    },
  };
}

function findMatchingStepRun(
  steps: readonly WorkflowStepRunRecord[],
  request: AgentStepReq,
): WorkflowStepRunRecord | undefined {
  return (
    steps.find((s) => s.executionId === request.executionId) ??
    steps.find((s) => s.stepId === request.stepId && s.attempt === request.attempt) ??
    steps.find((s) => s.stepId === request.stepId && s.status === "running")
  );
}

interface IRRenderContext {
  readonly executionId: string;
  readonly run: AcceptedTriggerRunRecord;
}

function resolveNativeWorktree(
  targetWorktree: WorktreeTargetIR | undefined,
  envMatch: CompiledHubConfig["environments"][number] | undefined,
  ctx: IRRenderContext,
): WorktreeTarget | undefined {
  if (targetWorktree !== undefined) {
    return materializeIRWorktree(targetWorktree, ctx);
  }
  if (envMatch?.kind === "daemon" && envMatch.worktree !== undefined) {
    return materializeExecutionWorktree(envMatch.worktree, ctx.executionId);
  }
  return undefined;
}

function buildNativeAllowOutputs(
  raw: AgentStepReq["allowOutputs"],
): LaunchMachineIntent["allowOutputs"] {
  const out: { type: string; max?: number; required: boolean }[] = [];
  for (const [type, spec] of Object.entries(raw ?? {})) {
    out.push({
      type,
      ...(spec.max === undefined ? {} : { max: spec.max }),
      required: spec.required ?? false,
    });
  }
  return out;
}

function buildNativeAgentConfig(raw: AgentStepReq["agent"]): LaunchMachineIntent["agent"] {
  return {
    provider: raw?.provider ?? "codex",
    ...(raw?.model === undefined ? {} : { model: raw.model }),
    ...(raw?.mode === undefined ? {} : { mode: raw.mode }),
    ...(raw?.thinkingOptionId === undefined ? {} : { thinkingOptionId: raw.thinkingOptionId }),
    ...(raw?.options === undefined ? {} : { options: toHubJsonRecord(raw.options) }),
  };
}

function completedResultFromExecution(
  execution: Pick<AgentExecutionRecord, "id" | "status" | "result">,
): AgentStepRes {
  const resultObj = isRecord(execution.result) ? execution.result : undefined;
  const output =
    resultObj !== undefined && isRecord(resultObj["output"])
      ? toWorkflowJsonObject(resultObj["output"])
      : undefined;
  const outcome =
    output !== undefined && typeof output["outcome"] === "string" ? output["outcome"] : "ok";
  return {
    status: "completed",
    outcome,
    ...(output === undefined ? {} : { output }),
  };
}

function encodeReservationDenial(denied: MeterReservationDenied): string {
  const error = new EntitlementDenied("executions.monthly", "meter", denied.limit, denied.current);
  return encodeEntitlementDenialFailureReason(error.payload());
}

function stepUsesTriggerContext(
  step: CompiledHubConfig["triggers"][number]["steps"][number],
): boolean {
  return step.prompt.some((block) =>
    expressionPathsInTemplate(block.kind === "text" ? block.value : block.content).some(
      (path) => path.namespace === "paseo" && path.path === "context",
    ),
  );
}

function providerForTriggerContext(
  providers: readonly TriggerProvider[],
  triggerContext: unknown,
): TriggerProvider | undefined {
  if (!isRecord(triggerContext)) return undefined;
  const name = triggerContext["provider"];
  return typeof name === "string" ? providers.find((p) => p.name === name) : undefined;
}

function materializeLegacyAgent(
  selection: CompiledHubConfig["triggers"][number]["steps"][number]["agent"],
  context: ExpressionContext,
) {
  const agent =
    "selector" in selection
      ? selection.choices[
          authorityString(renderExpressionTemplate(selection.selector, context), "agent")
        ]
      : selection;
  if (agent === undefined) throw new Error("workflow named agent is unavailable");
  return {
    ...agent,
    ...(agent.options === undefined ? {} : { options: structuredClone(agent.options) }),
  };
}

function authorityString(value: string, field: string): string {
  if (value.length === 0) throw new Error(`${field} resolved to an empty authority`);
  return value;
}

function materializeExecutionWorktree(
  worktree: WorktreeTarget,
  executionId: string,
): WorktreeTarget {
  if (worktree.mode !== "branch-off") return worktree;
  return { ...worktree, newBranch: renderExecutionTemplate(worktree.newBranch, executionId) };
}

function materializeIRWorktree(worktree: WorktreeTargetIR, ctx: IRRenderContext): WorktreeTarget {
  switch (worktree.mode) {
    case "branch-off":
      return {
        mode: "branch-off",
        newBranch: renderIRString(worktree.newBranch, ctx),
        ...(worktree.base === undefined ? {} : { base: worktree.base }),
      };
    case "checkout-branch":
      return {
        mode: "checkout-branch",
        branch: renderIRString(worktree.branch, ctx),
      };
    case "checkout-pr": {
      const prRaw = evaluateIRNode(worktree.prNumber, ctx);
      const prNumber =
        typeof prRaw === "number" ? prRaw : Number(renderIRString(worktree.prNumber, ctx));
      return {
        mode: "checkout-pr",
        prNumber,
      };
    }
    default:
      throw new Error("unsupported worktree mode");
  }
}

function readNestedPath(root: unknown, segments: readonly string[]): unknown {
  let cursor: unknown = root;
  for (const segment of segments) {
    if (!isRecord(cursor)) return undefined;
    cursor = cursor[segment];
  }
  return cursor;
}

function resolveSubjectOrEventPath(
  path: Extract<ExprPath, { namespace: "subject" | "event" | "gate" }>,
  ctx: IRRenderContext,
  stateData: Record<string, unknown> | undefined,
): unknown {
  if (path.namespace === "subject") {
    return path.field === "key"
      ? (ctx.run.subjectKey ?? null)
      : readNestedPath(stateData?.["subjectData"], path.path);
  }
  if (path.namespace === "gate") {
    return isRecord(stateData?.["lastGate"]) ? stateData["lastGate"][path.field] : undefined;
  }
  const eventRecord = isRecord(stateData?.["event"]) ? stateData["event"] : undefined;
  const payload = eventRecord?.["payload"] ?? ctx.run.triggerContext;
  return readNestedPath(payload, path.path);
}

function resolveIRPath(path: ExprPath, ctx: IRRenderContext): unknown {
  const stateData = isRecord(ctx.run.stateData) ? ctx.run.stateData : undefined;
  switch (path.namespace) {
    case "execution":
      return ctx.executionId;
    case "paseo":
      return ctx.run.prompt;
    case "inputs":
      return isRecord(ctx.run.inputs) ? ctx.run.inputs[path.name] : undefined;
    case "subject":
    case "event":
    case "gate":
      return resolveSubjectOrEventPath(path, ctx, stateData);
    case "steps":
      return path.field === "attempts" ? (ctx.run.loopCounts[path.stepId] ?? 0) : undefined;
    case "values":
      return isRecord(ctx.run.values) ? ctx.run.values[path.name] : undefined;
    default:
      return undefined;
  }
}

function evaluateIRNode(node: ExprNode, ctx: IRRenderContext): unknown {
  if (node.kind === "literal") return node.value;
  if (node.kind === "path") return resolveIRPath(node.path, ctx);
  if (node.kind === "not") return !evaluateIRNode(node.value, ctx);
  if (node.kind === "binary") {
    const left = evaluateIRNode(node.left, ctx);
    if (node.operator === "&&") return left ? evaluateIRNode(node.right, ctx) : left;
    if (node.operator === "||") return left ? left : evaluateIRNode(node.right, ctx);
    if (node.operator === "??") {
      return left === null || left === undefined ? evaluateIRNode(node.right, ctx) : left;
    }
    const right = evaluateIRNode(node.right, ctx);
    return node.operator === "==" ? left === right : left !== right;
  }
  return node.parts
    .map((part) => (typeof part === "string" ? part : renderIRString(part, ctx)))
    .join("");
}

function renderIRString(node: ExprNode, ctx: IRRenderContext): string {
  const evaluated = evaluateIRNode(node, ctx);
  if (evaluated === null || evaluated === undefined) return "";
  if (
    typeof evaluated === "string" ||
    typeof evaluated === "number" ||
    typeof evaluated === "boolean"
  ) {
    return String(evaluated);
  }
  return JSON.stringify(evaluated);
}

function readExecutionCandidate(
  value: unknown,
): Pick<AgentExecutionRecord, "id" | "status" | "result"> | undefined {
  if (!isRecord(value) || typeof value["id"] !== "string") return undefined;
  const rawStatus = value["status"];
  const status =
    rawStatus === "running" || rawStatus === "succeeded" || rawStatus === "failed"
      ? rawStatus
      : "spawning";
  return { id: value["id"], status, result: value["result"] };
}
