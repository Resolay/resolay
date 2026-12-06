CREATE TYPE "public"."comment_type" AS ENUM('comment', 'handoff', 'agent_progress');--> statement-breakpoint
CREATE TABLE "comment" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"task_id" uuid NOT NULL,
	"author_id" uuid NOT NULL,
	"author_kind" "actor_kind" NOT NULL,
	"type" "comment_type" NOT NULL,
	"change_id" uuid,
	"parent_id" uuid,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"edited_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "comment_change_unique" UNIQUE("change_id"),
	CONSTRAINT "comment_id_task" UNIQUE("id","task_id"),
	CONSTRAINT "comment_handoff_has_change" CHECK (("comment"."type" = 'handoff') = ("comment"."change_id" IS NOT NULL)),
	CONSTRAINT "comment_agent_progress_by_agent" CHECK ("comment"."type" <> 'agent_progress' OR "comment"."author_kind" = 'agent'),
	CONSTRAINT "comment_body_not_empty" CHECK (length("comment"."body") > 0)
);
--> statement-breakpoint
CREATE TABLE "idempotency_key" (
	"actor_id" uuid NOT NULL,
	"key" text NOT NULL,
	"fingerprint" "bytea" NOT NULL,
	"response_status" smallint NOT NULL,
	"response_body" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "idempotency_key_actor_id_key_pk" PRIMARY KEY("actor_id","key")
);
--> statement-breakpoint
CREATE TABLE "task" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"project_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"status_id" uuid NOT NULL,
	"priority" smallint DEFAULT 0 NOT NULL,
	"assignee_id" uuid,
	"delegate_id" uuid,
	"holder_id" uuid GENERATED ALWAYS AS (coalesce(delegate_id, assignee_id)) STORED,
	"creator_id" uuid NOT NULL,
	"due_on" date,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	"canceled_at" timestamp with time zone,
	"archived_at" timestamp with time zone,
	CONSTRAINT "task_project_number" UNIQUE("project_id","number"),
	CONSTRAINT "task_delegate_is_not_assignee" CHECK ("task"."delegate_id" <> "task"."assignee_id"),
	CONSTRAINT "task_title_length" CHECK (length("task"."title") BETWEEN 1 AND 500),
	CONSTRAINT "task_priority_range" CHECK ("task"."priority" BETWEEN 0 AND 4),
	CONSTRAINT "task_number_positive" CHECK ("task"."number" >= 1),
	CONSTRAINT "task_version_positive" CHECK ("task"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "task_change" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"task_id" uuid NOT NULL,
	"actor_id" uuid NOT NULL,
	"changes" jsonb NOT NULL,
	"relay" boolean GENERATED ALWAYS AS (changes ? 'assigneeId' OR changes ? 'delegateId') STORED NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_change_id_task" UNIQUE("id","task_id"),
	CONSTRAINT "task_change_not_empty" CHECK (jsonb_typeof("task_change"."changes") = 'object' AND "task_change"."changes" <> '{}'::jsonb)
);
--> statement-breakpoint
CREATE TABLE "task_label" (
	"task_id" uuid NOT NULL,
	"label_id" uuid NOT NULL,
	"group_id" uuid,
	CONSTRAINT "task_label_task_id_label_id_pk" PRIMARY KEY("task_id","label_id"),
	CONSTRAINT "task_label_one_per_group" UNIQUE("task_id","group_id")
);
--> statement-breakpoint
ALTER TABLE "comment" ADD CONSTRAINT "comment_task_id_task_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."task"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comment" ADD CONSTRAINT "comment_author" FOREIGN KEY ("author_id","author_kind") REFERENCES "public"."actor"("id","kind") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comment" ADD CONSTRAINT "comment_change_same_task" FOREIGN KEY ("change_id","task_id") REFERENCES "public"."task_change"("id","task_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comment" ADD CONSTRAINT "comment_parent_same_task" FOREIGN KEY ("parent_id","task_id") REFERENCES "public"."comment"("id","task_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task" ADD CONSTRAINT "task_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task" ADD CONSTRAINT "task_assignee_id_actor_id_fk" FOREIGN KEY ("assignee_id") REFERENCES "public"."actor"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task" ADD CONSTRAINT "task_delegate_id_actor_id_fk" FOREIGN KEY ("delegate_id") REFERENCES "public"."actor"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task" ADD CONSTRAINT "task_creator_id_actor_id_fk" FOREIGN KEY ("creator_id") REFERENCES "public"."actor"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task" ADD CONSTRAINT "task_status_in_project" FOREIGN KEY ("status_id","project_id") REFERENCES "public"."status"("id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_change" ADD CONSTRAINT "task_change_task_id_task_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."task"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_change" ADD CONSTRAINT "task_change_actor_id_actor_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."actor"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_label" ADD CONSTRAINT "task_label_task_id_task_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."task"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_label" ADD CONSTRAINT "task_label_label_id_label_id_fk" FOREIGN KEY ("label_id") REFERENCES "public"."label"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_label" ADD CONSTRAINT "task_label_group_id_label_group_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."label_group"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "comment_task" ON "comment" USING btree ("task_id","id");--> statement-breakpoint
CREATE INDEX "task_holder" ON "task" USING btree ("holder_id") WHERE "task"."holder_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_delegate" ON "task" USING btree ("delegate_id") WHERE "task"."delegate_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_change_task" ON "task_change" USING btree ("task_id","id");--> statement-breakpoint
CREATE INDEX "task_change_relay" ON "task_change" USING btree ("task_id","id") WHERE "task_change"."relay";--> statement-breakpoint
CREATE INDEX "task_label_label" ON "task_label" USING btree ("label_id");--> statement-breakpoint
CREATE FUNCTION "task_label_group_from_label"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	NEW.group_id := (SELECT "group_id" FROM "label" WHERE "id" = NEW.label_id);
	RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "task_label_group_from_label" BEFORE INSERT OR UPDATE ON "task_label" FOR EACH ROW EXECUTE FUNCTION "task_label_group_from_label"();--> statement-breakpoint
CREATE FUNCTION "comment_type_and_change_fixed"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF NEW.type IS DISTINCT FROM OLD.type OR NEW.change_id IS DISTINCT FROM OLD.change_id THEN
		RAISE EXCEPTION 'comment_type_and_change_fixed: a comment keeps its type and change'
			USING ERRCODE = 'check_violation', TABLE = 'comment', CONSTRAINT = 'comment_type_and_change_fixed';
	END IF;
	RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "comment_type_and_change_fixed" BEFORE UPDATE ON "comment" FOR EACH ROW EXECUTE FUNCTION "comment_type_and_change_fixed"();
