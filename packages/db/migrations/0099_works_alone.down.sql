DO $l$
DECLARE was text := current_setting('lock_timeout');
BEGIN
  FOR i IN 1..200 LOOP
    BEGIN
      PERFORM set_config('lock_timeout', '250ms', true);
      LOCK TABLE bots, tool_approvals, bot_alone IN ACCESS EXCLUSIVE MODE;
      PERFORM set_config('lock_timeout', was, true);
      RETURN;
    EXCEPTION WHEN lock_not_available OR deadlock_detected THEN PERFORM pg_sleep(0.05);
    END;
  END LOOP;
  RAISE EXCEPTION 'too busy to change these tables now: try again' USING ERRCODE = 'lock_not_available';
END
$l$;
UPDATE tool_approvals SET status = 'cancelled' WHERE alone_id IS NOT NULL AND status IN ('pending', 'approved');
ALTER TABLE tool_approvals DROP CONSTRAINT tool_approvals_unasked_check, DROP COLUMN alone_id, DROP COLUMN unasked;
DROP FUNCTION bot_alone_set(uuid, uuid, boolean);
DROP FUNCTION use_alone(uuid, uuid, uuid, uuid, uuid, text, text, text, text, boolean, integer, integer, integer);
DROP FUNCTION alone_goes(uuid, uuid, uuid, uuid, uuid, uuid, timestamptz);
DROP TABLE bot_alone;
