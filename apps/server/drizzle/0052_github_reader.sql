ALTER TABLE "pull_request" ADD COLUMN "github_repository_id" bigint;--> statement-breakpoint
ALTER TABLE "pull_request" ADD COLUMN "title" text;--> statement-breakpoint
ALTER TABLE "pull_request" ADD COLUMN "head_sha" text;--> statement-breakpoint
ALTER TABLE "pull_request" ADD COLUMN "state" text;--> statement-breakpoint
ALTER TABLE "pull_request" ADD COLUMN "draft" boolean;--> statement-breakpoint
ALTER TABLE "pull_request" ADD COLUMN "review_requested" boolean;--> statement-breakpoint
ALTER TABLE "pull_request" ADD COLUMN "review_decision" text;--> statement-breakpoint
ALTER TABLE "pull_request" ADD COLUMN "check_runs" text;--> statement-breakpoint
ALTER TABLE "pull_request" ADD COLUMN "commit_status" text;--> statement-breakpoint
ALTER TABLE "pull_request" ADD COLUMN "etags" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "pull_request" ADD COLUMN "closed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "pull_request" ADD COLUMN "read_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "pull_request" ADD COLUMN "next_read_at" timestamp with time zone DEFAULT now();--> statement-breakpoint
ALTER TABLE "pull_request" ADD COLUMN "claimed_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "pull_request" ADD COLUMN "reads_wanted" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "pull_request" ADD COLUMN "reads_done" integer DEFAULT 0 NOT NULL;