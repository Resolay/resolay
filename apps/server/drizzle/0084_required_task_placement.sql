DO $$
DECLARE
  prior_timeout text := current_setting('lock_timeout');
BEGIN
  SET LOCAL lock_timeout = '1250ms';
  ALTER TABLE required_task
    ADD COLUMN last_team_id uuid,
    ADD COLUMN last_outcome_id uuid,
    ADD CONSTRAINT required_task_placement CHECK ((last_team_id IS NULL) = (last_outcome_id IS NULL)) NOT VALID;
  PERFORM set_config('lock_timeout', prior_timeout, true);
END;
$$;
