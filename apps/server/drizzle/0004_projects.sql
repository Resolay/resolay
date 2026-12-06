CREATE TYPE "public"."status_type" AS ENUM('triage', 'backlog', 'unstarted', 'started', 'completed', 'canceled');--> statement-breakpoint
CREATE TABLE "label" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"group_id" uuid,
	"project_id" uuid,
	"name" text NOT NULL,
	"color" text NOT NULL,
	CONSTRAINT "label_scope_name" UNIQUE NULLS NOT DISTINCT("project_id","name"),
	CONSTRAINT "label_color_format" CHECK ("label"."color" ~ '^#[0-9a-f]{6}$')
);
--> statement-breakpoint
CREATE TABLE "label_group" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"project_id" uuid,
	"name" text NOT NULL,
	CONSTRAINT "label_group_scope_name" UNIQUE NULLS NOT DISTINCT("project_id","name")
);
--> statement-breakpoint
CREATE TABLE "project" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"next_number" integer DEFAULT 1 NOT NULL,
	"agent_guidance" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_key_unique" UNIQUE("key"),
	CONSTRAINT "project_key_format" CHECK ("project"."key" ~ '^[A-Z][A-Z0-9]{1,9}$'),
	CONSTRAINT "project_next_number_positive" CHECK ("project"."next_number" >= 1)
);
--> statement-breakpoint
CREATE TABLE "project_member" (
	"project_id" uuid NOT NULL,
	"actor_id" uuid NOT NULL,
	"role" text DEFAULT 'member' NOT NULL,
	CONSTRAINT "project_member_project_id_actor_id_pk" PRIMARY KEY("project_id","actor_id"),
	CONSTRAINT "project_member_role" CHECK ("project_member"."role" IN ('admin', 'member'))
);
--> statement-breakpoint
CREATE TABLE "status" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"type" "status_type" NOT NULL,
	"color" text NOT NULL,
	"position" integer NOT NULL,
	CONSTRAINT "status_id_project" UNIQUE("id","project_id"),
	CONSTRAINT "status_project_name" UNIQUE("project_id","name"),
	CONSTRAINT "status_color_format" CHECK ("status"."color" ~ '^#[0-9a-f]{6}$'),
	CONSTRAINT "status_position_nonnegative" CHECK ("status"."position" >= 0)
);
--> statement-breakpoint
ALTER TABLE "label" ADD CONSTRAINT "label_group_id_label_group_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."label_group"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "label" ADD CONSTRAINT "label_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "label_group" ADD CONSTRAINT "label_group_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_member" ADD CONSTRAINT "project_member_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_member" ADD CONSTRAINT "project_member_actor_id_actor_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."actor"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "status" ADD CONSTRAINT "status_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "label_by_group" ON "label" USING btree ("group_id");--> statement-breakpoint
CREATE INDEX "project_member_actor" ON "project_member" USING btree ("actor_id");--> statement-breakpoint
UPDATE "webhook_subscription" SET "filter" = jsonb_set("filter", '{projectIds}', '[]') WHERE NOT "filter" ? 'projectIds';