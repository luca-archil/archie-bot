UPDATE runs SET status = 'cancelled', finished_at = now(), claim_id = NULL, lease_until = NULL
  WHERE trigger_kind = 'rule' AND event->'spec'->>'do' = 'remind' AND status IN ('queued', 'running');
DELETE FROM triggers WHERE kind = 'rule' AND spec->>'do' = 'remind';
DROP FUNCTION rule_remind(uuid, uuid, text);
ALTER TABLE background_run_days DROP COLUMN rules, DROP COLUMN rules_started;

-- As 0068 made it.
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
      jsonb_build_object('due', to_char(due AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'prompt', c.words, 'say', true), clock_timestamp()) IS NULL THEN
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
  EXECUTE format('ALTER FUNCTION %I.reminder_press(text, text, text, uuid, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.reminder_press(text, text, text, uuid, text) FROM PUBLIC, %I, %I, %I', s, 'archie_gateway', 'archie_web', 'archie_worker');
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.reminder_press(text, text, text, uuid, text) TO %I', s, 'archie_gateway');
END
$grants$;
