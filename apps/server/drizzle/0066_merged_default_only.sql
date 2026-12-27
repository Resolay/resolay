ALTER TABLE "project" ADD COLUMN "merged_default_only" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "pull_request" ADD COLUMN "merged_into_default" boolean;