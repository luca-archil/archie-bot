// The buttons under a plain reminder in its owner's direct messages: once more in an hour or tomorrow, or done. The worker writes down each one it sends
// with them (reminder_cards), which the gateway can neither read nor write; a press, which the gateway passes on, does what it says at once and once.

export const REMINDER_PRESS_ROUTINES = Object.freeze(['reminder_press(text, text, text, uuid, text)']);

/** Migration 0068, before its grants (routineGrantsSql in runtime.js). */
export const reminderPressSql = () => `-- A reminder that was sent with buttons: its words, the chat account it went to, and when the same reminder comes again by itself, if it does.
CREATE TABLE reminder_cards (
  run_id           uuid PRIMARY KEY,
  user_id          uuid NOT NULL,
  bot_id           uuid NOT NULL,
  trigger_id       uuid,
  words            text NOT NULL,
  surface          text NOT NULL,
  workspace_id     text NOT NULL,
  external_user_id text NOT NULL,
  sent_at          timestamptz NOT NULL DEFAULT now(),
  next_at          timestamptz,
  pressed          text CHECK (pressed IN ('hour', 'tomorrow', 'done', 'late')), -- late: it would have come by itself before
  again_at         timestamptz,
  FOREIGN KEY (run_id, user_id) REFERENCES runs (id, user_id) ON DELETE CASCADE
);

-- The rights runtime.js gives: only the worker's.
DO $rights$
BEGIN
  EXECUTE format('GRANT SELECT, INSERT, UPDATE (sent_at) ON %I.reminder_cards TO archie_worker', current_schema());
END
$rights$;

-- A press under a reminder. It counts only from the chat account the reminder went to, while that is linked to the same person and may use archie; no
-- row for anybody else. That is asked here, under the locks a removal and an unlinking take, so either comes before the press or after all of it. The
-- first press decides, and a later one only gets what became of it. Once more is a task like one they set themselves, of the same bot and with the
-- same words. Tomorrow is the next day where they are, at the time of day this one was sent. One that repeats is never set for when it has come by
-- itself, or later. status 'gone': the bot isn't there any more, and nothing is set.
${reminderPressFn()}`;

/** from: a reminder that came of a message somewhere (rule-remind.js) goes on naming where that is, so that it can be linked to again. Migration 0083. */
export const reminderPressFn = ({ from = false, again = false } = {}) => `CREATE ${again ? 'OR REPLACE ' : ''}FUNCTION reminder_press(p_surface text, p_workspace text, p_actor text, p_run uuid, p_what text) RETURNS TABLE (status text, words text, again timestamptz, zone text) LANGUAGE plpgsql SECURITY DEFINER AS $f$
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
      jsonb_build_object('due', to_char(due AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'prompt', c.words, 'say', true)${from ? `
        || coalesce((SELECT jsonb_build_object('from', t.spec->'from') FROM triggers t WHERE t.id = c.trigger_id AND t.spec ? 'from'), '{}')` : ''}, clock_timestamp()) IS NULL THEN
      RETURN QUERY SELECT 'gone', c.words, NULL::timestamptz, place; RETURN;
    END IF;
  END IF;
  UPDATE reminder_cards x SET pressed = came, again_at = due WHERE x.run_id = c.run_id;
  RETURN QUERY SELECT came, c.words, due, place;
END
$f$;
`;
