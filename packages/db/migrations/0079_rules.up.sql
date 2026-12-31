-- A rule never comes due by the clock: next_run_at stays null. Its spec is all of it, and nothing changes one: a new one takes its place.
ALTER TABLE triggers DROP CONSTRAINT triggers_kind_check, ADD CONSTRAINT triggers_kind_check CHECK (kind IN ('message', 'schedule', 'task', 'watch', 'hook', 'event', 'rule'));
ALTER TABLE runs DROP CONSTRAINT runs_trigger_kind_check, ADD CONSTRAINT runs_trigger_kind_check CHECK (trigger_kind IN ('message', 'schedule', 'task', 'watch', 'hook', 'event', 'rule'));
-- When something last came up for it that its owner wasn't sent.
ALTER TABLE triggers ADD COLUMN missed_at timestamptz;
CREATE INDEX runs_rules_idx ON runs (user_id, created_at) WHERE trigger_kind = 'rule';

-- What somebody wrote is there only until its run is over, as what was found in a tool.
DROP TRIGGER event_news_over ON runs;
CREATE TRIGGER event_news_over BEFORE UPDATE ON runs FOR EACH ROW WHEN (NEW.trigger_kind IN ('event', 'rule') AND NEW.status NOT IN ('queued', 'running')) EXECUTE FUNCTION event_news_over();

-- One that couldn't be sent, however its run ended: the page says when. Whoever ends a run may write to triggers.
CREATE FUNCTION rule_failed() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$
BEGIN
  EXECUTE format('UPDATE %I.triggers SET missed_at = now() WHERE id = $1', TG_TABLE_SCHEMA) USING NEW.trigger_id;
  RETURN NULL;
END
$f$;
REVOKE ALL ON FUNCTION rule_failed() FROM PUBLIC;
CREATE TRIGGER rule_failed AFTER UPDATE ON runs FOR EACH ROW WHEN (NEW.trigger_kind = 'rule' AND NEW.status = 'failed' AND OLD.status <> 'failed' AND NEW.trigger_id IS NOT NULL) EXECUTE FUNCTION rule_failed();

-- A message fits a rule. p_gen: the installation it was heard by, which p_to, where it was written, has to name as well, with the rule's own bot. p_key: which message, the same however often it comes in. 'sent', or why not.
-- The owner's row is locked, so what comes up at the same moment is counted one by one, and then the rule: pausing it takes back what is waiting.
CREATE FUNCTION rule_fire(p_rule uuid, p_surface text, p_gen integer, p_key text, p_to jsonb, p_text text, p_own boolean) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE r record; n integer; d integer;
BEGIN
  PERFORM 1 FROM users u JOIN bots b ON b.user_id = u.id JOIN triggers t ON t.bot_id = b.id WHERE t.id = p_rule FOR NO KEY UPDATE OF u;
  SELECT t.id, t.spec, t.bot_id, b.user_id INTO r FROM triggers t JOIN bots b ON b.id = t.bot_id JOIN users u ON u.id = b.user_id
   WHERE t.id = p_rule AND p_to->>'surface' = p_surface AND p_to->>'botId' = b.id::text AND p_to->>'gen' = p_gen::text AND t.kind = 'rule' AND t.enabled AND b.deleted_at IS NULL AND b.ready_at IS NOT NULL AND b.home_channel IS NOT NULL AND u.deleting_at IS NULL AND u.paused_at IS NULL
     AND (p_surface = 'slack' AND EXISTS (SELECT 1 FROM bot_slack_apps a WHERE a.bot_id = b.id AND a.user_id = u.id AND a.version = p_gen AND a.status = 'ok' AND a.channels)
       OR p_surface = 'discord' AND EXISTS (SELECT 1 FROM bot_discord_apps a WHERE a.bot_id = b.id AND a.user_id = u.id AND a.version = p_gen AND a.status = 'ok'))
   FOR UPDATE OF t;
  IF NOT FOUND THEN RETURN 'off'; END IF;
  INSERT INTO surface_events (dedupe_key, user_id) VALUES ('rule:' || p_rule || ':' || p_key, r.user_id) ON CONFLICT (dedupe_key) DO NOTHING;
  IF NOT FOUND THEN RETURN 'seen'; END IF;
  n := (SELECT count(*) FROM runs WHERE user_id = r.user_id AND trigger_kind = 'rule' AND trigger_id = p_rule AND created_at > now() - interval '1 hour');
  d := (SELECT count(*) FROM runs WHERE user_id = r.user_id AND trigger_kind = 'rule' AND created_at > now() - interval '1 day');
  IF n >= 20 OR d >= 100 THEN
    UPDATE triggers SET missed_at = now() WHERE id = p_rule;
    RETURN 'held';
  END IF;
  INSERT INTO runs (user_id, bot_id, trigger_id, trigger_kind, event) VALUES (r.user_id, r.bot_id, p_rule, 'rule',
    jsonb_build_object('kind', 'rule', 'spec', r.spec, 'last', n + 1 >= 20 OR d + 1 >= 100, 'news', jsonb_build_object('to', p_to, 'text', left(p_text, 2000), 'own', p_own)));
  RETURN 'sent';
END
$f$;

DO $grants$
DECLARE
  s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.rule_fire(uuid, text, integer, text, jsonb, text, boolean) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.rule_fire(uuid, text, integer, text, jsonb, text, boolean) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.rule_fire(uuid, text, integer, text, jsonb, text, boolean) TO %I', s, 'archie_gateway');
END
$grants$;
