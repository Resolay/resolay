CREATE TABLE "outcome" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"state" text DEFAULT 'backlog' NOT NULL,
	"lead_team_id" uuid NOT NULL,
	"lead_id" uuid,
	"start_on" date,
	"target_on" date,
	"archived_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outcome_name_length" CHECK (length(btrim("outcome"."name")) BETWEEN 1 AND 255),
	CONSTRAINT "outcome_state" CHECK ("outcome"."state" IN ('backlog', 'planned', 'started', 'paused', 'completed', 'canceled')),
	CONSTRAINT "outcome_dates" CHECK ("outcome"."target_on" >= "outcome"."start_on")
);
--> statement-breakpoint
CREATE TABLE "outcome_team" (
	"outcome_id" uuid NOT NULL,
	"team_id" uuid NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outcome_team_outcome_id_team_id_pk" PRIMARY KEY("outcome_id","team_id")
);
--> statement-breakpoint
ALTER TABLE "task" ADD COLUMN "outcome_id" uuid;--> statement-breakpoint
ALTER TABLE "outcome" ADD CONSTRAINT "outcome_lead_id_actor_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."actor"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outcome" ADD CONSTRAINT "outcome_lead_team_takes_part" FOREIGN KEY ("id","lead_team_id") REFERENCES "public"."outcome_team"("outcome_id","team_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outcome_team" ADD CONSTRAINT "outcome_team_outcome_id_outcome_id_fk" FOREIGN KEY ("outcome_id") REFERENCES "public"."outcome"("id") ON DELETE no action ON UPDATE no action DEFERRABLE INITIALLY DEFERRED;--> statement-breakpoint
ALTER TABLE "outcome_team" ADD CONSTRAINT "outcome_team_team_id_project_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."project"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "outcome_team_team" ON "outcome_team" USING btree ("team_id","outcome_id");--> statement-breakpoint
ALTER TABLE "task" ADD CONSTRAINT "task_outcome_team" FOREIGN KEY ("outcome_id","project_id") REFERENCES "public"."outcome_team"("outcome_id","team_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "task_outcome" ON "task" USING btree ("outcome_id","project_id") WHERE "task"."outcome_id" IS NOT NULL;