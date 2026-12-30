import type { ExprNode, ExprPath, WorkflowIR, WorktreeTargetIR } from "@getpaseo/workflows/ir";
import type {
  AgentRunner as AgentRunnerContract,
  AgentStepRequest as AgentStepReq,
  AgentStepStartResult as AgentStepRes,
  StepWaitSpec,
} from "@getpaseo/workflows";
import type { Logger } from "pino";
import { parseCompiledHubConfig, type CompiledHubConfig } from "../config/compiler.js";
import type { WorktreeTarget } from "../config/index.js";
import { durableExecutionId } from "../daemons/lifecycle.js";
import {
  hubActionForFailedExecution,
  type AcceptedTriggerRunRecord,
  type AgentExecutionRecord,
  type Database,
  type MeterReservation,
  type MeterReservationDenied,
  type WorkflowStepRunRecord,
} from "../db/types.js";
import {
  buildLaunchMachineIntent,
  type DispatchLaunchMachineIntent,
  type LaunchMachineIntent,
} from "../dispatcher/launch-machine-intent.js";
import { EntitlementDenied } from "../entitlements/catalog.js";
import { encodeEntitlementDenialFailureReason } from "../entitlements/denial.js";
import type { EntitlementsService } from "../entitlements/service.js";
import type { ExecutionAuthority } from "../execution-authority/index.js";
import { CompiledIntegrationToolGrantsSchema } from "../integration-tools/grants.js";
import { logger as defaultLogger } from "../logger.js";
import { renderExecutionTemplate } from "./expression.js";
import { toHubJsonRecord, toHubJsonValue, toWorkflowJsonObject } from "./json-bridge.js";
import {
  inputContext,
  isRecord,
  isRecoverablePreHandoffExecution,
  readFailureReason,
} from "./step-context.js";
import { reportedOutcome } from "./step-outcome.js";
import { attemptVisit } from "./step-visits.js";

const DEFAULT_STEP_MAX_RUNTIME_MS = 60 * 60_000;
const DEFAULT_STEP_IDLE_TIMEOUT_MS = 10 * 60_000;
/** Backstop for a daemon that reconnects while the step is still being parked. */
const DAEMON_UNAVAILABLE_RETRY_MS = 30_000;
const DAEMON_UNAVAILABLE_WAIT_REASON = "daemon_unavailable";
/**
 * Pending wait reasons unblocked by a daemon reconnect:
 * - `target_unavailable`: `@getpaseo/workflows` parked before `start` because `canStart` was false.
 * - `daemon_unavailable`: `HubAgentRunner` parked mid-launch between `canStart` and `start`.
 */
const DAEMON_UNAVAILABLE_WAIT_REASONS: ReadonlySet<string> = new Set([
  "target_unavailable",
  DAEMON_UNAVAILABLE_WAIT_REASON,
]);

/** Whether a suspended wait is parked on an unavailable daemon and should wake on reconnect. */
export function isDaemonUnavailableWait(wait: StepWaitSpec): boolean {
  return wait.kind === "pending" && DAEMON_UNAVAILABLE_WAIT_REASONS.has(wait.reason);
}

/** The workflow revision a runner launches steps for. */
export interface HubAgentRunnerScope {
  readonly organizationId: string;
  readonly projectId: string;
  readonly configurationRevisionId: string;
}

export interface HubAgentRunnerOptions {
  readonly database: Database;
  readonly scope: HubAgentRunnerScope;
  readonly entitlements: EntitlementsService | null;
  readonly executionAuthority?: ExecutionAuthority;
  readonly dispatchLaunchMachineIntent?: DispatchLaunchMachineIntent;
  readonly dispatchableDaemonIds?: () => readonly string[];
  readonly validateLaunchMachineIntent?: (intent: LaunchMachineIntent) => void;
  readonly onCancelExecution?: (execution: AgentExecutionRecord, reason: string) => Promise<void>;
  readonly onReleaseAuthority?: (executionId: string) => Promise<void>;
  readonly onDispatchError?: (request: AgentStepReq, error: unknown) => Promise<void> | void;
  readonly onRunStarted?: (run: AcceptedTriggerRunRecord) => Promise<void>;
  readonly now?: () => Date;
  readonly logger?: Pick<Logger, "warn" | "error">;
}

/**
 * Native Hub implementation of `@getpaseo/workflows`'s `AgentRunner` for `version: 2` workflows.
 * Owns atomic `executions.monthly` metering per agent step attempt, `LaunchMachineIntent`
 * construction, `ExecutionAuthority` credential lease cleanup on every exit path, and
 * pre-handoff crash recovery.
 */
export class HubAgentRunner implements AgentRunnerContract {
  private readonly now: () => Date;
  private readonly logger: Pick<Logger, "warn" | "error">;
  /** When `onCancelExecution` is wired, `DaemonDispatchLifecycle` owns session-aware lease release. */
  private readonly ownsAuthorityRelease: boolean;

  constructor(private readonly options: HubAgentRunnerOptions) {
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger ?? defaultLogger;
    this.ownsAuthorityRelease = options.onCancelExecution === undefined;
  }

  /** Keeps the engine from issuing step credentials for a daemon that cannot take the step. */
  async canStart(target: AgentStepReq["target"]): Promise<boolean> {
    const dispatchable = this.options.dispatchableDaemonIds?.();
    if (dispatchable === undefined) return true;
    const { organizationId } = this.options.scope;
    const configuration = await this.loadRevisionConfiguration(this.options.scope);
    const daemon = await this.resolveDaemonIdentity(
      organizationId,
      target?.daemon,
      findEnvironment(configuration, target),
    );
    // An unresolvable target is a step failure for `start` to report, not a reason to wait.
    return daemon === undefined || dispatchable.includes(daemon.daemonId);
  }

  async start(request: AgentStepReq): Promise<AgentStepRes> {
    const run = await this.options.database.findTriggerRunById(request.runId);
    if (run === undefined || run.outcome !== "accepted" || run.workflowVersion !== 2) {
      return {
        status: "failed",
        error: `workflow run not found: ${request.runId}`,
        retryable: false,
      };
    }

    const steps = await this.options.database.listWorkflowStepRunsForTriggerRun(run.id);
    const stepRun = findMatchingStepRun(steps, request);
    if (stepRun === undefined) {
      return {
        status: "failed",
        error: `workflow step attempt not found: ${request.stepId}#${String(request.attempt)}`,
        retryable: false,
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
    if (run.deadlineAt.getTime() <= startedAt.getTime()) {
      return { status: "failed", error: "whole_run_timeout", retryable: false };
    }
    const maxRuntimeMs = request.maxRuntimeMs ?? DEFAULT_STEP_MAX_RUNTIME_MS;
    const idleTimeoutMs = request.idleTimeoutMs ?? DEFAULT_STEP_IDLE_TIMEOUT_MS;
    const deadlineAt = new Date(
      Math.min(run.deadlineAt.getTime(), startedAt.getTime() + maxRuntimeMs),
    );
    const idleDeadlineAt = new Date(
      Math.min(run.deadlineAt.getTime(), deadlineAt.getTime(), startedAt.getTime() + idleTimeoutMs),
    );

    const prepared = await this.prepareStepIntent(run, steps, stepRun, request, deadlineAt);
    if ("error" in prepared) {
      return { status: "failed", error: prepared.error, retryable: false };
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

  async cancel(executionId: string, reason: string): Promise<void> {
    const execution = await this.options.database.findAgentExecutionById(executionId);
    if (
      execution !== undefined &&
      (execution.status === "spawning" || execution.status === "running")
    ) {
      await this.options.database.transitionAgentExecution(execution.id, "failed", {
        result: { status: "failed", reason },
        hubAction: hubActionForFailedExecution(execution),
      });
      if (this.options.onCancelExecution !== undefined) {
        await this.options.onCancelExecution(execution, reason);
        return;
      }
    }
    if (this.ownsAuthorityRelease || execution === undefined) {
      await this.releaseAuthority(executionId);
    }
  }

  async inspect(executionId: string): Promise<AgentStepRes> {
    const execution = await this.options.database.findAgentExecutionById(executionId);
    if (execution === undefined) {
      return { status: "failed", error: `agent execution not found: ${executionId}` };
    }
    if (execution.status === "succeeded") {
      await this.releaseAuthorityIfOwned(execution.id);
      return completedResultFromExecution(execution);
    }
    if (execution.status === "failed") {
      await this.releaseAuthorityIfOwned(execution.id);
      return {
        status: "failed",
        error: readFailureReason(execution.result) ?? "agent_execution_failed",
      };
    }
    return { status: "running", executionId: execution.id };
  }

  async releaseAuthorityIfOwned(executionId: string): Promise<void> {
    if (!this.ownsAuthorityRelease) return;
    await this.releaseAuthority(executionId);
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
          retryable: false,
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
      await this.releaseAuthorityIfOwned(execution.id);
      return completedResultFromExecution(execution);
    }
    if (execution.status === "failed") {
      await this.releaseAuthorityIfOwned(execution.id);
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
      // Nothing may exist yet for a parked attempt: the engine never cancels one.
      return {
        status: "pending",
        reason: DAEMON_UNAVAILABLE_WAIT_REASON,
        retryAfterMs: DAEMON_UNAVAILABLE_RETRY_MS,
      };
    }

    try {
      this.options.validateLaunchMachineIntent?.(intent);
    } catch (error) {
      return {
        status: "failed",
        error: error instanceof Error ? error.message : "required output capability unavailable",
        retryable: false,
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
        retryable: false,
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
      result = await dispatch(
        intent,
        intent.secretEnvKeys === undefined ? undefined : request.secrets,
      );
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
      await this.releaseAuthorityIfOwned(execution.id);
      return completedResultFromExecution(execution);
    }
    if (execution.status === "failed") {
      await this.releaseAuthorityIfOwned(execution.id);
      return {
        status: "failed",
        error: readFailureReason(execution.result) ?? "agent_execution_failed",
      };
    }
    return { status: "running", executionId: execution.id };
  }

  private async prepareStepIntent(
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
    const configuration = parseRevisionHubConfig(revision?.normalizedConfiguration);

    const executionId = durableExecutionId({
      triggerRunId: run.id,
      configurationRevisionId: run.configurationRevisionId,
      triggerName: request.workflowId,
      workflowStepRunId: stepRun.id,
    });

    const resolvedTarget = await this.resolveTarget(
      run,
      steps,
      revision?.workflowIr?.values,
      request,
      configuration,
      executionId,
    );
    if ("error" in resolvedTarget) {
      return resolvedTarget;
    }

    const parsedTools = parseToolsGrant(request.tools);
    if ("error" in parsedTools) {
      return parsedTools;
    }

    const parsedAgent = buildNativeAgentConfig(request.agent);
    if ("error" in parsedAgent) {
      return parsedAgent;
    }

    const intent = assembleLaunchMachineIntent({
      run,
      stepRun,
      request,
      resolvedTarget,
      agent: parsedAgent.agent,
      tools: parsedTools.tools,
      deadlineAt,
    });
    return { executionId, intent };
  }

  private async resolveTarget(
    run: AcceptedTriggerRunRecord,
    steps: readonly WorkflowStepRunRecord[],
    workflowValues: WorkflowIR["values"],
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
    const envMatch = findEnvironment(configuration, request.target);
    const resolvedDaemon = await this.resolveDaemonIdentity(
      run.organizationId,
      targetDaemonSlug,
      envMatch,
    );
    const cwd = request.target?.cwd ?? (envMatch?.kind === "daemon" ? envMatch.cwd : undefined);

    if (resolvedDaemon === undefined || cwd === undefined) {
      return { error: "workflow environment is unavailable" };
    }

    const worktreeResult = resolveWorktree(request.target?.worktree, envMatch, {
      executionId,
      run,
      stepMap: buildStepContextMap(steps, run.stateData),
      workflowValues,
    });
    if ("error" in worktreeResult) {
      return worktreeResult;
    }
    const { worktree } = worktreeResult;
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

  private async loadRevisionConfiguration(
    scope: HubAgentRunnerScope,
  ): Promise<CompiledHubConfig | undefined> {
    const revision = await this.options.database.findProjectConfigurationRevision(
      scope.projectId,
      scope.configurationRevisionId,
    );
    return parseRevisionHubConfig(revision?.normalizedConfiguration);
  }

  private async resolveDaemonIdentity(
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

function parseRevisionHubConfig(raw: unknown): CompiledHubConfig | undefined {
  if (raw === undefined) return undefined;
  try {
    return parseCompiledHubConfig(raw);
  } catch {
    return undefined;
  }
}

function parseToolsGrant(
  raw: AgentStepReq["tools"],
): { tools: LaunchMachineIntent["tools"] } | { error: string } {
  if (raw === undefined) return { tools: undefined };
  const parsed = CompiledIntegrationToolGrantsSchema.safeParse(raw);
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "invalid integration tool grants" };
  }
  return { tools: parsed.data };
}

function assembleLaunchMachineIntent(input: {
  readonly run: AcceptedTriggerRunRecord;
  readonly stepRun: WorkflowStepRunRecord;
  readonly request: AgentStepReq;
  readonly resolvedTarget: {
    environmentName: string;
    environment: LaunchMachineIntent["environment"];
  };
  readonly agent: LaunchMachineIntent["agent"];
  readonly tools: LaunchMachineIntent["tools"];
  readonly deadlineAt: Date;
}): LaunchMachineIntent {
  const { run, stepRun, request, resolvedTarget, agent, tools, deadlineAt } = input;
  const allowOutputs = buildNativeAllowOutputs(request.allowOutputs);
  const outputSchema =
    request.outputSchema === undefined ? undefined : toHubJsonValue(request.outputSchema);
  const secretEnvKeys = Object.keys(request.secrets).sort();
  const continuation = buildNativeContinuation(
    request,
    run.conversation,
    agent,
    resolvedTarget.environment,
  );
  return {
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
    }),
    ...(continuation === undefined ? {} : { continuation }),
    ...(secretEnvKeys.length === 0 ? {} : { secretEnvKeys }),
    workflowStepRunId: stepRun.id,
    ...(outputSchema === undefined ? {} : { outputSchema }),
    ...(request.outcomes === undefined ? {} : { outcomes: request.outcomes }),
    deadlineAt,
  };
}

function buildNativeContinuation(
  request: AgentStepReq,
  conversation: AcceptedTriggerRunRecord["conversation"],
  agent: LaunchMachineIntent["agent"],
  target: LaunchMachineIntent["environment"],
): LaunchMachineIntent["continuation"] | undefined {
  if (request.continuation === undefined) return undefined;
  const key = request.continuation.mode === "conversation" ? (conversation?.key ?? null) : null;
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

function findEnvironment(
  configuration: CompiledHubConfig | undefined,
  target: AgentStepReq["target"],
): CompiledHubConfig["environments"][number] | undefined {
  return configuration?.environments.find(
    (candidate) =>
      candidate.kind === "daemon" &&
      (candidate.name === target?.environment ||
        (target?.daemon !== undefined && candidate.daemon === target.daemon)),
  );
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

interface StepExpressionState {
  readonly outcome: string | null;
  readonly outputs: Readonly<Record<string, unknown>> | null;
  readonly attempts: number;
}

interface IRRenderContext {
  readonly executionId: string | null;
  readonly run: Pick<
    AcceptedTriggerRunRecord,
    "subjectKey" | "stateData" | "triggerContext" | "prompt" | "inputs" | "values" | "loopCounts"
  >;
  readonly stepMap: Readonly<Record<string, StepExpressionState>>;
  readonly workflowValues: WorkflowIR["values"] | undefined;
}

function buildStepContextMap(
  steps: readonly WorkflowStepRunRecord[],
  stateData: unknown,
): Readonly<Record<string, StepExpressionState>> {
  const ordered = [...steps].sort(
    (left, right) => left.ordinal - right.ordinal || left.attempt - right.attempt,
  );
  const map: Record<string, StepExpressionState> = {};
  for (const step of ordered) {
    const prev = map[step.stepId];
    const attempts = Math.max(prev?.attempts ?? 0, attemptVisit(stateData, step.id, step.attempt));
    if (step.status === "succeeded") {
      map[step.stepId] = {
        outcome: step.outcome ?? null,
        outputs: isRecord(step.output) ? step.output : null,
        attempts,
      };
    } else if (prev === undefined) {
      map[step.stepId] = {
        outcome: null,
        outputs: null,
        attempts,
      };
    } else {
      map[step.stepId] = {
        ...prev,
        attempts,
      };
    }
  }
  return map;
}

function resolveWorktree(
  targetWorktree: WorktreeTargetIR | undefined,
  envMatch: CompiledHubConfig["environments"][number] | undefined,
  ctx: IRRenderContext,
): { worktree: WorktreeTarget | undefined } | { error: string } {
  if (targetWorktree !== undefined) {
    return materializeIRWorktree(targetWorktree, ctx);
  }
  if (envMatch?.kind === "daemon" && envMatch.worktree !== undefined) {
    return { worktree: materializeExecutionWorktree(envMatch.worktree, ctx.executionId ?? "") };
  }
  return { worktree: undefined };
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

function buildNativeAgentConfig(
  raw: AgentStepReq["agent"],
): { agent: LaunchMachineIntent["agent"] } | { error: string } {
  const provider = raw?.provider?.trim() ?? "";
  if (provider.length === 0) {
    return { error: "agent state requires agent.provider" };
  }
  return {
    agent: {
      provider,
      ...(raw?.model === undefined ? {} : { model: raw.model }),
      ...(raw?.mode === undefined ? {} : { mode: raw.mode }),
      ...(raw?.thinkingOptionId === undefined ? {} : { thinkingOptionId: raw.thinkingOptionId }),
      ...(raw?.options === undefined ? {} : { options: toHubJsonRecord(raw.options) }),
    },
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
  const outcome = reportedOutcome(execution.result);
  return {
    status: "completed",
    ...(outcome === undefined ? {} : { outcome }),
    ...(output === undefined ? {} : { output }),
  };
}

function encodeReservationDenial(denied: MeterReservationDenied): string {
  const error = new EntitlementDenied("executions.monthly", "meter", denied.limit, denied.current);
  return encodeEntitlementDenialFailureReason(error.payload());
}

function materializeExecutionWorktree(
  worktree: WorktreeTarget,
  executionId: string,
): WorktreeTarget {
  if (worktree.mode !== "branch-off") return worktree;
  return { ...worktree, newBranch: renderExecutionTemplate(worktree.newBranch, executionId) };
}

function parsePositiveIntegerPrNumber(raw: unknown): number | undefined {
  if (typeof raw === "number") {
    return Number.isInteger(raw) && raw > 0 ? raw : undefined;
  }
  if (typeof raw === "string" && /^[1-9][0-9]*$/u.test(raw.trim())) {
    const parsed = Number(raw.trim());
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

function materializeIRWorktree(
  worktree: WorktreeTargetIR,
  ctx: IRRenderContext,
): { worktree: WorktreeTarget } | { error: string } {
  switch (worktree.mode) {
    case "branch-off":
      return {
        worktree: {
          mode: "branch-off",
          newBranch: renderIRString(worktree.newBranch, ctx),
          ...(worktree.base === undefined ? {} : { base: worktree.base }),
        },
      };
    case "checkout-branch":
      return {
        worktree: {
          mode: "checkout-branch",
          branch: renderIRString(worktree.branch, ctx),
        },
      };
    case "checkout-pr": {
      const prRaw = evaluateIRNode(worktree.prNumber, ctx, new Set());
      const prNumber = parsePositiveIntegerPrNumber(prRaw);
      if (prNumber === undefined) {
        return {
          error: `worktree checkout-pr requires a positive integer prNumber (resolved: ${JSON.stringify(prRaw ?? null)})`,
        };
      }
      return {
        worktree: {
          mode: "checkout-pr",
          prNumber,
        },
      };
    }
    default:
      return { error: "unsupported worktree mode" };
  }
}

/** Evaluates a workflow IR string expression (e.g., `subject.key`) with `@getpaseo/workflows` semantics. */
export function evaluateWorkflowIRString(
  node: ExprNode,
  context: {
    readonly event?: Readonly<Record<string, unknown>> | null;
    readonly prompt?: string;
    readonly inputs?: Readonly<Record<string, unknown>>;
    readonly subjectKey?: string | null;
    readonly subjectData?: Readonly<Record<string, unknown>>;
    readonly workflowValues?: WorkflowIR["values"];
  },
): string {
  const ctx: IRRenderContext = {
    executionId: null,
    run: {
      subjectKey: context.subjectKey ?? null,
      stateData: {
        subjectData: context.subjectData ?? {},
        ...(context.event === undefined || context.event === null
          ? {}
          : { event: { payload: context.event } }),
      },
      triggerContext: context.event ?? {},
      prompt: context.prompt ?? "",
      inputs: (context.inputs ?? {}) as AcceptedTriggerRunRecord["inputs"],
      values: {},
      loopCounts: {},
    },
    stepMap: {},
    workflowValues: context.workflowValues,
  };
  return renderIRString(node, ctx);
}

function readNestedPath(root: unknown, segments: readonly string[]): unknown {
  let cursor: unknown = root;
  for (const segment of segments) {
    if (!isRecord(cursor) || !Object.hasOwn(cursor, segment)) return null;
    cursor = cursor[segment];
  }
  return cursor === undefined ? null : cursor;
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
    return isRecord(stateData?.["lastGate"]) ? (stateData["lastGate"][path.field] ?? null) : null;
  }
  const eventRecord = isRecord(stateData?.["event"]) ? stateData["event"] : undefined;
  const payload = eventRecord?.["payload"] ?? ctx.run.triggerContext;
  return readNestedPath(payload, path.path);
}

function resolveStepsPath(
  path: Extract<ExprPath, { namespace: "steps" }>,
  ctx: IRRenderContext,
): unknown {
  const step = ctx.stepMap[path.stepId];
  if (step === undefined) {
    return path.field === "attempts" ? (ctx.run.loopCounts[path.stepId] ?? 0) : null;
  }
  if (path.field === "outputs") {
    return step.outputs === null ? null : readNestedPath(step.outputs, path.path);
  }
  if (path.field === "outcome") {
    return step.outcome;
  }
  return step.attempts;
}

function resolveValuesPath(name: string, ctx: IRRenderContext, seenValues: Set<string>): unknown {
  const valueExpr = ctx.workflowValues?.[name];
  if (valueExpr !== undefined) {
    if (seenValues.has(name)) {
      throw new Error(`cyclic value reference: ${name}`);
    }
    seenValues.add(name);
    try {
      return evaluateIRNode(valueExpr, ctx, seenValues);
    } finally {
      seenValues.delete(name);
    }
  }
  return isRecord(ctx.run.values) ? (ctx.run.values[name] ?? null) : null;
}

function resolveIRPath(path: ExprPath, ctx: IRRenderContext, seenValues: Set<string>): unknown {
  const stateData = isRecord(ctx.run.stateData) ? ctx.run.stateData : undefined;
  switch (path.namespace) {
    case "execution":
      return ctx.executionId;
    case "paseo":
      return ctx.run.prompt;
    case "inputs":
      return inputContext(ctx.run.inputs)[path.name] ?? null;
    case "subject":
    case "event":
    case "gate":
      return resolveSubjectOrEventPath(path, ctx, stateData);
    case "steps":
      return resolveStepsPath(path, ctx);
    case "values":
      return resolveValuesPath(path.name, ctx, seenValues);
    default:
      return null;
  }
}

function isTruthyExprValue(value: unknown): boolean {
  return value !== false && value !== null && value !== undefined && value !== 0 && value !== "";
}

function sameExprJsonValue(left: unknown, right: unknown): boolean {
  if (typeof left !== typeof right) return false;
  return JSON.stringify(left) === JSON.stringify(right);
}

function evaluateIRNode(node: ExprNode, ctx: IRRenderContext, seenValues: Set<string>): unknown {
  if (node.kind === "literal") return node.value;
  if (node.kind === "path") return resolveIRPath(node.path, ctx, seenValues);
  if (node.kind === "not") return !isTruthyExprValue(evaluateIRNode(node.value, ctx, seenValues));
  if (node.kind === "binary") {
    const left = evaluateIRNode(node.left, ctx, seenValues);
    if (node.operator === "&&") {
      return isTruthyExprValue(left) ? evaluateIRNode(node.right, ctx, seenValues) : left;
    }
    if (node.operator === "||") {
      return isTruthyExprValue(left) ? left : evaluateIRNode(node.right, ctx, seenValues);
    }
    if (node.operator === "??") {
      return left === null || left === undefined
        ? evaluateIRNode(node.right, ctx, seenValues)
        : left;
    }
    const right = evaluateIRNode(node.right, ctx, seenValues);
    return node.operator === "=="
      ? sameExprJsonValue(left, right)
      : !sameExprJsonValue(left, right);
  }
  return node.parts
    .map((part) => (typeof part === "string" ? part : renderIRString(part, ctx, seenValues)))
    .join("");
}

function renderIRString(
  node: ExprNode,
  ctx: IRRenderContext,
  seenValues: Set<string> = new Set(),
): string {
  const evaluated = evaluateIRNode(node, ctx, seenValues);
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
