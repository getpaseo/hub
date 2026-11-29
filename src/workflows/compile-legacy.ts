import {
  validateWorkflowIR,
  type AgentSpecIR,
  type AgentStepIR,
  type AgentTargetIR,
  type AllowOutputIR,
  type ExprNode,
  type InputSpecIR,
  type JsonObject,
  type JsonValue,
  type StepIR,
  type WorkflowIR,
  type WorktreeTargetIR,
} from "@getpaseo/workflows/ir";
import type {
  CompiledAgent,
  CompiledEnvironment,
  CompiledHubConfig,
  CompiledStep,
  CompiledTrigger,
} from "../config/compiler.js";
import type { WorktreeTarget } from "../config/index.js";
import { parseExpression, type Expression } from "./expression.js";
import { toWorkflowJsonObject, toWorkflowJsonValue } from "./json-bridge.js";

/**
 * Converts a legacy Hub `Expression` AST (`src/workflows/expression.ts`) into `@getpaseo/workflows` `ExprNode`.
 */
export function convertLegacyExpression(expression: Expression): ExprNode {
  switch (expression.kind) {
    case "literal":
      return { kind: "literal", value: expression.value };
    case "not":
      return { kind: "not", value: convertLegacyExpression(expression.value) };
    case "binary":
      return {
        kind: "binary",
        operator: expression.operator,
        left: convertLegacyExpression(expression.left),
        right: convertLegacyExpression(expression.right),
      };
    case "path":
      return convertLegacyPath(expression.value);
    default:
      throw new Error(`unsupported expression kind`);
  }
}

function convertLegacyPath(target: Extract<Expression, { kind: "path" }>["value"]): ExprNode {
  if (target.namespace === "values") {
    return { kind: "path", path: { namespace: "values", name: target.name } };
  }
  if (target.namespace === "steps") {
    return {
      kind: "path",
      path: {
        namespace: "steps",
        stepId: target.stepId,
        field: "outputs",
        path: target.path,
      },
    };
  }
  if (target.path === "prompt") {
    return { kind: "path", path: { namespace: "paseo", field: "prompt" } };
  }
  if (target.path === "context") {
    return { kind: "path", path: { namespace: "event", path: [] } };
  }
  if (target.path[0] === "inputs") {
    return { kind: "path", path: { namespace: "inputs", name: target.path[1] } };
  }
  return { kind: "path", path: { namespace: "execution", field: "id" } };
}

/**
 * Converts a legacy Hub `${{ ... }}` template string into an `@getpaseo/workflows` `ExprNode`.
 */
export function convertLegacyTemplate(template: string): ExprNode {
  const parts: (string | ExprNode)[] = [];
  let cursor = 0;
  while (cursor < template.length) {
    const start = template.indexOf("${{", cursor);
    if (start < 0) {
      parts.push(template.slice(cursor));
      break;
    }
    if (start > cursor) {
      parts.push(template.slice(cursor, start));
    }
    const end = template.indexOf("}}", start + 3);
    if (end < 0) {
      throw new Error("unterminated workflow template interpolation");
    }
    parts.push(convertLegacyExpression(parseExpression(template.slice(start + 3, end))));
    cursor = end + 2;
  }

  const nonEmpty = parts.filter((part) => typeof part !== "string" || part.length > 0);
  if (nonEmpty.length === 0) return { kind: "literal", value: "" };
  if (nonEmpty.length === 1) {
    const sole = nonEmpty[0]!;
    return typeof sole === "string" ? { kind: "literal", value: sole } : sole;
  }
  return { kind: "template", parts: nonEmpty };
}

/**
 * Compiles an existing Hub `CompiledTrigger` (1-state trigger shorthand or legacy multi-step
 * linear trigger) into a validated `@getpaseo/workflows` `WorkflowIR`.
 */
export function compileLegacyTriggerToWorkflowIR(
  trigger: CompiledTrigger,
  configuration: Pick<CompiledHubConfig, "environments">,
): WorkflowIR {
  const inputs = compileInputs(trigger.inputs);
  const values = compileValues(trigger.values);
  const binding = compileEventBinding(trigger.filters);
  const terminalOutputs = Object.keys(values).length > 0 ? values : undefined;

  const states: Record<string, StepIR> = {};
  for (const [index, step] of trigger.steps.entries()) {
    const nextStep = trigger.steps[index + 1];
    states[step.id] = compileStepToAgentIR(
      step,
      configuration.environments,
      nextStep?.id,
      terminalOutputs,
    );
  }

  return validateWorkflowIR({
    version: 1,
    id: trigger.name,
    enabled: true,
    on: { [trigger.on]: binding },
    ...(Object.keys(inputs).length === 0 ? {} : { inputs }),
    ...(Object.keys(values).length === 0 ? {} : { values }),
    maxRuntimeMs: trigger.maxRuntimeMs,
    initial: trigger.steps[0]!.id,
    states,
  });
}

function compileInputs(rawInputs: CompiledTrigger["inputs"]): Record<string, InputSpecIR> {
  const inputs: Record<string, InputSpecIR> = {};
  for (const [name, spec] of Object.entries(rawInputs)) {
    inputs[name] = {
      type: spec.type,
      ...(spec.required ? { required: true } : {}),
      ...(spec.default === undefined ? {} : { default: spec.default }),
      ...(spec.choices === undefined ? {} : { choices: spec.choices }),
    };
  }
  return inputs;
}

function compileValues(rawValues: CompiledTrigger["values"]): Record<string, ExprNode> {
  const values: Record<string, ExprNode> = {};
  for (const [name, expr] of Object.entries(rawValues)) {
    values[name] = convertLegacyExpression(expr);
  }
  return values;
}

function compileEventBinding(filters: CompiledTrigger["filters"]): {
  connection?: string;
  filters?: JsonObject;
} {
  if (filters === undefined) return {};
  const { connection, ...rest } = filters;
  const cleanedEntries: Record<string, JsonValue> = {};
  for (const [key, entry] of Object.entries(rest)) {
    if (entry !== undefined) {
      cleanedEntries[key] = toWorkflowJsonValue(entry);
    }
  }
  return {
    ...(connection === undefined ? {} : { connection }),
    ...(Object.keys(cleanedEntries).length === 0 ? {} : { filters: cleanedEntries }),
  };
}

function compileStepToAgentIR(
  step: CompiledStep,
  environments: readonly CompiledEnvironment[],
  nextStepId: string | undefined,
  terminalOutputs: Readonly<Record<string, ExprNode>> | undefined,
): AgentStepIR {
  const transitionTarget =
    nextStepId === undefined
      ? {
          terminal: "done" as const,
          ...(terminalOutputs === undefined ? {} : { outputs: terminalOutputs }),
        }
      : { next: nextStepId };

  const promptText = step.prompt
    .map((block) => (block.kind === "text" ? block.value : block.content))
    .join("\n");

  const envExprs: Record<string, ExprNode> = {};
  for (const [key, value] of Object.entries(step.env ?? {})) {
    envExprs[key] = { kind: "literal", value };
  }

  const allowOutputs: Record<string, AllowOutputIR> = {};
  for (const grant of step.allowOutputs) {
    allowOutputs[grant.type] = {
      ...(grant.max === undefined ? {} : { max: grant.max }),
      ...(grant.required ? { required: true } : {}),
    };
  }

  const target = compileStepTarget(step, environments);
  const agent = compileStepAgent(step);
  const tools = step.tools === undefined ? undefined : toWorkflowJsonObject(step.tools);
  const outputSchema =
    step.output === undefined ? undefined : toWorkflowJsonObject(step.output.schema);

  return {
    id: step.id,
    kind: "agent",
    ...(step.condition === undefined ? {} : { when: convertLegacyExpression(step.condition) }),
    target,
    ...(agent === undefined ? {} : { agent }),
    ...(step.continuation === undefined ? {} : { continuation: step.continuation }),
    ...(step.title === undefined ? {} : { title: convertLegacyTemplate(step.title) }),
    prompt: convertLegacyTemplate(promptText),
    maxRuntimeMs: step.maxRuntimeMs,
    idleTimeoutMs: step.idleTimeoutMs,
    ...(step.startupTimeoutMs === undefined ? {} : { startupTimeoutMs: step.startupTimeoutMs }),
    autoArchive: step.autoArchive,
    background: step.background,
    ...(Object.keys(envExprs).length === 0 ? {} : { env: envExprs }),
    ...(tools === undefined ? {} : { tools }),
    ...(outputSchema === undefined ? {} : { outputSchema }),
    ...(Object.keys(allowOutputs).length === 0 ? {} : { allowOutputs }),
    on: {
      "*": transitionTarget,
      ...(step.condition === undefined ? {} : { skipped: transitionTarget }),
    },
  };
}

function compileStepTarget(
  step: CompiledStep,
  environments: readonly CompiledEnvironment[],
): AgentTargetIR {
  const staticEnv = findStaticEnvironment(environments, step.environment);
  if (staticEnv === undefined) {
    return { environment: step.environment };
  }
  return {
    environment: staticEnv.name,
    daemon: staticEnv.daemon,
    cwd: staticEnv.cwd,
    ...(staticEnv.worktree === undefined
      ? {}
      : { worktree: convertWorktreeTarget(staticEnv.worktree) }),
  };
}

function compileStepAgent(step: CompiledStep): AgentSpecIR | undefined {
  if (!isStaticAgent(step.agent)) return undefined;
  return {
    provider: step.agent.provider,
    ...(step.agent.model === undefined ? {} : { model: step.agent.model }),
    ...(step.agent.mode === undefined ? {} : { mode: step.agent.mode }),
    ...(step.agent.thinkingOptionId === undefined
      ? {}
      : { thinkingOptionId: step.agent.thinkingOptionId }),
    ...(step.agent.options === undefined
      ? {}
      : { options: toWorkflowJsonObject(step.agent.options) }),
  };
}

function findStaticEnvironment(
  environments: readonly CompiledEnvironment[],
  nameExpr: string,
): Extract<CompiledEnvironment, { kind: "daemon" }> | undefined {
  if (nameExpr.includes("${{")) return undefined;
  const candidate = environments.find((env) => env.name === nameExpr);
  return candidate?.kind === "daemon" ? candidate : undefined;
}

function isStaticAgent(selection: CompiledStep["agent"]): selection is CompiledAgent {
  return !("selector" in selection);
}

function convertWorktreeTarget(worktree: WorktreeTarget): WorktreeTargetIR {
  switch (worktree.mode) {
    case "branch-off":
      return {
        mode: "branch-off",
        newBranch: convertLegacyTemplate(worktree.newBranch),
        ...(worktree.base === undefined ? {} : { base: worktree.base }),
      };
    case "checkout-branch":
      return {
        mode: "checkout-branch",
        branch: convertLegacyTemplate(worktree.branch),
      };
    case "checkout-pr":
      return {
        mode: "checkout-pr",
        prNumber: { kind: "literal", value: worktree.prNumber },
      };
    default:
      throw new Error(`unsupported worktree mode`);
  }
}
