CREATE TABLE "task_relation" (
	"task_a" uuid NOT NULL,
	"task_b" uuid NOT NULL,
	"created_by_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_relation_task_a_task_b_pk" PRIMARY KEY("task_a","task_b"),
	CONSTRAINT "task_relation_ordered" CHECK ("task_relation"."task_a" < "task_relation"."task_b")
);
CREATE INDEX "task_relation_task_b" ON "task_relation" USING btree ("task_b");
DO $$
DECLARE
  prior_timeout text := current_setting('lock_timeout');
BEGIN
  SET LOCAL lock_timeout = '250ms';
  FOR attempt IN 1..10 LOOP
    BEGIN
      LOCK TABLE actor, task IN SHARE ROW EXCLUSIVE MODE;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 10 THEN RAISE; END IF;
    END;
  END LOOP;
  PERFORM set_config('lock_timeout', prior_timeout, true);
END;
$$;
ALTER TABLE "task_relation" ADD CONSTRAINT "task_relation_task_a_task_id_fk" FOREIGN KEY ("task_a") REFERENCES "public"."task"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "task_relation" ADD CONSTRAINT "task_relation_task_b_task_id_fk" FOREIGN KEY ("task_b") REFERENCES "public"."task"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "task_relation" ADD CONSTRAINT "task_relation_created_by_id_actor_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."actor"("id") ON DELETE no action ON UPDATE no action;
