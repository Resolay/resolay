CREATE TABLE "project_key" (
	"key" text PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	CONSTRAINT "project_key_held_by_project" UNIQUE("key","project_id")
);
--> statement-breakpoint
CREATE TABLE "task_alias" (
	"project_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"task_id" uuid NOT NULL,
	CONSTRAINT "task_alias_number_held_once" PRIMARY KEY("project_id","number"),
	CONSTRAINT "task_alias_task_place" UNIQUE("task_id","project_id","number"),
	CONSTRAINT "task_alias_number_positive" CHECK ("task_alias"."number" >= 1)
);
--> statement-breakpoint
ALTER TABLE "task_alias" ADD CONSTRAINT "task_alias_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_key_project" ON "project_key" USING btree ("project_id");--> statement-breakpoint
INSERT INTO "project_key" ("key", "project_id") SELECT "key", "id" FROM "project";--> statement-breakpoint
INSERT INTO "task_alias" ("project_id", "number", "task_id") SELECT "project_id", "number", "id" FROM "task";--> statement-breakpoint
UPDATE "event" SET "data" = jsonb_set("data", '{blockers}', (SELECT coalesce(jsonb_agg("entry" || jsonb_build_object('projectId', "task"."project_id") ORDER BY "position"), '[]'::jsonb) FROM jsonb_array_elements("event"."data"->'blockers') WITH ORDINALITY AS "listed"("entry", "position") JOIN "task" ON "task"."id" = ("entry"->>'id')::uuid)) WHERE "type" = 'task.unblocked';--> statement-breakpoint
UPDATE "event" SET "data" = jsonb_set("data", '{children}', (SELECT coalesce(jsonb_agg("entry" || jsonb_build_object('projectId', "task"."project_id") ORDER BY "position"), '[]'::jsonb) FROM jsonb_array_elements("event"."data"->'children') WITH ORDINALITY AS "listed"("entry", "position") JOIN "task" ON "task"."id" = ("entry"->>'id')::uuid)) WHERE "type" = 'task.children_resolved';--> statement-breakpoint
ALTER TABLE "project" ADD CONSTRAINT "project_current_key_reserved" FOREIGN KEY ("key","id") REFERENCES "public"."project_key"("key","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task" ADD CONSTRAINT "task_place_in_alias" FOREIGN KEY ("id","project_id","number") REFERENCES "public"."task_alias"("task_id","project_id","number") ON DELETE no action ON UPDATE no action;