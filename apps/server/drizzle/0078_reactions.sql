CREATE TABLE "reaction" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"comment_id" uuid,
	"outcome_update_id" uuid,
	"actor_id" uuid NOT NULL,
	"emoji" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reaction_emoji" CHECK ("reaction"."emoji" IN ('👍', '👀', '✅', '❤️', '🎉', '🚀')),
	CONSTRAINT "reaction_target" CHECK (("reaction"."comment_id" IS NOT NULL) <> ("reaction"."outcome_update_id" IS NOT NULL))
);
CREATE UNIQUE INDEX "reaction_comment_actor_emoji" ON "reaction" USING btree ("comment_id","actor_id","emoji") WHERE "reaction"."comment_id" IS NOT NULL;
CREATE UNIQUE INDEX "reaction_outcome_update_actor_emoji" ON "reaction" USING btree ("outcome_update_id","actor_id","emoji") WHERE "reaction"."outcome_update_id" IS NOT NULL;
DO $$
DECLARE
  prior_timeout text := current_setting('lock_timeout');
BEGIN
  SET LOCAL lock_timeout = '250ms';
  FOR attempt IN 1..10 LOOP
    BEGIN
      LOCK TABLE actor, comment, outcome_update IN SHARE ROW EXCLUSIVE MODE;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 10 THEN RAISE; END IF;
    END;
  END LOOP;
  PERFORM set_config('lock_timeout', prior_timeout, true);
END;
$$;
ALTER TABLE "reaction" ADD CONSTRAINT "reaction_comment_id_comment_id_fk" FOREIGN KEY ("comment_id") REFERENCES "public"."comment"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "reaction" ADD CONSTRAINT "reaction_outcome_update_id_outcome_update_id_fk" FOREIGN KEY ("outcome_update_id") REFERENCES "public"."outcome_update"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "reaction" ADD CONSTRAINT "reaction_actor_id_actor_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."actor"("id") ON DELETE no action ON UPDATE no action;
