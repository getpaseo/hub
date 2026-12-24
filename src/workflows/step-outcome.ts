import type { OutcomeIR } from "@getpaseo/workflows";

/**
 * Why `reported` cannot end a step that declares `outcomes`, or undefined when it can. The agent
 * reads this as a tool error and calls again.
 */
export function outcomeRefusal(
  outcomes: readonly OutcomeIR[],
  reported: unknown,
): string | undefined {
  const names = outcomes.map((outcome) => outcome.id);
  if (typeof reported === "string" && names.includes(reported)) return undefined;
  return `outcome must be one of: ${names.join(", ")}`;
}

/** The outcome stored on an execution's result. A step that declares none stores none. */
export function reportedOutcome(result: unknown): string | undefined {
  if (typeof result !== "object" || result === null) return undefined;
  const outcome: unknown = Reflect.get(result, "outcome");
  return typeof outcome === "string" ? outcome : undefined;
}
