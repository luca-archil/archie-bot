-- As in 0084: whoever is at it now is done first, and waits for nothing that this holds.
LOCK TABLE users IN EXCLUSIVE MODE;
LOCK TABLE asked_changes, triggers IN ACCESS EXCLUSIVE MODE;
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
