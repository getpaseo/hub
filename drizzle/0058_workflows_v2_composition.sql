DROP TABLE IF EXISTS "workflow_outputs" CASCADE;--> statement-breakpoint
ALTER TABLE "trigger_runs" DROP CONSTRAINT IF EXISTS "trigger_runs_status_check";--> statement-breakpoint
ALTER TABLE "workflow_waits" DROP CONSTRAINT IF EXISTS "workflow_waits_kind_check";--> statement-breakpoint
DELETE FROM "workflow_waits" WHERE "kind" = 'wait_workflow';--> statement-breakpoint
DROP INDEX IF EXISTS "trigger_runs_project_trigger_subject_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "workflow_waits_workflow_output_idx";--> statement-breakpoint
ALTER TABLE "trigger_runs" ADD COLUMN IF NOT EXISTS "finish_outcome" text;--> statement-breakpoint
ALTER TABLE "workflow_waits" ADD COLUMN IF NOT EXISTS "target_run_id" uuid;--> statement-breakpoint
ALTER TABLE "workflow_waits" ADD CONSTRAINT "workflow_waits_target_run_fk" FOREIGN KEY ("target_run_id") REFERENCES "public"."trigger_runs"("id") ON DELETE set null ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "workflow_waits" VALIDATE CONSTRAINT "workflow_waits_target_run_fk";--> statement-breakpoint
-- Hub runs Drizzle migrations inside a transaction (where PostgreSQL forbids CONCURRENTLY).
-- IF NOT EXISTS lets a large installation pre-build these v2-only partial indexes beforehand with
-- CREATE [UNIQUE] INDEX CONCURRENTLY IF NOT EXISTS under the same names.
CREATE UNIQUE INDEX IF NOT EXISTS "trigger_runs_v2_active_key_unique" ON "trigger_runs" USING btree ("project_id","subject_key") WHERE "trigger_runs"."workflow_version" = 2 and "trigger_runs"."subject_key" is not null and "trigger_runs"."status" in ('running', 'waiting', 'paused');--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "trigger_runs_v2_project_key_completed_idx" ON "trigger_runs" USING btree ("project_id","subject_key","completed_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "trigger_runs"."workflow_version" = 2 and "trigger_runs"."subject_key" is not null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workflow_waits_target_run_idx" ON "workflow_waits" USING btree ("target_run_id") WHERE "workflow_waits"."kind" = 'workflow' and "workflow_waits"."target_run_id" is not null;--> statement-breakpoint
ALTER TABLE "trigger_runs" ADD CONSTRAINT "trigger_runs_status_check" CHECK ("trigger_runs"."status" in ('queued', 'running', 'waiting', 'paused', 'succeeded', 'failed', 'timed_out', 'skipped', 'cancelled', 'rejected')) NOT VALID;--> statement-breakpoint
ALTER TABLE "trigger_runs" VALIDATE CONSTRAINT "trigger_runs_status_check";--> statement-breakpoint
ALTER TABLE "workflow_waits" ADD CONSTRAINT "workflow_waits_kind_check" CHECK ("workflow_waits"."kind" in ('integration', 'workflow', 'gate', 'sleep', 'pending')) NOT VALID;--> statement-breakpoint
ALTER TABLE "workflow_waits" VALIDATE CONSTRAINT "workflow_waits_kind_check";
