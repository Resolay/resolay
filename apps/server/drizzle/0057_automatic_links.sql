CREATE TABLE "removed_pull_request" (
	"task_id" uuid NOT NULL,
	"pull_request_id" uuid NOT NULL,
	"github_repository_id" bigint,
	CONSTRAINT "removed_pull_request_once" UNIQUE NULLS NOT DISTINCT("task_id","pull_request_id","github_repository_id")
);
--> statement-breakpoint
ALTER TABLE "github_repository" ADD COLUMN "pulls_read_until" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "github_repository" ADD COLUMN "pulls_due_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "github_repository" ADD COLUMN "pulls_etag" text;--> statement-breakpoint
ALTER TABLE "task_pull_request" ADD COLUMN "kind" text;--> statement-breakpoint
ALTER TABLE "removed_pull_request" ADD CONSTRAINT "removed_pull_request_task_id_task_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."task"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "removed_pull_request" ADD CONSTRAINT "removed_pull_request_pull_request_id_pull_request_id_fk" FOREIGN KEY ("pull_request_id") REFERENCES "public"."pull_request"("id") ON DELETE no action ON UPDATE no action;