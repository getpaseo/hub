import { randomUUID } from "node:crypto";
import type { DatabaseRuntime, QueryHandle, QueryRow } from "../../../db/runtime/index.js";
import { acceptWorkflowRun } from "../../../db/workflow-intake.js";
import { parseCompiledHubConfig, type CompiledTrigger } from "../../../config/compiler.js";
import { defaultInputs } from "../../invocation.js";
import { RecurrenceSchema, nextOccurrence, type Recurrence } from "../recurrence.js";
import type { ScheduleStore } from "../index.js";

interface DueSchedule extends QueryRow {
  trigger_id: string;
  organization_id: string;
  runtime_project_id: string;
  configuration_revision_id: string;
  normalized_configuration: unknown;
  recurrence: unknown;
  next_at: Date;
}

export class ScheduleRepository implements ScheduleStore {
  constructor(private readonly runtime: DatabaseRuntime) {}

  /** Called by trigger save while it holds the trigger row lock. */
  static async synchronize(
    transaction: QueryHandle,
    triggerId: string,
    recurrence: Recurrence | undefined,
    now: Date,
  ): Promise<void> {
    if (recurrence === undefined) {
      await transaction.query(
        "update trigger_schedules set recurrence = null, next_at = null where trigger_id = $1",
        [triggerId],
      );
      return;
    }
    await transaction.query(
      `insert into trigger_schedules (trigger_id, recurrence, next_at)
      values ($1, $2, $3) on conflict (trigger_id) do update
      set recurrence = excluded.recurrence,
          next_at = case when trigger_schedules.recurrence = excluded.recurrence then trigger_schedules.next_at else excluded.next_at end`,
      [triggerId, recurrence, nextOccurrence(recurrence, now)],
    );
  }

  async tick(now: Date): Promise<number> {
    // Lock the same owning trigger row as save, so disable/edit and occurrence acceptance serialize.
    // Limit each transaction; other processes can take the remaining unlocked triggers.
    return this.runtime.transaction(async (transaction) => {
      const due = await transaction.query<DueSchedule>(
        `select s.trigger_id, t.organization_id, t.runtime_project_id,
          p.active_configuration_revision_id as configuration_revision_id, r.normalized_configuration,
          s.recurrence, s.next_at
        from trigger_schedules s
        join organization_triggers t on t.id = s.trigger_id
        join projects p on p.id = t.runtime_project_id
        join project_configuration_revisions r on r.id = p.active_configuration_revision_id
        where t.enabled and s.next_at <= $1
        order by s.next_at, s.trigger_id
        for update of t, s skip locked limit 100`,
        [now],
      );
      let created = 0;
      for (const schedule of due.rows) {
        const recurrence = RecurrenceSchema.parse(schedule.recurrence);
        const configuration = parseCompiledHubConfig(schedule.normalized_configuration);
        const trigger = configuration.triggers.find(({ on }) => on === "schedule.tick");
        if (trigger === undefined) throw new Error("Scheduled trigger configuration is missing.");
        const maxConcurrency = trigger.maxConcurrency ?? 1;
        // The runtime project belongs to this trigger alone; manual runs in it do not count.
        // The organization and status filters let Postgres read only running runs through
        // trigger_runs_org_status_created_idx instead of the project's whole run history.
        const activeCount = (
          await transaction.query<{ count: number }>(
            `select count(*)::integer as count
             from trigger_runs tr
             join provider_event_receipts r on r.id = tr.provider_event_receipt_id
             where tr.organization_id = $1
               and tr.status in ('running', 'waiting', 'paused', 'queued')
               and tr.project_id = $2
               and r.provider = 'schedule'
               and r.source = 'schedule.tick'`,
            [schedule.organization_id, schedule.runtime_project_id],
          )
        ).rows[0]!.count;
        if (activeCount < maxConcurrency) {
          await enqueueOccurrence(transaction, schedule, trigger, now);
          created++;
        }
        await transaction.query("update trigger_schedules set next_at = $2 where trigger_id = $1", [
          schedule.trigger_id,
          nextOccurrence(recurrence, now),
        ]);
      }
      return created;
    });
  }
}

async function enqueueOccurrence(
  transaction: QueryHandle,
  schedule: DueSchedule,
  trigger: CompiledTrigger,
  now: Date,
): Promise<void> {
  const occurrence = schedule.next_at.toISOString();
  const deliveryId = `schedule:${schedule.trigger_id}:${occurrence}`;
  const receiptId = randomUUID();
  const event = {
    schedule: {
      trigger_id: schedule.trigger_id,
      scheduled_at: occurrence,
      timezone: RecurrenceSchema.parse(schedule.recurrence).timezone,
    },
  };
  const context = { provider: "schedule", deliveryId, event };
  await transaction.query(
    `insert into provider_event_receipts
    (id, organization_id, provider, delivery_id, source, payload, received_at, accepted_routes)
    values ($1, $2, 'schedule', $3, 'schedule.tick', $4, $5, $6)`,
    [
      receiptId,
      schedule.organization_id,
      deliveryId,
      event,
      now,
      JSON.stringify([
        {
          projectId: schedule.runtime_project_id,
          configurationRevisionId: schedule.configuration_revision_id,
          connectionId: null,
          resourceId: null,
        },
      ]),
    ],
  );
  await acceptWorkflowRun(transaction, {
    organizationId: schedule.organization_id,
    projectId: schedule.runtime_project_id,
    configurationRevisionId: schedule.configuration_revision_id,
    providerEventReceiptId: receiptId,
    configuredTriggerName: trigger.name,
    prompt: "",
    inputs: defaultInputs(trigger.inputs),
    triggerContext: context,
    outputContext: { provider: "schedule" },
    conversation: null,
    deadlineAt: new Date(now.getTime() + trigger.maxRuntimeMs),
    stepIds: trigger.steps.map(({ id }) => id),
    createdAt: now,
  });
}
