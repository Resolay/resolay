CREATE TABLE "pull_request" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"owner" text NOT NULL,
	"name" text NOT NULL,
	"number" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pull_request_address" UNIQUE("owner","name","number"),
	CONSTRAINT "pull_request_lower_case" CHECK ("pull_request"."owner" = lower("pull_request"."owner") AND "pull_request"."name" = lower("pull_request"."name"))
);
--> statement-breakpoint
CREATE TABLE "task_pull_request" (
	"task_id" uuid NOT NULL,
	"pull_request_id" uuid NOT NULL,
	"title" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"removed_by" uuid,
	"removed_at" timestamp with time zone,
	CONSTRAINT "task_pull_request_task_id_pull_request_id_pk" PRIMARY KEY("task_id","pull_request_id"),
	CONSTRAINT "task_pull_request_title_length" CHECK (char_length("task_pull_request"."title") BETWEEN 1 AND 256)
);
--> statement-breakpoint
ALTER TABLE "task_pull_request" ADD CONSTRAINT "task_pull_request_task_id_task_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."task"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_pull_request" ADD CONSTRAINT "task_pull_request_pull_request_id_pull_request_id_fk" FOREIGN KEY ("pull_request_id") REFERENCES "public"."pull_request"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_pull_request" ADD CONSTRAINT "task_pull_request_created_by_actor_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."actor"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_pull_request" ADD CONSTRAINT "task_pull_request_removed_by_actor_id_fk" FOREIGN KEY ("removed_by") REFERENCES "public"."actor"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "task_pull_request_pull_request" ON "task_pull_request" USING btree ("pull_request_id");