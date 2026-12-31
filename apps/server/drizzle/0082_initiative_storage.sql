CREATE TABLE "initiative" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"home_outcome_id" uuid NOT NULL,
	"home_linked" boolean GENERATED ALWAYS AS (true) STORED,
	"name" text NOT NULL,
	"goal" text NOT NULL,
	"owner_id" uuid NOT NULL,
	"owner_kind" "actor_kind" NOT NULL,
	"target_on" date NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "initiative_owner_kind" CHECK ("initiative"."owner_kind" IN ('human', 'agent')),
	CONSTRAINT "initiative_name" CHECK ("initiative"."name" ~ '[^[:space:]]'),
	CONSTRAINT "initiative_goal" CHECK ("initiative"."goal" ~ '[^[:space:]]'),
	CONSTRAINT "initiative_version" CHECK ("initiative"."version" >= 1)
);
CREATE TABLE "initiative_outcome" (
	"initiative_id" uuid NOT NULL,
	"outcome_id" uuid NOT NULL,
	"linked" boolean DEFAULT true NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "initiative_outcome_initiative_id_outcome_id_pk" PRIMARY KEY("initiative_id","outcome_id"),
	CONSTRAINT "initiative_outcome_link" UNIQUE("initiative_id","outcome_id","linked"),
	CONSTRAINT "initiative_outcome_version" CHECK ("initiative_outcome"."version" >= 1)
);
CREATE TABLE "milestone" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"outcome_id" uuid NOT NULL,
	"name" text NOT NULL,
	"target_on" date NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "milestone_outcome" UNIQUE("outcome_id","id"),
	CONSTRAINT "milestone_name" CHECK ("milestone"."name" ~ '[^[:space:]]'),
	CONSTRAINT "milestone_version" CHECK ("milestone"."version" >= 1)
);
CREATE TABLE "required_task" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"initiative_id" uuid,
	"milestone_id" uuid,
	"outcome_id" uuid,
	"task_id" uuid NOT NULL,
	"origin" text NOT NULL,
	"included" boolean DEFAULT true NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "required_task_parent" CHECK (num_nonnulls("required_task"."initiative_id", "required_task"."milestone_id") = 1
        AND ("required_task"."milestone_id" IS NULL) = ("required_task"."outcome_id" IS NULL)),
	CONSTRAINT "required_task_origin" CHECK ("required_task"."origin" IN ('initial', 'added')),
	CONSTRAINT "required_task_version" CHECK ("required_task"."version" >= 1)
);
CREATE TABLE "scope_decision" (
	"required_task_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"action" text NOT NULL,
	"actor_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "scope_decision_required_task_id_version_pk" PRIMARY KEY("required_task_id","version"),
	CONSTRAINT "scope_decision_action" CHECK (("scope_decision"."version" = 1 AND "scope_decision"."action" IN ('initial', 'add'))
        OR ("scope_decision"."version" > 1 AND "scope_decision"."action" IN ('exclude', 'restore')))
);
CREATE INDEX "initiative_home" ON "initiative" USING btree ("home_outcome_id","id");
CREATE INDEX "initiative_outcome_reverse" ON "initiative_outcome" USING btree ("outcome_id","initiative_id");
CREATE UNIQUE INDEX "required_task_initiative_task" ON "required_task" USING btree ("initiative_id","task_id") WHERE "required_task"."initiative_id" IS NOT NULL;
CREATE UNIQUE INDEX "required_task_milestone_task" ON "required_task" USING btree ("milestone_id","task_id") WHERE "required_task"."milestone_id" IS NOT NULL;
CREATE UNIQUE INDEX "required_task_included_milestone" ON "required_task" USING btree ("outcome_id","task_id") WHERE "required_task"."milestone_id" IS NOT NULL AND "required_task"."included";
CREATE INDEX "required_task_task" ON "required_task" USING btree ("task_id");
ALTER TABLE "initiative" ADD CONSTRAINT "initiative_home_linked" FOREIGN KEY ("id","home_outcome_id","home_linked") REFERENCES "public"."initiative_outcome"("initiative_id","outcome_id","linked") ON DELETE no action ON UPDATE no action DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE "initiative_outcome" ADD CONSTRAINT "initiative_outcome_initiative_id_initiative_id_fk" FOREIGN KEY ("initiative_id") REFERENCES "public"."initiative"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "required_task" ADD CONSTRAINT "required_task_initiative_id_initiative_id_fk" FOREIGN KEY ("initiative_id") REFERENCES "public"."initiative"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "required_task" ADD CONSTRAINT "required_task_milestone" FOREIGN KEY ("outcome_id","milestone_id") REFERENCES "public"."milestone"("outcome_id","id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "scope_decision" ADD CONSTRAINT "scope_decision_required_task_id_required_task_id_fk" FOREIGN KEY ("required_task_id") REFERENCES "public"."required_task"("id") ON DELETE cascade ON UPDATE no action;
DO $$
DECLARE
  prior_timeout text := current_setting('lock_timeout');
BEGIN
  SET LOCAL lock_timeout = '250ms';
  FOR attempt IN 1..6 LOOP
    IF attempt = 6 THEN
      SET LOCAL lock_timeout = '1250ms';
    END IF;
    BEGIN
      LOCK TABLE actor, outcome, task IN SHARE ROW EXCLUSIVE MODE;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 6 THEN RAISE; END IF;
    END;
  END LOOP;
  PERFORM set_config('lock_timeout', prior_timeout, true);
END;
$$;
ALTER TABLE "initiative" ADD CONSTRAINT "initiative_home_outcome_id_outcome_id_fk" FOREIGN KEY ("home_outcome_id") REFERENCES "public"."outcome"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "initiative" ADD CONSTRAINT "initiative_owner" FOREIGN KEY ("owner_id","owner_kind") REFERENCES "public"."actor"("id","kind") ON DELETE no action ON UPDATE no action;
ALTER TABLE "initiative_outcome" ADD CONSTRAINT "initiative_outcome_outcome_id_outcome_id_fk" FOREIGN KEY ("outcome_id") REFERENCES "public"."outcome"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "milestone" ADD CONSTRAINT "milestone_outcome_id_outcome_id_fk" FOREIGN KEY ("outcome_id") REFERENCES "public"."outcome"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "required_task" ADD CONSTRAINT "required_task_task_id_task_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."task"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "scope_decision" ADD CONSTRAINT "scope_decision_actor_id_actor_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."actor"("id") ON DELETE no action ON UPDATE no action;
