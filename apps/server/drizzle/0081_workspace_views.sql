DO $$
DECLARE
  prior_timeout text := current_setting('lock_timeout');
BEGIN
  SET LOCAL lock_timeout = '250ms';
  FOR attempt IN 1..10 LOOP
    BEGIN
      LOCK TABLE saved_view IN ACCESS EXCLUSIVE MODE;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 10 THEN RAISE; END IF;
      PERFORM pg_sleep(0.5);
    END;
  END LOOP;
  PERFORM set_config('lock_timeout', prior_timeout, true);
END;
$$;
ALTER TABLE saved_view
  ALTER COLUMN project_id DROP NOT NULL,
  ADD CONSTRAINT saved_view_workspace_type CHECK (project_id IS NOT NULL OR view_type = 'allTasks') NOT VALID;
