DO $l$
DECLARE was text := current_setting('lock_timeout');
BEGIN
  FOR i IN 1..200 LOOP
    BEGIN
      PERFORM set_config('lock_timeout', '250ms', true);
      LOCK TABLE bots, triggers IN SHARE ROW EXCLUSIVE MODE;
      PERFORM set_config('lock_timeout', was, true);
      RETURN;
    EXCEPTION WHEN lock_not_available OR deadlock_detected THEN PERFORM pg_sleep(0.05);
    END;
  END LOOP;
  RAISE EXCEPTION 'too busy to change these tables now: try again' USING ERRCODE = 'lock_not_available';
END
$l$;

-- rule_id: the first of the rules that took each other's place (coalesce(first_id, id) in triggers), so that a changed rule stays off where it was. No reference, as the first one is gone.
-- channel_id: of a thread, the channel it is in. name: as the owner saw it, for the page. Without rows nothing changes.
CREATE TABLE rule_skips (
  rule_id    uuid NOT NULL,
  channel_id text NOT NULL CHECK (length(channel_id) BETWEEN 1 AND 40),
  surface    text NOT NULL CHECK (surface IN ('slack', 'discord')),
  bot_id     uuid NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  name       text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (rule_id, surface, channel_id)
);
CREATE INDEX rule_skips_bot_idx ON rule_skips (bot_id);

-- The bot is held too, so that it isn't deleted before this is saved: what goes with it would miss this row. The owner's row comes first and the rule last, as in rule_fire: a message is either taken before this, and then ended here as pausing the rule would, or it finds the row. One that is already being sent goes out.
CREATE FUNCTION rule_skip_add() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE rule uuid;
BEGIN
  PERFORM 1 FROM users u JOIN bots b ON b.user_id = u.id WHERE b.id = NEW.bot_id FOR NO KEY UPDATE OF u;
  PERFORM 1 FROM bots b WHERE b.id = NEW.bot_id AND b.deleted_at IS NULL FOR SHARE;
  IF FOUND THEN SELECT t.id INTO rule FROM triggers t WHERE t.bot_id = NEW.bot_id AND t.kind = 'rule' AND coalesce(t.first_id, t.id) = NEW.rule_id FOR UPDATE; END IF;
  IF rule IS NULL THEN RAISE EXCEPTION 'this bot has no such rule' USING ERRCODE = 'foreign_key_violation'; END IF;
  UPDATE runs SET wake_state = 'cancelled',
      status = CASE WHEN wake_state = 'dispatched' THEN status ELSE 'cancelled' END,
      finished_at = CASE WHEN wake_state = 'dispatched' THEN finished_at ELSE now() END,
      claim_id = CASE WHEN wake_state = 'dispatched' THEN claim_id END,
      lease_until = CASE WHEN wake_state = 'dispatched' THEN lease_until END
    WHERE trigger_id = rule AND status IN ('queued', 'running') AND wake_state IS DISTINCT FROM 'cancelled'
      AND coalesce(event->'news'->'to', event->'news'->'passing'->'to', event->'news'->'unjudged'->'to') @> jsonb_build_object('surface', NEW.surface, 'channelId', NEW.channel_id);
  RETURN NEW;
END
$f$;
CREATE TRIGGER rule_skip_add BEFORE INSERT ON rule_skips FOR EACH ROW EXECUTE FUNCTION rule_skip_add();

-- They go with the rule, but not when another takes its place: known only as the change is saved. And with the bot, whose row stays when it is deleted.
CREATE FUNCTION rule_skips_over() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  IF TG_TABLE_NAME = 'bots' THEN
    DELETE FROM rule_skips WHERE bot_id = OLD.id;
  ELSE
    DELETE FROM rule_skips s WHERE s.rule_id = coalesce(OLD.first_id, OLD.id) AND NOT EXISTS (SELECT 1 FROM triggers t WHERE t.bot_id = s.bot_id AND t.kind = 'rule' AND coalesce(t.first_id, t.id) = s.rule_id);
  END IF;
  RETURN NULL;
END
$f$;
CREATE TRIGGER rule_skips_over AFTER UPDATE OF deleted_at ON bots FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL) EXECUTE FUNCTION rule_skips_over();
CREATE CONSTRAINT TRIGGER rule_skips_over AFTER DELETE ON triggers DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.kind = 'rule') EXECUTE FUNCTION rule_skips_over();

-- As before, but not for a message from such a channel (packages/db/src/rules.js).
CREATE OR REPLACE FUNCTION rule_fire(p_rule uuid, p_surface text, p_gen integer, p_key text, p_to jsonb, p_text text, p_own boolean) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE r record; n integer; d integer;
BEGIN
  PERFORM 1 FROM users u JOIN bots b ON b.user_id = u.id JOIN triggers t ON t.bot_id = b.id WHERE t.id = p_rule FOR NO KEY UPDATE OF u;
  SELECT t.id, t.spec, t.bot_id, b.user_id, coalesce(t.first_id, t.id) AS first INTO r FROM triggers t JOIN bots b ON b.id = t.bot_id JOIN users u ON u.id = b.user_id
   WHERE t.id = p_rule AND p_to->>'surface' = p_surface AND p_to->>'botId' = b.id::text AND p_to->>'gen' = p_gen::text AND t.kind = 'rule' AND t.enabled AND b.deleted_at IS NULL AND b.ready_at IS NOT NULL AND b.home_channel IS NOT NULL AND u.deleting_at IS NULL AND u.paused_at IS NULL
     AND (p_surface = 'slack' AND EXISTS (SELECT 1 FROM bot_slack_apps a WHERE a.bot_id = b.id AND a.user_id = u.id AND a.version = p_gen AND a.status = 'ok' AND a.channels)
       OR p_surface = 'discord' AND EXISTS (SELECT 1 FROM bot_discord_apps a WHERE a.bot_id = b.id AND a.user_id = u.id AND a.version = p_gen AND a.status = 'ok'))
     AND NOT EXISTS (SELECT 1 FROM rule_skips s WHERE s.rule_id = coalesce(t.first_id, t.id) AND s.surface = p_surface AND s.channel_id = p_to->>'channelId')
   FOR UPDATE OF t;
  IF NOT FOUND THEN RETURN 'off'; END IF;
  INSERT INTO surface_events (dedupe_key, user_id) VALUES ('rule:' || r.first || ':' || p_key, r.user_id) ON CONFLICT (dedupe_key) DO NOTHING;
  IF NOT FOUND THEN RETURN 'seen'; END IF;
  n := (SELECT count(*) FROM runs WHERE user_id = r.user_id AND trigger_kind = 'rule' AND (trigger_id = p_rule OR event->>'first' = r.first::text) AND created_at > now() - interval '1 hour');
  d := (SELECT count(*) FROM runs WHERE user_id = r.user_id AND trigger_kind = 'rule' AND created_at > now() - interval '1 day');
  IF n >= 20 OR d >= 100 THEN
    UPDATE triggers SET missed_at = now() WHERE id = p_rule;
    RETURN 'held';
  END IF;
  INSERT INTO runs (user_id, bot_id, trigger_id, trigger_kind, event) VALUES (r.user_id, r.bot_id, p_rule, 'rule',
    jsonb_build_object('kind', 'rule', 'first', r.first, 'spec', r.spec, 'last', n + 1 >= 20 OR d + 1 >= 100, 'news', CASE WHEN r.spec->>'do' = 'pass' THEN jsonb_build_object('passing', jsonb_build_object('to', p_to, 'text', left(p_text, 2000), 'own', p_own)) WHEN r.spec ? 'about' THEN jsonb_build_object('unjudged', jsonb_build_object('to', p_to, 'text', left(p_text, 2000), 'own', p_own)) ELSE jsonb_build_object('to', p_to, 'text', left(p_text, 2000), 'own', p_own) END));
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
  EXECUTE format('ALTER FUNCTION %I.rule_skip_add() SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.rule_skip_add() FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.rule_skips_over() SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.rule_skips_over() FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
END
$grants$;

DO $grants$
BEGIN
  EXECUTE format('GRANT SELECT, INSERT, DELETE ON %I.rule_skips TO archie_web', current_schema());
END
$grants$;
