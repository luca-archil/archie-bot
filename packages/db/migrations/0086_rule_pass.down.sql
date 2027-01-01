-- As in 0084: whoever is at it now is done first, and waits for nothing that this holds.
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
UPDATE asked_changes SET status = 'expired' WHERE status = 'pending' AND jsonb_path_exists(changes, '$.add[*].spec ? (@.do == "pass")');
UPDATE runs SET status = 'cancelled', finished_at = now(), claim_id = NULL, lease_until = NULL
  WHERE status IN ('queued', 'running') AND (trigger_kind = 'rule' AND event->'spec'->>'do' = 'pass' OR trigger_kind = 'hook' AND event ? 'passed');
DELETE FROM triggers WHERE kind = 'rule' AND spec->>'do' = 'pass';
ALTER TABLE triggers DROP CONSTRAINT triggers_about_check, ADD CONSTRAINT triggers_about_check CHECK (kind <> 'rule' OR
  CASE WHEN spec ? 'about' THEN jsonb_typeof(spec->'about') = 'string' AND length(spec->>'about') BETWEEN 1 AND 200 ELSE true END
  AND ((spec ? 'about') = (coalesce(spec->>'on', '') IN ('mention-about', 'channel-about'))));
DROP FUNCTION rule_pass(uuid, uuid, text, text);
-- rule_fire stays as it is: it does the same for every other rule.
DROP TRIGGER event_news_over ON runs;
CREATE TRIGGER event_news_over BEFORE UPDATE ON runs FOR EACH ROW WHEN (NEW.trigger_kind IN ('event', 'rule') AND NEW.status NOT IN ('queued', 'running')) EXECUTE FUNCTION event_news_over();
ALTER TABLE runs DROP COLUMN handed_revoked;
