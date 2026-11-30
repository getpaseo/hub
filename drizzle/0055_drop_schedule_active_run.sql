ALTER TABLE "trigger_schedules" DROP CONSTRAINT "trigger_schedules_active_run_id_trigger_runs_id_fk";
--> statement-breakpoint
ALTER TABLE "trigger_schedules" DROP COLUMN "active_run_id";