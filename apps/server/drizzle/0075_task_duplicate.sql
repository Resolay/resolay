CREATE TABLE "task_duplicate" (
	"source_id" uuid PRIMARY KEY NOT NULL,
	"target_id" uuid NOT NULL,
	"previous_status_id" uuid,
	CONSTRAINT "task_duplicate_distinct" CHECK ("task_duplicate"."source_id" <> "task_duplicate"."target_id")
);
CREATE INDEX "task_duplicate_target" ON "task_duplicate" USING btree ("target_id");

CREATE FUNCTION clear_task_duplicate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM task_duplicate WHERE source_id = NEW.id;
  RETURN NULL;
END;
$$;
DO $$
DECLARE
  prior_timeout text := current_setting('lock_timeout');
BEGIN
  SET LOCAL lock_timeout = '250ms';
  FOR attempt IN 1..10 LOOP
    BEGIN
      LOCK TABLE task IN SHARE ROW EXCLUSIVE MODE;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 10 THEN RAISE; END IF;
    END;
  END LOOP;
  PERFORM set_config('lock_timeout', prior_timeout, true);
END;
$$;
ALTER TABLE "task_duplicate" ADD CONSTRAINT "task_duplicate_source_id_task_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."task"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "task_duplicate" ADD CONSTRAINT "task_duplicate_target_id_task_id_fk" FOREIGN KEY ("target_id") REFERENCES "public"."task"("id") ON DELETE cascade ON UPDATE no action;
CREATE TRIGGER task_clear_duplicate AFTER UPDATE OF canceled_at ON task
FOR EACH ROW WHEN (OLD.canceled_at IS NOT NULL AND NEW.canceled_at IS NULL)
EXECUTE FUNCTION clear_task_duplicate();
