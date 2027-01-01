// A rule that passes a message on to another bot of the same owner (packages/triggers/src/rules.js). The worker asks for it here with the run the rule was set
// off by. Queuing that bot's run and ending this one are one step, so it is passed on once or not at all, however often the run is tried.
//
// Somebody else may have written the message, so the other bot gets it as it gets what arrives at a private link: a run of the kind 'hook', which every
// version of the worker starts without the bot's notes, files and tools. What they wrote is only in the run's news, which is gone once the run is over.
//
// A release can go back to the image before without undoing this, and that one knows no such rules. So, as in rule-about.js, they say where they listen in words
// of their own, which that gateway takes for nowhere; what set one off is where that worker finds no place it came from, and ends it; and the other bot's run
// is marked as one that was switched off (handed_stopped), which that worker ends without a word. This version asks for the switch itself (passLook).
import { HAND_OFFS } from './hand-offs.js';
import { RULE_ROUTINES, ruleFireSql } from './rules.js';
import { routineGrantsSql } from './runtime.js';

/** For the bot that gets them, with what arrives at its links: how many in a day, and how many can wait. daily: of all it starts by itself. As packages/triggers/src/{due,hooks}.js have them (a test compares). */
export const RULE_PASSES = Object.freeze({ daily: 20, hooks: 10, waiting: 5 });

export const RULE_PASS_ROUTINES = Object.freeze(['rule_pass(uuid, uuid, text, text)']);

const newsOver = (when) => `DROP TRIGGER event_news_over ON runs;
CREATE TRIGGER event_news_over BEFORE UPDATE ON runs FOR EACH ROW WHEN (NEW.trigger_kind IN (${when}) AND NEW.status NOT IN ('queued', 'running')) EXECUTE FUNCTION event_news_over();`;

/** May the bot still hear by the app that a message came in by? As rule_fire asks. bot, owner: whose app it is. to: where the message is. */
export const stillHeard = (bot, owner, to) => `(${to}->>'surface' = 'slack' AND EXISTS (SELECT 1 FROM bot_slack_apps a WHERE a.bot_id = ${bot} AND a.user_id = ${owner} AND a.version::text = ${to}->>'gen' AND a.status = 'ok' AND a.channels)
    OR ${to}->>'surface' = 'discord' AND EXISTS (SELECT 1 FROM bot_discord_apps a WHERE a.bot_id = ${bot} AND a.user_id = ${owner} AND a.version::text = ${to}->>'gen' AND a.status = 'ok')) IS TRUE`;
/** Is that account there still one of theirs? */
export const stillTheirs = (owner, to, account) => `EXISTS (SELECT 1 FROM identities i WHERE i.user_id = ${owner} AND i.surface = ${to}->>'surface' AND i.external_user_id = ${account}
    AND i.workspace_id = CASE ${to}->>'surface' WHEN 'discord' THEN '' ELSE ${to}->>'workspaceId' END)`;

/** Where a rule listens: with a topic, and for one that passes on, in words that the versions before don't know. */
const listens = (passes) => `ALTER TABLE triggers DROP CONSTRAINT triggers_about_check, ADD CONSTRAINT triggers_about_check CHECK (kind <> 'rule' OR
  CASE WHEN spec ? 'about' THEN jsonb_typeof(spec->'about') = 'string' AND length(spec->>'about') BETWEEN 1 AND 200 ELSE true END
  AND ${passes ? `CASE WHEN coalesce(spec->>'do', '') = 'pass' THEN coalesce(spec->>'on', '') IN ('mention-pass', 'channel-pass')
    ELSE coalesce(spec->>'on', '') NOT IN ('mention-pass', 'channel-pass') AND ` : '('}(spec ? 'about') = (coalesce(spec->>'on', '') IN ('mention-about', 'channel-about'))${passes ? ' END' : ')'});`;

/**
 * All these locks or none: whoever holds one of them is let through before it is tried again, in whatever order they take theirs. A rule's message takes triggers
 * before runs, and a wake's run is the other way round (the run, then the key to its trigger), so no fixed order would do. Gives up after a minute or so, with nothing changed.
 */
export const lockAll = (locks) => `DO $l$
DECLARE was text := current_setting('lock_timeout');
BEGIN
  FOR i IN 1..200 LOOP
    BEGIN
      PERFORM set_config('lock_timeout', '250ms', true);
      ${locks.join('\n      ')}
      PERFORM set_config('lock_timeout', was, true);
      RETURN;
    EXCEPTION WHEN lock_not_available OR deadlock_detected THEN PERFORM pg_sleep(0.05);
    END;
  END LOOP;
  RAISE EXCEPTION 'too busy to change these tables now: try again' USING ERRCODE = 'lock_not_available';
END
$l$;`;

/** Migration 0086. */
export const rulePassSql = (L = RULE_PASSES) => `${lockAll(['LOCK TABLE triggers, runs IN ACCESS EXCLUSIVE MODE;'])}

-- Hand-offs were switched off while this one was there: it isn't started any more, also if they are on again.
ALTER TABLE runs ADD COLUMN handed_revoked boolean NOT NULL DEFAULT false;

-- What was passed on is gone from its run as well once that is over.
${newsOver("'event', 'rule', 'hook'")}

${listens(true)}

-- As before, but what is to be passed on is in a place of its own (packages/db/src/rules.js).
${ruleFireSql(undefined, { judged: true, passes: true }).replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION')}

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
  IF NOT ${stillHeard('r.bot_id', 'person.id', "(r.news->'to')")} THEN RETURN 'deaf'; END IF;
  IF NOT ${stillTheirs('person.id', "(r.news->'to')", 'p_reader')} THEN RETURN 'left'; END IF;
  SELECT b.id, b.home_channel INTO other FROM bots b WHERE b.id::text = r.target AND b.id <> r.bot_id AND b.user_id = person.id AND b.deleted_at IS NULL AND b.ready_at IS NOT NULL FOR SHARE;
  IF NOT FOUND THEN RETURN 'gone'; END IF;
  IF other.home_channel->>'externalUserId' IS NULL OR other.home_channel->>'channelId' IS NOT NULL THEN RETURN 'home'; END IF;
  IF (SELECT count(*) FROM runs x WHERE x.bot_id = other.id AND x.trigger_kind = 'hook' AND x.status IN ('queued', 'running')) >= ${L.waiting} THEN RETURN 'full'; END IF;
  today := timezone(coalesce(person.time_zone, 'UTC'), now())::date;
  INSERT INTO background_run_days AS d (bot_id, day, enqueued, hooks) VALUES (other.id, today, 1, 1)
    ON CONFLICT (bot_id, day) DO UPDATE SET enqueued = d.enqueued + 1, hooks = d.hooks + 1 WHERE d.enqueued < ${L.daily} AND d.started < ${L.daily} AND d.hooks < ${L.hooks};
  IF NOT FOUND THEN RETURN 'full'; END IF;
  INSERT INTO runs (user_id, bot_id, trigger_kind, event, handed_from, handed_root, handed_path, handed_stopped)
    VALUES (person.id, other.id, 'hook', jsonb_build_object('kind', 'watch', 'text', left(p_text, ${HAND_OFFS.chars}), 'passed', true, 'news', r.news), r.id, r.id, ARRAY[r.bot_id], true); -- marked: see the top of packages/db/src/rule-pass.js
  UPDATE runs x SET status = 'succeeded', error = NULL, finished_at = clock_timestamp(), lease_until = NULL WHERE x.id = p_run;
  -- Any of the above can have waited for somebody else. If the claim ran out meanwhile, none of it happened.
  IF r.lease_until <= clock_timestamp() THEN RAISE EXCEPTION 'the claim ran out' USING ERRCODE = 'AR063'; END IF;
  RETURN 'done';
EXCEPTION WHEN SQLSTATE 'AR063' THEN RETURN 'over';
END
$f$;

${routineGrantsSql([...RULE_ROUTINES, ...RULE_PASS_ROUTINES])}`;

/** Undoing it. Those rules go, as an older worker would message the owner instead, and what was passed on and isn't done ends. */
export const rulePassUndoSql = () => `-- As in 0084: whoever is at it now is done first, and waits for nothing that this holds.
${lockAll(['LOCK TABLE users IN EXCLUSIVE MODE;', 'LOCK TABLE asked_changes, triggers, runs IN ACCESS EXCLUSIVE MODE;'])}
UPDATE asked_changes SET status = 'expired' WHERE status = 'pending' AND jsonb_path_exists(changes, '$.add[*].spec ? (@.do == "pass")');
UPDATE runs SET status = 'cancelled', finished_at = now(), claim_id = NULL, lease_until = NULL
  WHERE status IN ('queued', 'running') AND (trigger_kind = 'rule' AND event->'spec'->>'do' = 'pass' OR trigger_kind = 'hook' AND event ? 'passed');
DELETE FROM triggers WHERE kind = 'rule' AND spec->>'do' = 'pass';
${listens(false)}
DROP FUNCTION rule_pass(uuid, uuid, text, text);
-- rule_fire stays as it is: it does the same for every other rule.
${newsOver("'event', 'rule'")}
ALTER TABLE runs DROP COLUMN handed_revoked;
`;
