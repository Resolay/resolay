CREATE TABLE "task_template" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"team_id" uuid NOT NULL,
	"name" text NOT NULL,
	"title" text NOT NULL,
	"description" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "task_template_name" UNIQUE("team_id","name")
);
--> statement-breakpoint
ALTER TABLE "task_template" ADD CONSTRAINT "task_template_team_id_project_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;