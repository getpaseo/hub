import type {
  ConflictPolicyIR,
  TransitionTargetIR,
  WorkflowIR,
  WorkflowStepIR,
} from "@getpaseo/workflows/ir";
import type { TriggerDocumentIssue } from "../triggers/configuration/index.js";

export interface WorkflowCompositionValidationResult {
  /** Hard caller-side errors that block saving/deploying the candidate workflow. */
  readonly issues: readonly TriggerDocumentIssue[];
  /** Non-blocking warnings (callee-side impact on existing callers, or calling a disabled workflow). */
  readonly warnings: readonly string[];
}

/**
 * Validates cross-workflow `kind: workflow` composition across an organization when saving or
 * validating `candidate`:
 * - Caller-side (hard errors): target exists, declares `workflow.call`, required inputs are
 *   provided, callee finish outcomes are covered (or `*`), merged `on_conflict` does not combine
 *   `active: queue` with `success: keep`, and the org call graph is acyclic.
 * - Callee-side (warn-only): never hard-blocks saving a callee, reporting affected callers as
 *   warnings.
 */
export function validateWorkflowV2Composition(
  candidate: WorkflowIR,
  existingWorkflows: ReadonlyMap<string, WorkflowIR>,
): WorkflowCompositionValidationResult {
  const issues: TriggerDocumentIssue[] = [];
  const warnings: string[] = [];

  const orgWorkflows = new Map<string, WorkflowIR>(existingWorkflows);
  orgWorkflows.set(candidate.id, candidate);

  // 1. Caller-side hard checks on every `kind: workflow` step of `candidate`.
  for (const [stateId, step] of Object.entries(candidate.states)) {
    if (step.kind !== "workflow") continue;
    const callee = orgWorkflows.get(step.workflow);
    if (callee === undefined) {
      issues.push({
        path: ["states", stateId, "workflow"],
        message: `target workflow "${step.workflow}" does not exist in this organization`,
      });
      continue;
    }
    const callTrigger = callee.on.find((trigger) => trigger.event === "workflow.call");
    if (callTrigger === undefined) {
      issues.push({
        path: ["states", stateId, "workflow"],
        message: `target workflow "${step.workflow}" does not declare a workflow.call trigger`,
      });
      continue;
    }
    if (!callee.enabled) {
      warnings.push(
        `step "${stateId}" calls workflow "${step.workflow}", which is currently disabled`,
      );
    }

    for (const missingInput of findMissingRequiredInputs(step, callee, callTrigger.inputs)) {
      issues.push({
        path: ["states", stateId, "inputs", missingInput],
        message: `missing required input "${missingInput}" for workflow "${step.workflow}"`,
      });
    }

    for (const unhandledOutcome of findUnhandledCalleeOutcomes(step, callee)) {
      issues.push({
        path: ["states", stateId, "on"],
        message: `unhandled outcome "${unhandledOutcome}" from workflow "${step.workflow}"`,
      });
    }

    if (hasQueueKeepConflict(callee.onConflict, callTrigger.onConflict, step.onConflict)) {
      issues.push({
        path: ["states", stateId, "on_conflict"],
        message: `on_conflict cannot combine active: queue with success: keep when calling "${step.workflow}"`,
      });
    }
  }

  // 2. Acyclic call graph check starting from `candidate`.
  const cycle = findCallCycleFrom(candidate.id, orgWorkflows);
  if (cycle !== undefined) {
    issues.push({
      path: ["states", cycle.entryStepId, "workflow"],
      message: `workflow call cycle detected: ${cycle.path.join(" -> ")}`,
    });
  }

  // 3. Callee-side non-blocking warnings for other workflows calling `candidate`.
  const candidateCallTrigger = candidate.on.find((trigger) => trigger.event === "workflow.call");
  for (const [callerId, caller] of existingWorkflows.entries()) {
    if (callerId === candidate.id) continue;
    for (const [stateId, step] of Object.entries(caller.states)) {
      if (step.kind !== "workflow" || step.workflow !== candidate.id) continue;
      if (!candidate.enabled) {
        warnings.push(
          `workflow "${callerId}" (step "${stateId}") calls "${candidate.id}", which is disabled`,
        );
      }
      if (candidateCallTrigger === undefined) {
        warnings.push(
          `workflow "${callerId}" (step "${stateId}") calls "${candidate.id}", which does not declare a workflow.call trigger`,
        );
        continue;
      }
      for (const missingInput of findMissingRequiredInputs(
        step,
        candidate,
        candidateCallTrigger.inputs,
      )) {
        warnings.push(
          `workflow "${callerId}" (step "${stateId}") is missing required input "${missingInput}" for "${candidate.id}"`,
        );
      }
      for (const unhandledOutcome of findUnhandledCalleeOutcomes(step, candidate)) {
        warnings.push(
          `workflow "${callerId}" (step "${stateId}") does not handle outcome "${unhandledOutcome}" from "${candidate.id}"`,
        );
      }
      if (
        hasQueueKeepConflict(candidate.onConflict, candidateCallTrigger.onConflict, step.onConflict)
      ) {
        warnings.push(
          `workflow "${callerId}" (step "${stateId}") combines active: queue with success: keep on "${candidate.id}"`,
        );
      }
    }
  }

  return { issues, warnings };
}

function findMissingRequiredInputs(
  step: WorkflowStepIR,
  callee: WorkflowIR,
  triggerInputs: Readonly<Record<string, unknown>> | undefined,
): string[] {
  const missing: string[] = [];
  for (const [name, spec] of Object.entries(callee.inputs ?? {})) {
    if (spec.required !== true || spec.default !== undefined) continue;
    const providedByCaller = Object.hasOwn(step.inputs, name);
    const mappedByTrigger = triggerInputs !== undefined && Object.hasOwn(triggerInputs, name);
    if (!providedByCaller && !mappedByTrigger) {
      missing.push(name);
    }
  }
  return missing;
}

function findUnhandledCalleeOutcomes(step: WorkflowStepIR, callee: WorkflowIR): string[] {
  if (Object.hasOwn(step.on, "*")) return [];
  const outcomes = collectCalleeFinishOutcomes(callee);
  return outcomes.filter((outcome) => !Object.hasOwn(step.on, outcome));
}

function collectCalleeFinishOutcomes(workflow: WorkflowIR): string[] {
  const outcomes = new Set<string>();
  const recordTarget = (target: TransitionTargetIR | undefined): void => {
    if (target === undefined || !("finish" in target)) return;
    if (target.finish === "success" || target.finish === "skipped") {
      outcomes.add(target.outcome ?? target.finish);
    }
  };

  for (const step of Object.values(workflow.states)) {
    recordTarget(step.onMaxLoopsExceeded);
    if (step.kind === "branch") {
      for (const item of step.cases) recordTarget(item.target);
      recordTarget(step.else);
      continue;
    }
    for (const target of Object.values(step.on)) {
      recordTarget(target);
    }
    if ("onError" in step) recordTarget(step.onError);
    if ("onTimeout" in step) recordTarget(step.onTimeout);
  }
  return Array.from(outcomes).sort();
}

function hasQueueKeepConflict(
  workflowPolicy: ConflictPolicyIR | undefined,
  triggerPolicy: ConflictPolicyIR | undefined,
  stepPolicy: { readonly success?: "keep" | "replace" } | undefined,
): boolean {
  const active = triggerPolicy?.active ?? workflowPolicy?.active ?? "keep";
  const success =
    stepPolicy?.success ?? triggerPolicy?.success ?? workflowPolicy?.success ?? "replace";
  return active === "queue" && success === "keep";
}

function findCallCycleFrom(
  startId: string,
  workflows: ReadonlyMap<string, WorkflowIR>,
): { readonly entryStepId: string; readonly path: readonly string[] } | undefined {
  const startWorkflow = workflows.get(startId);
  if (startWorkflow === undefined) return undefined;

  for (const [stepId, step] of Object.entries(startWorkflow.states)) {
    if (step.kind !== "workflow") continue;
    if (step.workflow === startId) {
      return { entryStepId: stepId, path: [startId, startId] };
    }
    const visited = new Set<string>([startId]);
    const path = findPathToTarget(step.workflow, startId, workflows, visited, [startId]);
    if (path !== undefined) {
      return { entryStepId: stepId, path };
    }
  }
  return undefined;
}

function findPathToTarget(
  currentId: string,
  targetId: string,
  workflows: ReadonlyMap<string, WorkflowIR>,
  visited: Set<string>,
  prefix: readonly string[],
): readonly string[] | undefined {
  if (currentId === targetId) return [...prefix, currentId];
  if (visited.has(currentId)) return undefined;
  const workflow = workflows.get(currentId);
  if (workflow === undefined) return undefined;
  visited.add(currentId);
  const nextPrefix = [...prefix, currentId];
  for (const step of Object.values(workflow.states)) {
    if (step.kind !== "workflow") continue;
    const found = findPathToTarget(step.workflow, targetId, workflows, visited, nextPrefix);
    if (found !== undefined) return found;
  }
  visited.delete(currentId);
  return undefined;
}
