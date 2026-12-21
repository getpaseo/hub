ALTER TABLE "workflow_waits" DROP CONSTRAINT "workflow_waits_kind_check";--> statement-breakpoint
ALTER TABLE "execution_credential_leases" ALTER COLUMN "execution_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "workflow_waits" ADD CONSTRAINT "workflow_waits_kind_check" CHECK ("workflow_waits"."kind" in ('integration', 'wait_workflow', 'gate', 'sleep', 'pending')) NOT VALID;--> statement-breakpoint
ALTER TABLE "workflow_waits" VALIDATE CONSTRAINT "workflow_waits_kind_check";
