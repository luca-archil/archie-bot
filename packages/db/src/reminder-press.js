// The buttons under a plain reminder in its owner's direct messages: once more in an hour or tomorrow, or done. The worker notes on the run that it
// had them (runs.reminder); a press, which the gateway passes on, does what it says at once and once, without Claude.

export const REMINDER_PRESS_ROUTINES = Object.freeze(['reminder_press(uuid, uuid, text)']);

/** Migration 0068, before its grants (routineGrantsSql in runtime.js). */
export const reminderPressSql = () => `-- reminder: 'open' when this run was a plain reminder with buttons, then the one that was pressed. again_at: when it comes once more.
ALTER TABLE runs ADD COLUMN reminder text CHECK (reminder IN ('open', 'hour', 'tomorrow', 'done')), ADD COLUMN again_at timestamptz;

-- A press under a reminder. It counts only from the person it reminded; no row for anybody else, or for a run that was no reminder. The first press
-- decides, and a later one only gets what became of it. Once more is a task like one they set themselves, of the same bot and with the same words.
-- Tomorrow is the next day where they are, at the time of day this one came. status 'gone': the bot isn't there any more, and nothing is set.
CREATE FUNCTION reminder_press(p_user uuid, p_run uuid, p_what text) RETURNS TABLE (status text, words text, again timestamptz, zone text) LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE r record; due timestamptz;
BEGIN
  SELECT x.id, x.bot_id, x.reminder, x.again_at, x.created_at, x.event->>'text' AS words, u.time_zone, coalesce(u.time_zone, 'UTC') AS tz INTO r
    FROM runs x JOIN users u ON u.id = x.user_id AND u.deleting_at IS NULL
    WHERE x.id = p_run AND x.user_id = p_user AND x.reminder IS NOT NULL FOR UPDATE OF x;
  IF NOT FOUND OR p_what IS NULL OR p_what NOT IN ('hour', 'tomorrow', 'done') THEN RETURN; END IF;
  IF r.reminder <> 'open' THEN RETURN QUERY SELECT r.reminder, r.words, r.again_at, r.time_zone; RETURN; END IF;
  IF p_what <> 'done' THEN
    due := date_trunc('minute', CASE p_what WHEN 'hour' THEN now() + interval '1 hour'
      ELSE ((now() AT TIME ZONE r.tz)::date + 1 + (r.created_at AT TIME ZONE r.tz)::time) AT TIME ZONE r.tz END);
    IF change_wake_trigger(p_user, NULL, 'add', 'task', r.bot_id, due, NULL,
      jsonb_build_object('due', to_char(due AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'prompt', r.words, 'say', true), now()) IS NULL THEN
      RETURN QUERY SELECT 'gone', r.words, NULL::timestamptz, r.time_zone; RETURN;
    END IF;
  END IF;
  UPDATE runs x SET reminder = p_what, again_at = due WHERE x.id = r.id;
  RETURN QUERY SELECT p_what, r.words, due, r.time_zone;
END
$f$;
`;
