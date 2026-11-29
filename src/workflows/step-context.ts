import { createHash } from "node:crypto";
import type { NormalizedIntegrationEvent } from "@getpaseo/workflows";
import type { JsonPrimitive } from "../config/compiler.js";
import type {
  AcceptedTriggerRunRecord,
  AgentExecutionRecord,
  WorkflowAgentCompletionInput,
  WorkflowStepRunRecord,
} from "../db/types.js";
import type { Expression, ExpressionContext } from "./expression.js";
import { toWorkflowJsonObject } from "./json-bridge.js";

export type LegacyExpressionStep = Pick<WorkflowStepRunRecord, "stepId" | "status" | "output">;

/** Narrow runtime object check excluding `null` and arrays. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Extract the structured `reason` string from an execution failure result if present. */
export function readFailureReason(result: unknown): string | undefined {
  return isRecord(result) && typeof result["reason"] === "string" ? result["reason"] : undefined;
}

/** True when a durable execution row crashed before handing off to a daemon or machine. */
export function isRecoverablePreHandoffExecution(execution: AgentExecutionRecord): boolean {
  return (
    execution.status === "spawning" &&
    execution.launchIntent !== null &&
    execution.machineId === null &&
    execution.daemonId === null &&
    execution.daemonAgentId === null
  );
}

/** Extract scalar JSON primitives from trigger run inputs for legacy expression evaluation. */
export function inputContext(value: unknown): Readonly<Record<string, JsonPrimitive>> {
  if (!isRecord(value)) return {};
  const inputs: Record<string, JsonPrimitive> = {};
  for (const [name, input] of Object.entries(value)) {
    if (
      input === null ||
      typeof input === "string" ||
      typeof input === "boolean" ||
      (typeof input === "number" && Number.isFinite(input))
    ) {
      inputs[name] = input;
    }
  }
  return inputs;
}

/** Build a legacy `ExpressionContext` for compiled 1-state / multi-step Hub triggers. */
export function legacyExpressionContext(
  run: AcceptedTriggerRunRecord,
  steps: readonly LegacyExpressionStep[],
  values: Readonly<Record<string, Expression>>,
): ExpressionContext {
  return {
    prompt: run.prompt,
    context: null,
    inputs: inputContext(run.inputs),
    steps: Object.fromEntries(
      steps.map((step) => [step.stepId, { status: step.status, output: step.output }]),
    ),
    values,
  };
}

/**
 * Derives a fallback `NormalizedIntegrationEvent` from a legacy `trigger_runs` row
 * when `state_data.event` was not recorded at acceptance time.
 */
export function fallbackEventFromTriggerRun(input: {
  readonly receiptId: string;
  readonly triggerContext: unknown;
  readonly prompt: string;
  readonly createdAt: Date;
}): NormalizedIntegrationEvent | undefined {
  if (input.prompt.length === 0 && !isRecord(input.triggerContext)) {
    return undefined;
  }
  const provider =
    isRecord(input.triggerContext) && typeof input.triggerContext["provider"] === "string"
      ? input.triggerContext["provider"]
      : "legacy";
  return {
    id: input.receiptId,
    type: `${provider}.trigger`,
    payload: isRecord(input.triggerContext) ? toWorkflowJsonObject(input.triggerContext) : {},
    prompt: input.prompt,
    occurredAt: input.createdAt,
  };
}

/** Derive a deterministic UUIDv5-shaped agent execution id for a durable workflow step attempt. */
export function durableExecutionId(intent: {
  readonly triggerRunId: string;
  readonly configurationRevisionId: string;
  readonly triggerName: string;
  readonly workflowStepRunId?: string | null | undefined;
}): string {
  const bytes = createHash("sha256")
    .update("paseo-durable-execution-v1\0")
    .update(intent.triggerRunId)
    .update("\0")
    .update(intent.configurationRevisionId)
    .update("\0")
    .update(intent.triggerName)
    .update("\0")
    .update(intent.workflowStepRunId ?? "")
    .digest()
    .subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Terminal workflow step statuses that must not be overwritten by later completions. */
export function isTerminalWorkflowStepStatus(status: WorkflowStepRunRecord["status"]): boolean {
  return (
    status === "succeeded" ||
    status === "failed" ||
    status === "timed_out" ||
    status === "cancelled" ||
    status === "skipped"
  );
}

/** Extract the explicit step outcome string from step completion output, defaulting to `"ok"`. */
export function extractWorkflowStepOutcome(
  input: Pick<WorkflowAgentCompletionInput, "stepStatus" | "stepOutput" | "result">,
): string | null {
  if (input.stepStatus !== "succeeded") return null;
  for (const candidate of [input.stepOutput, input.result]) {
    if (isRecord(candidate)) {
      const outcome = candidate["outcome"];
      if (typeof outcome === "string" && outcome.length > 0) return outcome;
    }
  }
  return "ok";
}
