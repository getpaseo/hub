import type { JsonPrimitive } from "../config/compiler.js";
import type {
  AgentExecutionRecord,
  WorkflowAgentCompletionInput,
  WorkflowStepRunRecord,
} from "../db/types.js";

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

/** Extract scalar JSON primitives from trigger run inputs. */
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
