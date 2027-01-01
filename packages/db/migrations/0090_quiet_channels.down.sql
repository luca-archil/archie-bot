-- The bots are heard again in those channels: whoever goes back to the version before gets what it did.
-- All the locks or none, as in 0089.
DO $l$
DECLARE was text := current_setting('lock_timeout');
BEGIN
  FOR i IN 1..200 LOOP
    BEGIN
      PERFORM set_config('lock_timeout', '250ms', true);
      LOCK TABLE bots, runs, guest_messages, join_looks IN ACCESS EXCLUSIVE MODE;
      PERFORM set_config('lock_timeout', was, true);
      RETURN;
    EXCEPTION WHEN lock_not_available OR deadlock_detected THEN PERFORM pg_sleep(0.05);
    END;
  END LOOP;
  RAISE EXCEPTION 'too busy to change these tables now: try again' USING ERRCODE = 'lock_not_available';
END
$l$;
DROP TRIGGER quiet_forget ON bots;
DROP TRIGGER quiet_run ON runs;
DROP TRIGGER quiet_message ON guest_messages;
DROP TRIGGER quiet_message ON join_looks;
DROP FUNCTION quiet_forget();
DROP FUNCTION quiet_run();
DROP FUNCTION quiet_message();
DROP FUNCTION quiet_there(jsonb);
DROP TABLE quiet_channels;
