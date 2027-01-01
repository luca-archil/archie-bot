// A rule that passes a message on to another bot of the same owner (packages/triggers/src/rules.js). The worker asks for it here with the run the rule was set
// off by. Queuing that bot's run and ending this one are one step, so it is passed on once or not at all, however often the run is tried.
//
// Somebody else may have written the message, so the other bot gets it as it gets what arrives at a private link: a run of the kind 'hook', which every
// version of the worker starts without the bot's notes, files and tools. What they wrote is only in the run's news, which is gone once the run is over.
import { HAND_OFFS } from './hand-offs.js';
import { routineGrantsSql } from './runtime.js';

/** For the bot that gets them, with what arrives at its links: how many in a day, and how many can wait. daily: of all it starts by itself. As packages/triggers/src/{due,hooks}.js have them (a test compares). */
export const RULE_PASSES = Object.freeze({ daily: 20, hooks: 10, waiting: 5 });

export const RULE_PASS_ROUTINES = Object.freeze(['rule_pass(uuid, uuid, text)']);

const newsOver = (when) => `DROP TRIGGER event_news_over ON runs;
CREATE TRIGGER event_news_over BEFORE UPDATE ON runs FOR EACH ROW WHEN (NEW.trigger_kind IN (${when}) AND NEW.status NOT IN ('queued', 'running')) EXECUTE FUNCTION event_news_over();`;

/** Migration 0086. */
export const rulePassSql = (L = RULE_PASSES) => `-- What was passed on is gone from its run as well once that is over.
${newsOver("'event', 'rule', 'hook'")}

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
  IF (SELECT count(*) FROM runs x WHERE x.bot_id = other.id AND x.trigger_kind = 'hook' AND x.status IN ('queued', 'running')) >= ${L.waiting} THEN RETURN 'full'; END IF;
  today := timezone(coalesce(person.time_zone, 'UTC'), now())::date;
  INSERT INTO background_run_days AS d (bot_id, day, enqueued, hooks) VALUES (other.id, today, 1, 1)
    ON CONFLICT (bot_id, day) DO UPDATE SET enqueued = d.enqueued + 1, hooks = d.hooks + 1 WHERE d.enqueued < ${L.daily} AND d.started < ${L.daily} AND d.hooks < ${L.hooks};
  IF NOT FOUND THEN RETURN 'full'; END IF;
  INSERT INTO runs (user_id, bot_id, trigger_kind, event, handed_from, handed_root, handed_path)
    VALUES (person.id, other.id, 'hook', jsonb_build_object('kind', 'watch', 'text', left(p_text, ${HAND_OFFS.chars}), 'passed', true, 'news', r.news), r.id, r.id, ARRAY[r.bot_id]);
  UPDATE runs x SET status = 'succeeded', error = NULL, finished_at = clock_timestamp(), lease_until = NULL WHERE x.id = p_run;
  -- Any of the above can have waited for somebody else. If the claim ran out meanwhile, none of it happened.
  IF r.lease_until <= clock_timestamp() THEN RAISE EXCEPTION 'the claim ran out' USING ERRCODE = 'AR063'; END IF;
  RETURN 'done';
EXCEPTION WHEN SQLSTATE 'AR063' THEN RETURN 'over';
END
$f$;

${routineGrantsSql(RULE_PASS_ROUTINES)}`;

/** Undoing it. Those rules go, as an older worker would message the owner instead, and what was passed on and isn't done ends. */
export const rulePassUndoSql = () => `-- As in 0084: whoever is at it now is done first, and waits for nothing that this holds.
LOCK TABLE users IN EXCLUSIVE MODE;
LOCK TABLE asked_changes, triggers IN ACCESS EXCLUSIVE MODE;
UPDATE asked_changes SET status = 'expired' WHERE status = 'pending' AND jsonb_path_exists(changes, '$.add[*].spec ? (@.do == "pass")');
UPDATE runs SET status = 'cancelled', finished_at = now(), claim_id = NULL, lease_until = NULL
  WHERE status IN ('queued', 'running') AND (trigger_kind = 'rule' AND event->'spec'->>'do' = 'pass' OR trigger_kind = 'hook' AND event ? 'passed');
DELETE FROM triggers WHERE kind = 'rule' AND spec->>'do' = 'pass';
DROP FUNCTION rule_pass(uuid, uuid, text);
${newsOver("'event', 'rule'")}
`;
