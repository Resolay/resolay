ALTER TABLE "task" ALTER COLUMN "status_since" SET DEFAULT date_trunc('ms', now());--> statement-breakpoint
UPDATE "task" SET "status_since" = date_trunc('ms', "status_since") WHERE "status_since" <> date_trunc('ms', "status_since");
