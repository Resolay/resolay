ALTER TABLE "task" ADD COLUMN "manual_key" numeric(28, 0);--> statement-breakpoint
CREATE UNIQUE INDEX "task_manual_order" ON "task" USING btree ("project_id",(coalesce(manual_key, number::numeric * 1000000000000000000))) INCLUDE ("id");--> statement-breakpoint
CREATE FUNCTION reset_task_manual_key() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.manual_key := NULL;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER task_reset_manual_key BEFORE UPDATE OF project_id ON task
FOR EACH ROW WHEN (OLD.project_id IS DISTINCT FROM NEW.project_id)
EXECUTE FUNCTION reset_task_manual_key();
