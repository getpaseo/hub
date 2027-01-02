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

export interface ValidateWorkflowV2CompositionOptions {
  /** Previous trigger name when editing and renaming an existing trigger by ID. */
  readonly previousName?: string;
}

type CallCompatibilityFinding =
  | { readonly kind: "missing_target"; readonly target: string }
  | { readonly kind: "missing_workflow_call"; readonly target: string }
  | { readonly kind: "target_disabled"; readonly target: string }
  | { readonly kind: "missing_required_input"; readonly target: string; readonly inputName: string }
  | { readonly kind: "unhandled_outcome"; readonly target: string; readonly outcome: string }
  | { readonly kind: "queue_keep_conflict"; readonly target: string };

/**
 * Validates cross-workflow `kind: workflow` composition across an organization when saving or
 * validating `candidate`:
 * - Caller-side (hard errors): target exists, declares `workflow.call`, required inputs are
 *   provided, callee finish outcomes are covered (or `*`), merged `on_conflict` does not combine
 *   `active: queue` with `success: keep`, and the org call graph is acyclic.
 * - Callee-side (warn-only): never hard-blocks saving a callee, evaluating every affected caller
 *   with the exact same compatibility rules and reporting incompatibilities (including renames) as
 *   warnings.
 *
 * `existingWorkflows` should contain every *other* `workflow_v2` trigger in the organization (the
 * edited trigger itself excluded by ID); passing `options.previousName` also drops any stale entry
 * under the old name and warns callers still targeting that old name.
 */
export function validateWorkflowV2Composition(
  candidate: WorkflowIR,
  existingWorkflows: ReadonlyMap<string, WorkflowIR>,
  options: ValidateWorkflowV2CompositionOptions = {},
): WorkflowCompositionValidationResult {
  const issues: TriggerDocumentIssue[] = [];
  const warnings: string[] = [];

  const renamedFrom =
    options.previousName !== undefined && options.previousName !== candidate.id
      ? options.previousName
      : undefined;

  const otherWorkflows = new Map<string, WorkflowIR>();
  for (const [name, workflow] of existingWorkflows.entries()) {
    if (name === candidate.id || name === renamedFrom) continue;
    otherWorkflows.set(name, workflow);
  }

  const proposedGraph = new Map<string, WorkflowIR>(otherWorkflows);
  proposedGraph.set(candidate.id, candidate);

  // 1. Caller-side checks on every `kind: workflow` step of `candidate`.
  for (const [stateId, step] of Object.entries(candidate.states)) {
    if (step.kind !== "workflow") continue;
    const findings = evaluateWorkflowCallStep(step, proposedGraph.get(step.workflow));
    for (const finding of findings) {
      if (finding.kind === "target_disabled") {
        warnings.push(
          `step "${stateId}" calls workflow "${finding.target}", which is currently disabled`,
        );
        continue;
      }
      issues.push(toCallerIssue(stateId, finding));
    }
  }

  // 2. Acyclic call graph check starting from `candidate`.
  const cycle = findCallCycleFrom(candidate.id, proposedGraph);
  if (cycle !== undefined) {
    issues.push({
      path: ["states", cycle.entryStepId, "workflow"],
      message: `workflow call cycle detected: ${cycle.path.join(" -> ")}`,
    });
  }

  // 3. Callee-side non-blocking warnings for other workflows calling `candidate` or its old name.
  const affectedTargets = new Set<string>([candidate.id]);
  if (renamedFrom !== undefined) affectedTargets.add(renamedFrom);

  for (const [callerId, caller] of otherWorkflows.entries()) {
    for (const [stateId, step] of Object.entries(caller.states)) {
      if (step.kind !== "workflow" || !affectedTargets.has(step.workflow)) continue;
      const findings = evaluateWorkflowCallStep(step, proposedGraph.get(step.workflow));
      for (const finding of findings) {
        warnings.push(toCalleeWarning(callerId, stateId, finding, renamedFrom, candidate.id));
      }
    }
  }

  return { issues, warnings };
}

/** Single source of truth for caller-callee compatibility used for both hard errors and warnings. */
function evaluateWorkflowCallStep(
  step: WorkflowStepIR,
  callee: WorkflowIR | undefined,
): CallCompatibilityFinding[] {
  if (callee === undefined) {
    return [{ kind: "missing_target", target: step.workflow }];
  }
  const findings: CallCompatibilityFinding[] = [];
  if (!callee.enabled) {
    findings.push({ kind: "target_disabled", target: step.workflow });
  }
  const callTrigger = callee.on.find((trigger) => trigger.event === "workflow.call");
  if (callTrigger === undefined) {
    findings.push({ kind: "missing_workflow_call", target: step.workflow });
    return findings;
  }
  for (const inputName of findMissingRequiredInputs(step, callee, callTrigger.inputs)) {
    findings.push({ kind: "missing_required_input", target: step.workflow, inputName });
  }
  for (const outcome of findUnhandledCalleeOutcomes(step, callee)) {
    findings.push({ kind: "unhandled_outcome", target: step.workflow, outcome });
  }
  if (hasQueueKeepConflict(callee.onConflict, callTrigger.onConflict, step.onConflict)) {
    findings.push({ kind: "queue_keep_conflict", target: step.workflow });
  }
  return findings;
}

function toCallerIssue(
  stateId: string,
  finding: Exclude<CallCompatibilityFinding, { kind: "target_disabled" }>,
): TriggerDocumentIssue {
  switch (finding.kind) {
    case "missing_target":
      return {
        path: ["states", stateId, "workflow"],
        message: `target workflow "${finding.target}" does not exist in this organization`,
      };
    case "missing_workflow_call":
      return {
        path: ["states", stateId, "workflow"],
        message: `target workflow "${finding.target}" does not declare a workflow.call trigger`,
      };
    case "missing_required_input":
      return {
        path: ["states", stateId, "inputs", finding.inputName],
        message: `missing required input "${finding.inputName}" for workflow "${finding.target}"`,
      };
    case "unhandled_outcome":
      return {
        path: ["states", stateId, "on"],
        message: `unhandled outcome "${finding.outcome}" from workflow "${finding.target}"`,
      };
    case "queue_keep_conflict":
      return {
        path: ["states", stateId, "on_conflict"],
        message: `on_conflict cannot combine active: queue with success: keep when calling "${finding.target}"`,
      };
    default: {
      const exhaustive: never = finding;
      throw new Error(`unexpected finding: ${String(exhaustive)}`);
    }
  }
}

function toCalleeWarning(
  callerId: string,
  stateId: string,
  finding: CallCompatibilityFinding,
  renamedFrom: string | undefined,
  candidateId: string,
): string {
  switch (finding.kind) {
    case "missing_target":
      return renamedFrom !== undefined && finding.target === renamedFrom
        ? `workflow "${callerId}" (step "${stateId}") calls "${finding.target}", which is being renamed to "${candidateId}"`
        : `workflow "${callerId}" (step "${stateId}") calls "${finding.target}", which does not exist`;
    case "target_disabled":
      return `workflow "${callerId}" (step "${stateId}") calls "${finding.target}", which is disabled`;
    case "missing_workflow_call":
      return `workflow "${callerId}" (step "${stateId}") calls "${finding.target}", which does not declare a workflow.call trigger`;
    case "missing_required_input":
      return `workflow "${callerId}" (step "${stateId}") is missing required input "${finding.inputName}" for "${finding.target}"`;
    case "unhandled_outcome":
      return `workflow "${callerId}" (step "${stateId}") does not handle outcome "${finding.outcome}" from "${finding.target}"`;
    case "queue_keep_conflict":
      return `workflow "${callerId}" (step "${stateId}") combines active: queue with success: keep on "${finding.target}"`;
    default: {
      const exhaustive: never = finding;
      throw new Error(`unexpected finding: ${String(exhaustive)}`);
    }
  }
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
