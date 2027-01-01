-- The version before would ask Claude about these, which their owner was told doesn't see them. So they end here, with what waits to be allowed. As in 0086:
-- whoever is at it now is done first, and waits for nothing that this holds.
DO $l$
DECLARE was text := current_setting('lock_timeout');
BEGIN
  FOR i IN 1..200 LOOP
    BEGIN
      PERFORM set_config('lock_timeout', '250ms', true);
      LOCK TABLE users IN EXCLUSIVE MODE;
      LOCK TABLE asked_changes, triggers, runs IN ACCESS EXCLUSIVE MODE;
      PERFORM set_config('lock_timeout', was, true);
      RETURN;
    EXCEPTION WHEN lock_not_available OR deadlock_detected THEN PERFORM pg_sleep(0.05);
    END;
  END LOOP;
  RAISE EXCEPTION 'too busy to change these tables now: try again' USING ERRCODE = 'lock_not_available';
END
$l$;
UPDATE asked_changes SET status = 'expired' WHERE status = 'pending' AND jsonb_path_exists(changes, '$.add[*] ? (@.kind == "watch" || @.kind == "event").spec ? (@.do == "message")');
UPDATE runs SET status = 'cancelled', finished_at = now(), claim_id = NULL, lease_until = NULL WHERE status IN ('queued', 'running') AND trigger_kind IN ('watch', 'event') AND event ? 'plain';
DELETE FROM triggers WHERE kind IN ('watch', 'event') AND spec->>'do' = 'message';
DROP TRIGGER event_news_over ON runs;
CREATE TRIGGER event_news_over BEFORE UPDATE ON runs FOR EACH ROW WHEN (NEW.trigger_kind IN ('event', 'rule', 'hook') AND NEW.status NOT IN ('queued', 'running')) EXECUTE FUNCTION event_news_over();
DROP TRIGGER plain_news_claim ON triggers;
DROP FUNCTION plain_news_claim();
