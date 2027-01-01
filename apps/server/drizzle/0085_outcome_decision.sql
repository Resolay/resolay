CREATE TABLE "outcome_decision" (
	"outcome_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"predecessor" integer GENERATED ALWAYS AS (nullif(version - 1, 0)) STORED,
	"body" text NOT NULL,
	"actor_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "outcome_decision_outcome_id_item_id_version_pk" PRIMARY KEY("outcome_id","item_id","version"),
	CONSTRAINT "outcome_decision_version" CHECK ("outcome_decision"."version" IN (1, 2)),
	CONSTRAINT "outcome_decision_body" CHECK ("outcome_decision"."body" ~ '[^[:space:]]')
);
ALTER TABLE "outcome_decision" ADD CONSTRAINT "outcome_decision_predecessor" FOREIGN KEY ("outcome_id","item_id","predecessor") REFERENCES "public"."outcome_decision"("outcome_id","item_id","version") ON DELETE no action ON UPDATE no action;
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
      LOCK TABLE actor, outcome IN SHARE ROW EXCLUSIVE MODE;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 6 THEN RAISE; END IF;
    END;
  END LOOP;
  PERFORM set_config('lock_timeout', prior_timeout, true);
END;
$$;
ALTER TABLE "outcome_decision" ADD CONSTRAINT "outcome_decision_outcome_id_outcome_id_fk" FOREIGN KEY ("outcome_id") REFERENCES "public"."outcome"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "outcome_decision" ADD CONSTRAINT "outcome_decision_actor_id_actor_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."actor"("id") ON DELETE no action ON UPDATE no action;
