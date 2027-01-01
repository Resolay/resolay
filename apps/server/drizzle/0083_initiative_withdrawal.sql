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
      LOCK TABLE initiative IN ACCESS EXCLUSIVE MODE;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 6 THEN RAISE; END IF;
    END;
  END LOOP;
  PERFORM set_config('lock_timeout', prior_timeout, true);
END;
$$;
ALTER TABLE "initiative" ADD COLUMN "withdrawn" boolean DEFAULT false NOT NULL;
