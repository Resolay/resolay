DO $$
DECLARE
  prior_timeout text := current_setting('lock_timeout');
BEGIN
  SET LOCAL lock_timeout = '1250ms';
  ALTER TABLE "workspace" ADD COLUMN "restore_generation" uuid DEFAULT gen_random_uuid() NOT NULL;
  PERFORM set_config('lock_timeout', prior_timeout, true);
END;
$$;
