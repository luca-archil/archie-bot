DO $l$
DECLARE was text := current_setting('lock_timeout');
BEGIN
  FOR i IN 1..200 LOOP
    BEGIN
      PERFORM set_config('lock_timeout', '250ms', true);
      LOCK TABLE triggers, runs IN ACCESS EXCLUSIVE MODE;
      PERFORM set_config('lock_timeout', was, true);
      RETURN;
    EXCEPTION WHEN lock_not_available OR deadlock_detected THEN PERFORM pg_sleep(0.05);
    END;
  END LOOP;
  RAISE EXCEPTION 'too busy to change these tables now: try again' USING ERRCODE = 'lock_not_available';
END
$l$;

-- Hand-offs were switched off while this one was there: it isn't started any more, also if they are on again.
ALTER TABLE runs ADD COLUMN handed_revoked boolean NOT NULL DEFAULT false;

-- What was passed on is gone from its run as well once that is over.
DROP TRIGGER event_news_over ON runs;
CREATE TRIGGER event_news_over BEFORE UPDATE ON runs FOR EACH ROW WHEN (NEW.trigger_kind IN ('event', 'rule', 'hook') AND NEW.status NOT IN ('queued', 'running')) EXECUTE FUNCTION event_news_over();

ALTER TABLE triggers DROP CONSTRAINT triggers_about_check, ADD CONSTRAINT triggers_about_check CHECK (kind <> 'rule' OR
  CASE WHEN spec ? 'about' THEN jsonb_typeof(spec->'about') = 'string' AND length(spec->>'about') BETWEEN 1 AND 200 ELSE true END
  AND CASE WHEN coalesce(spec->>'do', '') = 'pass' THEN coalesce(spec->>'on', '') IN ('mention-pass', 'channel-pass')
    ELSE coalesce(spec->>'on', '') NOT IN ('mention-pass', 'channel-pass') AND (spec ? 'about') = (coalesce(spec->>'on', '') IN ('mention-about', 'channel-about')) END);

-- As before, but what is to be passed on is in a place of its own (packages/db/src/rules.js).
CREATE OR REPLACE FUNCTION rule_fire(p_rule uuid, p_surface text, p_gen integer, p_key text, p_to jsonb, p_text text, p_own boolean) RETURNS text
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
    jsonb_build_object('kind', 'rule', 'spec', r.spec, 'last', n + 1 >= 20 OR d + 1 >= 100, 'news', CASE WHEN r.spec->>'do' = 'pass' THEN jsonb_build_object('passing', jsonb_build_object('to', p_to, 'text', left(p_text, 2000), 'own', p_own)) WHEN r.spec ? 'about' THEN jsonb_build_object('unjudged', jsonb_build_object('to', p_to, 'text', left(p_text, 2000), 'own', p_own)) ELSE jsonb_build_object('to', p_to, 'text', left(p_text, 2000), 'own', p_own) END));
  RETURN 'sent';
END
$f$;

-- The run p_run of a rule that passes on, which its worker has as p_claim, sets off one of the bot that rule names. p_text: what archie tells that bot; the
-- message itself, and where it is, come out of the run. p_reader: the owner's account there that can read it, as the chat app just said. 'done': and the run is over. 'stop': its owner asked for that. 'paused': their bots are. 'off': this bot may not
-- hand work to others. 'gone': no such bot of theirs, or this one itself. 'home': it has no direct messages to answer in. 'full': enough for today, or too many wait.
-- 'deaf': the app it was heard by is another one, or channels are off. 'left': that account isn't theirs any more.
-- 'over': the run isn't this worker's any more. Only with 'done' is anything changed. Locked in the order of bot_hand_off (0064).
CREATE FUNCTION rule_pass(p_run uuid, p_claim uuid, p_text text, p_reader text) RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE person record; r record; other record; today date;
BEGIN
  SELECT u.id, u.time_zone, u.paused_at, u.deleting_at INTO person FROM users u WHERE u.id = (SELECT x.user_id FROM runs x WHERE x.id = p_run) FOR NO KEY UPDATE;
  SELECT x.id, x.bot_id, x.stop_asked_at, x.lease_until, x.event->'spec'->'bot'->>'id' AS target, x.event->'news'->'passing' AS news INTO r FROM runs x
    WHERE x.id = p_run AND x.claim_id = p_claim AND x.status = 'running' AND x.lease_until > clock_timestamp() AND x.trigger_kind = 'rule'
      AND x.trigger_id IS NOT NULL AND x.event->'spec'->>'do' = 'pass' AND x.event->'news'->'passing' ? 'to'
      AND (NOT x.event->'spec' ? 'about' OR x.event->'news'->'fits' = 'true') FOR UPDATE;
  IF NOT FOUND THEN RETURN 'over'; END IF;
  IF r.stop_asked_at IS NOT NULL THEN RETURN 'stop'; END IF;
  IF person.paused_at IS NOT NULL OR person.deleting_at IS NOT NULL THEN RETURN 'paused'; END IF;
  PERFORM 1 FROM bots b WHERE b.id = r.bot_id AND b.hands_off AND b.deleted_at IS NULL FOR SHARE;
  IF NOT FOUND THEN RETURN 'off'; END IF;
  IF NOT ((r.news->'to')->>'surface' = 'slack' AND EXISTS (SELECT 1 FROM bot_slack_apps a WHERE a.bot_id = r.bot_id AND a.user_id = person.id AND a.version::text = (r.news->'to')->>'gen' AND a.status = 'ok' AND a.channels)
    OR (r.news->'to')->>'surface' = 'discord' AND EXISTS (SELECT 1 FROM bot_discord_apps a WHERE a.bot_id = r.bot_id AND a.user_id = person.id AND a.version::text = (r.news->'to')->>'gen' AND a.status = 'ok')) IS TRUE THEN RETURN 'deaf'; END IF;
  IF NOT EXISTS (SELECT 1 FROM identities i WHERE i.user_id = person.id AND i.surface = (r.news->'to')->>'surface' AND i.external_user_id = p_reader
    AND i.workspace_id = CASE (r.news->'to')->>'surface' WHEN 'discord' THEN '' ELSE (r.news->'to')->>'workspaceId' END) THEN RETURN 'left'; END IF;
  SELECT b.id, b.home_channel INTO other FROM bots b WHERE b.id::text = r.target AND b.id <> r.bot_id AND b.user_id = person.id AND b.deleted_at IS NULL AND b.ready_at IS NOT NULL FOR SHARE;
  IF NOT FOUND THEN RETURN 'gone'; END IF;
  IF other.home_channel->>'externalUserId' IS NULL OR other.home_channel->>'channelId' IS NOT NULL THEN RETURN 'home'; END IF;
  IF (SELECT count(*) FROM runs x WHERE x.bot_id = other.id AND x.trigger_kind = 'hook' AND x.status IN ('queued', 'running')) >= 5 THEN RETURN 'full'; END IF;
  today := timezone(coalesce(person.time_zone, 'UTC'), now())::date;
  INSERT INTO background_run_days AS d (bot_id, day, enqueued, hooks) VALUES (other.id, today, 1, 1)
    ON CONFLICT (bot_id, day) DO UPDATE SET enqueued = d.enqueued + 1, hooks = d.hooks + 1 WHERE d.enqueued < 20 AND d.started < 20 AND d.hooks < 10;
  IF NOT FOUND THEN RETURN 'full'; END IF;
  INSERT INTO runs (user_id, bot_id, trigger_kind, event, handed_from, handed_root, handed_path, handed_stopped)
    VALUES (person.id, other.id, 'hook', jsonb_build_object('kind', 'watch', 'text', left(p_text, 2000), 'passed', true, 'news', r.news), r.id, r.id, ARRAY[r.bot_id], true); -- marked: see the top of packages/db/src/rule-pass.js
  UPDATE runs x SET status = 'succeeded', error = NULL, finished_at = clock_timestamp(), lease_until = NULL WHERE x.id = p_run;
  -- Any of the above can have waited for somebody else. If the claim ran out meanwhile, none of it happened.
  IF r.lease_until <= clock_timestamp() THEN RAISE EXCEPTION 'the claim ran out' USING ERRCODE = 'AR063'; END IF;
  RETURN 'done';
EXCEPTION WHEN SQLSTATE 'AR063' THEN RETURN 'over';
END
$f$;

DO $grants$
DECLARE
  s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.rule_fire(uuid, text, integer, text, jsonb, text, boolean) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.rule_fire(uuid, text, integer, text, jsonb, text, boolean) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.rule_fire(uuid, text, integer, text, jsonb, text, boolean) TO %I', s, 'archie_gateway');
  EXECUTE format('ALTER FUNCTION %I.rule_pass(uuid, uuid, text, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.rule_pass(uuid, uuid, text, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.rule_pass(uuid, uuid, text, text) TO %I', s, 'archie_worker');
END
$grants$;
