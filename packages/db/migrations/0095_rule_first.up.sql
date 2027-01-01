DO $l$
DECLARE was text := current_setting('lock_timeout');
BEGIN
  FOR i IN 1..200 LOOP
    BEGIN
      PERFORM set_config('lock_timeout', '250ms', true);
      LOCK TABLE triggers IN ACCESS EXCLUSIVE MODE;
      PERFORM set_config('lock_timeout', was, true);
      RETURN;
    EXCEPTION WHEN lock_not_available OR deadlock_detected THEN PERFORM pg_sleep(0.05);
    END;
  END LOOP;
  RAISE EXCEPTION 'too busy to change these tables now: try again' USING ERRCODE = 'lock_not_available';
END
$l$;

-- The first of the rules that took each other's place. Null: it is that one. No reference, as the first one is gone.
ALTER TABLE triggers ADD COLUMN first_id uuid, ADD CONSTRAINT triggers_first_check CHECK (first_id IS NULL OR kind = 'rule');

-- As before, but each message once for all of them, and they share the limit for an hour (packages/db/src/rules.js).
CREATE OR REPLACE FUNCTION rule_fire(p_rule uuid, p_surface text, p_gen integer, p_key text, p_to jsonb, p_text text, p_own boolean) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE r record; n integer; d integer;
BEGIN
  PERFORM 1 FROM users u JOIN bots b ON b.user_id = u.id JOIN triggers t ON t.bot_id = b.id WHERE t.id = p_rule FOR NO KEY UPDATE OF u;
  SELECT t.id, t.spec, t.bot_id, b.user_id, coalesce(t.first_id, t.id) AS first INTO r FROM triggers t JOIN bots b ON b.id = t.bot_id JOIN users u ON u.id = b.user_id
   WHERE t.id = p_rule AND p_to->>'surface' = p_surface AND p_to->>'botId' = b.id::text AND p_to->>'gen' = p_gen::text AND t.kind = 'rule' AND t.enabled AND b.deleted_at IS NULL AND b.ready_at IS NOT NULL AND b.home_channel IS NOT NULL AND u.deleting_at IS NULL AND u.paused_at IS NULL
     AND (p_surface = 'slack' AND EXISTS (SELECT 1 FROM bot_slack_apps a WHERE a.bot_id = b.id AND a.user_id = u.id AND a.version = p_gen AND a.status = 'ok' AND a.channels)
       OR p_surface = 'discord' AND EXISTS (SELECT 1 FROM bot_discord_apps a WHERE a.bot_id = b.id AND a.user_id = u.id AND a.version = p_gen AND a.status = 'ok'))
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
END
$grants$;
