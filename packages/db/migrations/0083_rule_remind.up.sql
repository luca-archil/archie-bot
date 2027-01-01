-- Of what a bot starts by itself in a day, what its owner's rules set: they get only a part of it, as hooks do (0072).
ALTER TABLE background_run_days ADD COLUMN rules integer NOT NULL DEFAULT 0 CHECK (rules >= 0),
  ADD COLUMN rules_started integer NOT NULL DEFAULT 0 CHECK (rules_started >= 0);

-- The run p_run of a rule that reminds, which its worker has as p_claim, becomes a task like one its owner set: p_words, said as they are, when the rule says. That
-- is counted from when archie got the message. 'set': and the run is over. 'stop': its owner asked for that. 'full': enough for now. 'off': their bots are
-- paused, the bot is gone, or it doesn't hear that channel any more: its app is another one, or channels are off (as rule_fire asks).
-- 'over': the run isn't this worker's any more, as after pausing the rule. Only with 'set' is anything changed.
-- The task has where the message is ('from', out of the run itself), so that whether its owner can read it there is asked when the reminder goes out.
-- The owner's row is locked first, as in rule_fire, so that what is set at the same moment is counted one by one. That can take a while, so the time is the clock's, not the transaction's.
CREATE FUNCTION rule_remind(p_run uuid, p_claim uuid, p_words text) RETURNS TABLE (status text, due timestamptz) LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE r record; person record; tz text; here timestamp; at timestamptz;
BEGIN
  SELECT u.id, u.time_zone, u.paused_at, u.deleting_at INTO person FROM users u WHERE u.id = (SELECT x.user_id FROM runs x WHERE x.id = p_run) FOR NO KEY UPDATE;
  SELECT x.bot_id, x.trigger_id, x.created_at, x.stop_asked_at, x.event->'spec'->>'later' AS later, x.event->'news'->'to' AS at_place INTO r FROM runs x
    WHERE x.id = p_run AND x.claim_id = p_claim AND x.status = 'running' AND x.lease_until > clock_timestamp() AND x.trigger_kind = 'rule'
      AND x.trigger_id IS NOT NULL AND x.event->'spec'->>'do' = 'remind' FOR UPDATE;
  IF NOT FOUND THEN RETURN QUERY SELECT 'over', NULL::timestamptz; RETURN; END IF;
  IF r.stop_asked_at IS NOT NULL THEN RETURN QUERY SELECT 'stop', NULL::timestamptz; RETURN; END IF;
  IF person.paused_at IS NOT NULL OR person.deleting_at IS NOT NULL
    OR (r.at_place->>'surface' = 'slack' AND EXISTS (SELECT 1 FROM bot_slack_apps a WHERE a.bot_id = r.bot_id AND a.user_id = person.id AND a.version::text = r.at_place->>'gen' AND a.status = 'ok' AND a.channels)
      OR r.at_place->>'surface' = 'discord' AND EXISTS (SELECT 1 FROM bot_discord_apps a WHERE a.bot_id = r.bot_id AND a.user_id = person.id AND a.version::text = r.at_place->>'gen' AND a.status = 'ok')) IS NOT TRUE THEN RETURN QUERY SELECT 'off', NULL::timestamptz; RETURN; END IF;
  IF (SELECT count(*) FROM runs x WHERE x.user_id = person.id AND x.bot_id = r.bot_id AND x.trigger_kind = 'rule' AND x.status = 'succeeded'
        AND x.event->'spec'->>'do' = 'remind' AND x.finished_at > clock_timestamp() - interval '1 day') >= 10
    OR (SELECT count(*) FROM triggers t WHERE t.bot_id = r.bot_id AND t.kind = 'task' AND t.spec ? 'rule'
          AND (t.next_run_at IS NOT NULL OR EXISTS (SELECT 1 FROM runs x WHERE x.trigger_id = t.id AND x.status IN ('queued', 'running')))) >= 10 THEN
    RETURN QUERY SELECT 'full', NULL::timestamptz; RETURN;
  END IF;
  tz := coalesce(person.time_zone, 'UTC');
  here := r.created_at AT TIME ZONE tz;
  at := date_trunc('minute', greatest(clock_timestamp(), CASE r.later WHEN 'hour' THEN r.created_at + interval '1 hour'
    WHEN 'tomorrow' THEN (here + interval '1 day') AT TIME ZONE tz
    WHEN 'monday' THEN (here + (8 - extract(isodow FROM here)::integer) * interval '1 day') AT TIME ZONE tz END));
  IF r.later IS NULL OR r.later NOT IN ('hour', 'tomorrow', 'monday') OR change_wake_trigger(person.id, NULL, 'add', 'task', r.bot_id, at, NULL,
    jsonb_build_object('due', to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'prompt', left(p_words, 1000), 'say', true, 'rule', r.trigger_id,
      'from', r.at_place), clock_timestamp()) IS NULL THEN
    RETURN QUERY SELECT 'off', NULL::timestamptz; RETURN;
  END IF;
  UPDATE runs x SET status = 'succeeded', error = NULL, finished_at = clock_timestamp(), lease_until = NULL WHERE x.id = p_run;
  RETURN QUERY SELECT 'set', at;
END
$f$;

-- As 0068 made it, but once more in an hour or tomorrow it still has where the message is.
CREATE OR REPLACE FUNCTION reminder_press(p_surface text, p_workspace text, p_actor text, p_run uuid, p_what text) RETURNS TABLE (status text, words text, again timestamptz, zone text) LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE c reminder_cards%ROWTYPE; person uuid; place text; tz text; due timestamptz; until timestamptz; came text := p_what;
BEGIN
  IF p_what IS NULL OR p_what NOT IN ('hour', 'tomorrow', 'done') THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock_shared('people_policy'::regclass::oid::bigint);
  IF EXISTS (SELECT 1 FROM people_policy) AND people_may(p_surface || ':' || p_actor, false) IS NOT TRUE THEN RETURN; END IF;
  SELECT u.id, u.time_zone INTO person, place FROM identities i JOIN users u ON u.id = i.user_id AND u.deleting_at IS NULL
    WHERE (i.surface, i.workspace_id, i.external_user_id) = (p_surface, p_workspace, p_actor) FOR SHARE;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT * INTO c FROM reminder_cards x WHERE x.run_id = p_run AND x.user_id = person
    AND (x.surface, x.workspace_id, x.external_user_id) = (p_surface, p_workspace, p_actor) FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  IF c.pressed IS NOT NULL THEN RETURN QUERY SELECT c.pressed, c.words, c.again_at, place; RETURN; END IF;
  IF p_what <> 'done' THEN
    tz := coalesce(place, 'UTC');
    due := date_trunc('minute', CASE p_what WHEN 'hour' THEN clock_timestamp() + interval '1 hour'
      ELSE ((clock_timestamp() AT TIME ZONE tz)::date + 1 + (c.sent_at AT TIME ZONE tz)::time) AT TIME ZONE tz END);
    -- Its next time as it was when this was sent, or an earlier one it was given since. None once it was cancelled or paused.
    SELECT least(c.next_at, t.next_run_at) INTO until FROM triggers t WHERE t.id = c.trigger_id AND t.enabled;
    IF due >= until THEN
      came := 'late'; due := NULL;
    ELSIF change_wake_trigger(person, NULL, 'add', 'task', c.bot_id, due, NULL,
      jsonb_build_object('due', to_char(due AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'prompt', c.words, 'say', true)
        || coalesce((SELECT jsonb_build_object('from', t.spec->'from') FROM triggers t WHERE t.id = c.trigger_id AND t.spec ? 'from'), '{}'), clock_timestamp()) IS NULL THEN
      RETURN QUERY SELECT 'gone', c.words, NULL::timestamptz, place; RETURN;
    END IF;
  END IF;
  UPDATE reminder_cards x SET pressed = came, again_at = due WHERE x.run_id = c.run_id;
  RETURN QUERY SELECT came, c.words, due, place;
END
$f$;

DO $grants$
DECLARE
  s text := current_schema();
BEGIN
  EXECUTE format('ALTER FUNCTION %I.rule_remind(uuid, uuid, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.rule_remind(uuid, uuid, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.rule_remind(uuid, uuid, text) TO %I', s, 'archie_worker');
  EXECUTE format('ALTER FUNCTION %I.reminder_press(text, text, text, uuid, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.reminder_press(text, text, text, uuid, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.reminder_press(text, text, text, uuid, text) TO %I', s, 'archie_gateway');
END
$grants$;
