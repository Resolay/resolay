CREATE TABLE "team_pull_request_status" (
	"project_id" uuid NOT NULL,
	"stage" text NOT NULL,
	"status_id" uuid,
	CONSTRAINT "team_pull_request_status_project_id_stage_pk" PRIMARY KEY("project_id","stage")
);
--> statement-breakpoint
ALTER TABLE "github_repository" ADD COLUMN "connected_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "task" ADD COLUMN "pull_request_stage" text;--> statement-breakpoint
ALTER TABLE "team_pull_request_status" ADD CONSTRAINT "team_pull_request_status_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_pull_request_status" ADD CONSTRAINT "team_pull_request_status_in_project" FOREIGN KEY ("status_id","project_id") REFERENCES "public"."status"("id","project_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "github_repository_owner_name" ON "github_repository" USING btree ("owner","name");--> statement-breakpoint
UPDATE "task" SET "pull_request_stage" = "found"."stage" FROM (
	SELECT "link"."task_id", (ARRAY['draft', 'opened', 'review'])[min(CASE WHEN "draft" THEN 1 WHEN "review_requested" OR "review_decision" <> 'none' THEN 3 ELSE 2 END)] AS "stage"
	FROM "task_pull_request" AS "link" JOIN "pull_request" ON "pull_request"."id" = "link"."pull_request_id"
	WHERE "pull_request"."state" = 'open' AND "link"."kind" IS DISTINCT FROM 'relates'
	GROUP BY "link"."task_id"
) AS "found" WHERE "task"."id" = "found"."task_id";
