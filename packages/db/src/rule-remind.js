// A rule that reminds its owner later (packages/triggers/src/rules.js). The worker, which can't set a wake itself, asks for it here with the run the rule
// was set off by. Setting the reminder and ending that run are one step, so there is one reminder for it or none, however often the run is tried.

import { REMINDER_PRESS_ROUTINES, reminderPressFn } from './reminder-press.js';
import { routineGrantsSql } from './runtime.js';

/** For each bot, set by its rules: how many in 24 hours, how many wait or are on their way at once, and how many go out in a day (packages/triggers/src/due.js). Half of what it starts by itself in a day, so that what others write can't use all of that up. */
export const RULE_REMINDERS = 10;

export const RULE_REMIND_ROUTINES = Object.freeze(['rule_remind(uuid, uuid, text)']);

/** Migration 0083, before its grants (routineGrantsSql in runtime.js). */
export const ruleRemindSql = (most = RULE_REMINDERS) => `-- Of what a bot starts by itself in a day, what its owner's rules set: they get only a part of it, as hooks do (0072).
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
        AND x.event->'spec'->>'do' = 'remind' AND x.finished_at > clock_timestamp() - interval '1 day') >= ${most}
    OR (SELECT count(*) FROM triggers t WHERE t.bot_id = r.bot_id AND t.kind = 'task' AND t.spec ? 'rule'
          AND (t.next_run_at IS NOT NULL OR EXISTS (SELECT 1 FROM runs x WHERE x.trigger_id = t.id AND x.status IN ('queued', 'running')))) >= ${most} THEN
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
${reminderPressFn({ from: true, again: true })}`;

/** Undoing it: reminders that were set stay, as any other, without a link. The rules go, as an older worker would send a message at once instead. */
export const ruleRemindUndoSql = () => `UPDATE runs SET status = 'cancelled', finished_at = now(), claim_id = NULL, lease_until = NULL
  WHERE trigger_kind = 'rule' AND event->'spec'->>'do' = 'remind' AND status IN ('queued', 'running');
DELETE FROM triggers WHERE kind = 'rule' AND spec->>'do' = 'remind';
DROP FUNCTION rule_remind(uuid, uuid, text);
ALTER TABLE background_run_days DROP COLUMN rules, DROP COLUMN rules_started;

-- As 0068 made it.
${reminderPressFn({ again: true })}
${routineGrantsSql(REMINDER_PRESS_ROUTINES)}`;
