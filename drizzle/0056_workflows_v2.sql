CREATE TABLE "workflow_gates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"trigger_run_id" uuid NOT NULL,
	"workflow_id" text NOT NULL,
	"step_id" text NOT NULL,
	"step_attempt_id" uuid NOT NULL,
	"title" text NOT NULL,
	"summary" text,
	"recommended" text,
	"choices" jsonb NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"opened_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone,
	"resolved_choice" text,
	"resolved_note" text,
	"resolved_actor" text,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "workflow_gates_status_check" CHECK ("workflow_gates"."status" in ('open', 'resolved', 'expired', 'cancelled'))
);
--> statement-breakpoint
CREATE TABLE "workflow_outputs" (
	"scope_id" text NOT NULL,
	"workflow_id" text NOT NULL,
	"output_key" text NOT NULL,
	"payload" jsonb NOT NULL,
	"published_at" timestamp with time zone NOT NULL,
	CONSTRAINT "workflow_outputs_scope_id_workflow_id_output_key_pk" PRIMARY KEY("scope_id","workflow_id","output_key")
);
--> statement-breakpoint
CREATE TABLE "workflow_waits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"trigger_run_id" uuid NOT NULL,
	"step_attempt_id" uuid NOT NULL,
	"step_id" text NOT NULL,
	"kind" text NOT NULL,
	"integration_id" text,
	"step_name" text,
	"wait_key" text,
	"target_workflow_id" text,
	"gate_id" uuid,
	"wait_input" jsonb,
	"wake_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workflow_waits_kind_check" CHECK ("workflow_waits"."kind" in ('integration', 'wait_workflow', 'gate', 'sleep'))
);
--> statement-breakpoint
ALTER TABLE "organization_trigger_revisions" ADD COLUMN "workflow_ir" jsonb;--> statement-breakpoint
ALTER TABLE "project_configuration_revisions" ADD COLUMN "workflow_ir" jsonb;--> statement-breakpoint
ALTER TABLE "trigger_runs" ADD COLUMN "workflow_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "trigger_runs" ADD COLUMN "subject_key" text;--> statement-breakpoint
ALTER TABLE "trigger_runs" ADD COLUMN "current_state" text;--> statement-breakpoint
ALTER TABLE "trigger_runs" ADD COLUMN "loop_counts" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "trigger_runs" ADD COLUMN "state_data" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "workflow_step_runs" ADD COLUMN "attempt" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "workflow_step_runs" ADD COLUMN "execution_id" text;--> statement-breakpoint
ALTER TABLE "workflow_step_runs" ADD COLUMN "outcome" text;--> statement-breakpoint
ALTER TABLE "workflow_step_runs" ADD COLUMN "active_leases" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "workflow_gates" ADD CONSTRAINT "workflow_gates_trigger_run_fk" FOREIGN KEY ("trigger_run_id") REFERENCES "public"."trigger_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_gates" ADD CONSTRAINT "workflow_gates_step_attempt_fk" FOREIGN KEY ("step_attempt_id") REFERENCES "public"."workflow_step_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_outputs" ADD CONSTRAINT "workflow_outputs_scope_id_organization_id_fk" FOREIGN KEY ("scope_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_waits" ADD CONSTRAINT "workflow_waits_trigger_run_fk" FOREIGN KEY ("trigger_run_id") REFERENCES "public"."trigger_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_waits" ADD CONSTRAINT "workflow_waits_step_attempt_fk" FOREIGN KEY ("step_attempt_id") REFERENCES "public"."workflow_step_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_waits" ADD CONSTRAINT "workflow_waits_gate_fk" FOREIGN KEY ("gate_id") REFERENCES "public"."workflow_gates"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_gates_attempt_unique" ON "workflow_gates" USING btree ("step_attempt_id");--> statement-breakpoint
CREATE INDEX "workflow_gates_open_idx" ON "workflow_gates" USING btree ("workflow_id","opened_at") WHERE "workflow_gates"."status" = 'open';--> statement-breakpoint
CREATE INDEX "workflow_gates_run_idx" ON "workflow_gates" USING btree ("trigger_run_id");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_waits_attempt_unique" ON "workflow_waits" USING btree ("step_attempt_id");--> statement-breakpoint
CREATE INDEX "workflow_waits_run_idx" ON "workflow_waits" USING btree ("trigger_run_id");--> statement-breakpoint
CREATE INDEX "workflow_waits_kind_idx" ON "workflow_waits" USING btree ("kind");--> statement-breakpoint
CREATE INDEX "workflow_waits_wake_idx" ON "workflow_waits" USING btree ("wake_at") WHERE "workflow_waits"."wake_at" is not null;--> statement-breakpoint
CREATE INDEX "workflow_waits_workflow_output_idx" ON "workflow_waits" USING btree ("target_workflow_id","wait_key") WHERE "workflow_waits"."kind" = 'wait_workflow';--> statement-breakpoint
-- IF NOT EXISTS lets a large installation build these indexes beforehand with
-- CREATE [UNIQUE] INDEX CONCURRENTLY IF NOT EXISTS under the same names.
CREATE INDEX IF NOT EXISTS "trigger_runs_project_trigger_subject_idx" ON "trigger_runs" USING btree ("project_id","configured_trigger_name","subject_key") WHERE "trigger_runs"."subject_key" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "workflow_step_runs_trigger_step_attempt_unique" ON "workflow_step_runs" USING btree ("trigger_run_id","step_id","attempt");--> statement-breakpoint
DROP INDEX IF EXISTS "workflow_step_runs_trigger_step_unique";--> statement-breakpoint
ALTER TABLE "organization_triggers" DROP CONSTRAINT IF EXISTS "organization_triggers_format_check";--> statement-breakpoint
ALTER TABLE "organization_triggers" ADD CONSTRAINT "organization_triggers_format_check" CHECK ("organization_triggers"."format" in ('single_run', 'legacy_multistep', 'workflow_v2')) NOT VALID;--> statement-breakpoint
ALTER TABLE "organization_triggers" VALIDATE CONSTRAINT "organization_triggers_format_check";--> statement-breakpoint
ALTER TABLE "trigger_runs" DROP CONSTRAINT IF EXISTS "trigger_runs_status_check";--> statement-breakpoint
ALTER TABLE "trigger_runs" ADD CONSTRAINT "trigger_runs_status_check" CHECK ("trigger_runs"."status" in ('queued', 'running', 'waiting', 'paused', 'succeeded', 'failed', 'timed_out', 'cancelled', 'rejected')) NOT VALID;--> statement-breakpoint
ALTER TABLE "trigger_runs" VALIDATE CONSTRAINT "trigger_runs_status_check";--> statement-breakpoint
ALTER TABLE "workflow_step_runs" DROP CONSTRAINT IF EXISTS "workflow_step_runs_status_check";--> statement-breakpoint
ALTER TABLE "workflow_step_runs" ADD CONSTRAINT "workflow_step_runs_status_check" CHECK ("workflow_step_runs"."status" in ('pending', 'running', 'waiting', 'succeeded', 'skipped', 'failed', 'timed_out', 'cancelled')) NOT VALID;--> statement-breakpoint
ALTER TABLE "workflow_step_runs" VALIDATE CONSTRAINT "workflow_step_runs_status_check";