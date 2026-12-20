ALTER TABLE "daemons" ALTER COLUMN "daemon_public_key" DROP NOT NULL;--> statement-breakpoint
UPDATE "daemons" SET "daemon_public_key" = NULL WHERE "daemon_public_key" IS NOT NULL;
