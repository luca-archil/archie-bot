-- What was passed on is gone from its run as well once that is over.
DROP TRIGGER event_news_over ON runs;
CREATE TRIGGER event_news_over BEFORE UPDATE ON runs FOR EACH ROW WHEN (NEW.trigger_kind IN ('event', 'rule', 'hook') AND NEW.status NOT IN ('queued', 'running')) EXECUTE FUNCTION event_news_over();

-- The run p_run of a rule that passes on, which its worker has as p_claim, sets off one of the bot that rule names. p_text: what archie tells that bot; the
-- message itself, and where it is, come out of the run. 'done': and the run is over. 'stop': its owner asked for that. 'paused': their bots are. 'off': this bot may not
-- hand work to others. 'gone': no such bot of theirs, or this one itself. 'home': it has no direct messages to answer in. 'full': enough for today, or too many wait.
-- 'over': the run isn't this worker's any more. Only with 'done' is anything changed. Locked in the order of bot_hand_off (0064).
CREATE FUNCTION rule_pass(p_run uuid, p_claim uuid, p_text text) RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE person record; r record; other record; today date;
BEGIN
  SELECT u.id, u.time_zone, u.paused_at, u.deleting_at INTO person FROM users u WHERE u.id = (SELECT x.user_id FROM runs x WHERE x.id = p_run) FOR NO KEY UPDATE;
  SELECT x.id, x.bot_id, x.stop_asked_at, x.lease_until, x.event->'spec'->'bot'->>'id' AS target, x.event->'news' AS news INTO r FROM runs x
    WHERE x.id = p_run AND x.claim_id = p_claim AND x.status = 'running' AND x.lease_until > clock_timestamp() AND x.trigger_kind = 'rule'
      AND x.trigger_id IS NOT NULL AND x.event->'spec'->>'do' = 'pass' AND x.event->'news' ? 'to' FOR UPDATE;
  IF NOT FOUND THEN RETURN 'over'; END IF;
  IF r.stop_asked_at IS NOT NULL THEN RETURN 'stop'; END IF;
  IF person.paused_at IS NOT NULL OR person.deleting_at IS NOT NULL THEN RETURN 'paused'; END IF;
  PERFORM 1 FROM bots b WHERE b.id = r.bot_id AND b.hands_off AND b.deleted_at IS NULL FOR SHARE;
  IF NOT FOUND THEN RETURN 'off'; END IF;
  SELECT b.id, b.home_channel INTO other FROM bots b WHERE b.id::text = r.target AND b.id <> r.bot_id AND b.user_id = person.id AND b.deleted_at IS NULL AND b.ready_at IS NOT NULL FOR SHARE;
  IF NOT FOUND THEN RETURN 'gone'; END IF;
  IF other.home_channel->>'externalUserId' IS NULL OR other.home_channel->>'channelId' IS NOT NULL THEN RETURN 'home'; END IF;
  IF (SELECT count(*) FROM runs x WHERE x.bot_id = other.id AND x.trigger_kind = 'hook' AND x.status IN ('queued', 'running')) >= 5 THEN RETURN 'full'; END IF;
  today := timezone(coalesce(person.time_zone, 'UTC'), now())::date;
  INSERT INTO background_run_days AS d (bot_id, day, enqueued, hooks) VALUES (other.id, today, 1, 1)
    ON CONFLICT (bot_id, day) DO UPDATE SET enqueued = d.enqueued + 1, hooks = d.hooks + 1 WHERE d.enqueued < 20 AND d.started < 20 AND d.hooks < 10;
  IF NOT FOUND THEN RETURN 'full'; END IF;
  INSERT INTO runs (user_id, bot_id, trigger_kind, event, handed_from, handed_root, handed_path)
    VALUES (person.id, other.id, 'hook', jsonb_build_object('kind', 'watch', 'text', left(p_text, 2000), 'passed', true, 'news', r.news), r.id, r.id, ARRAY[r.bot_id]);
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
  EXECUTE format('ALTER FUNCTION %I.rule_pass(uuid, uuid, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.rule_pass(uuid, uuid, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.rule_pass(uuid, uuid, text) TO %I', s, 'archie_worker');
END
$grants$;
