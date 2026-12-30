import type { DatabaseRuntime } from "../db/runtime/index.js";
import { isRecord } from "./step-context.js";

const WORKFLOW_IR_TABLES = [
  "organization_trigger_revisions",
  "project_configuration_revisions",
] as const;

export interface WorkflowIrTriggerListMigrationResult {
  readonly organizationRevisions: number;
  readonly projectRevisions: number;
}

/**
 * Converts a stored `@getpaseo/workflows` 0.5.0 `workflow_ir` (map-shaped `on` plus top-level
 * `initial`) into the 0.6.0 list shape (`on: [{ ...binding, event, next: initial }]`).
 * Returns `undefined` when the row is already in list shape or not a legacy object map.
 */
export function convertLegacyWorkflowIrToTriggerList(
  workflowIr: unknown,
): Record<string, unknown> | undefined {
  if (!isRecord(workflowIr)) return undefined;
  const rawOn = workflowIr["on"];
  if (!isRecord(rawOn) || Array.isArray(rawOn)) return undefined;
  const initial = workflowIr["initial"];
  if (typeof initial !== "string" || initial.trim().length === 0) return undefined;

  const { initial: _initial, on: _on, ...rest } = workflowIr;
  const triggers: Record<string, unknown>[] = [];
  for (const [event, binding] of Object.entries(rawOn)) {
    triggers.push({
      ...(isRecord(binding) ? binding : {}),
      event,
      next: initial,
    });
  }
  return { ...rest, on: triggers };
}

/**
 * One-time idempotent startup conversion for stored `version: 2` `workflow_ir` rows whose
 * `on` is still an object map. Rows with `workflow_ir is null` (`version: 1`) or whose `on`
 * is already an array are untouched.
 */
export async function migrateLegacyWorkflowIrTriggers(
  runtime: DatabaseRuntime,
): Promise<WorkflowIrTriggerListMigrationResult> {
  let organizationRevisions = 0;
  let projectRevisions = 0;

  await runtime.transaction(async (transaction) => {
    for (const table of WORKFLOW_IR_TABLES) {
      const { rows } = await transaction.query<{ id: string; workflow_ir: unknown }>(
        `select id, workflow_ir
           from ${table}
          where workflow_ir is not null
            and jsonb_typeof(workflow_ir -> 'on') = 'object'`,
      );
      for (const row of rows) {
        const converted = convertLegacyWorkflowIrToTriggerList(row.workflow_ir);
        if (converted === undefined) continue;
        const updated = await transaction.query(
          `update ${table}
              set workflow_ir = $1::jsonb
            where id = $2
              and workflow_ir is not null
              and jsonb_typeof(workflow_ir -> 'on') = 'object'`,
          [JSON.stringify(converted), row.id],
        );
        if (table === "organization_trigger_revisions") {
          organizationRevisions += updated.rowCount;
        } else {
          projectRevisions += updated.rowCount;
        }
      }
    }
  });

  return { organizationRevisions, projectRevisions };
}
