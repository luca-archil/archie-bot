// A bot's rules: when this happens, do that (packages/triggers/src/rules.js). The gateway says that a message fits one, and the database decides whether
// it is carried out: the rule and the bot's app as they are at that moment, each message once for each rule, and the limits.
// Its migration is built from this text, and a test keeps them equal.

import { askedFewLooksSql, askedFewRulesSql } from './asked-wakes.js';

/** How often rules may write to their owner. Beyond that nothing is sent, and the page says when that was (triggers.missed_at). */
export const RULE_LIMITS = Object.freeze({ perRuleHour: 20, perOwnerDay: 100, text: 2000 });

export const RULE_ROUTINES = Object.freeze(['rule_fire(uuid, text, integer, text, jsonb, text, boolean)']);

/** judged: as 0084 made it. What has to be judged first is one step further in, so that a worker from before that, which wouldn't ask, finds no place it came from and does nothing.
 * passes: as 0086 made it. The same for what is passed on to another bot, in a place of its own, judged or not: a worker from before that would message the owner.
 * firsts: as 0095 made it. A rule that took another's place goes by what that one has done: no message twice, and the same 20 an hour.
 * skips: as 0098 made it. Not in the channels its owner took it out of (rule-skips.js). */
export const ruleFireSql = (L = RULE_LIMITS, { judged = false, passes = false, firsts = false, skips = false } = {}) => {
  const news = `jsonb_build_object('to', p_to, 'text', left(p_text, ${L.text}), 'own', p_own)`;
  return `CREATE FUNCTION rule_fire(p_rule uuid, p_surface text, p_gen integer, p_key text, p_to jsonb, p_text text, p_own boolean) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE r record; n integer; d integer;
BEGIN
  PERFORM 1 FROM users u JOIN bots b ON b.user_id = u.id JOIN triggers t ON t.bot_id = b.id WHERE t.id = p_rule FOR NO KEY UPDATE OF u;
  SELECT t.id, t.spec, t.bot_id, b.user_id${firsts ? ', coalesce(t.first_id, t.id) AS first' : ''} INTO r FROM triggers t JOIN bots b ON b.id = t.bot_id JOIN users u ON u.id = b.user_id
   WHERE t.id = p_rule AND p_to->>'surface' = p_surface AND p_to->>'botId' = b.id::text AND p_to->>'gen' = p_gen::text AND t.kind = 'rule' AND t.enabled AND b.deleted_at IS NULL AND b.ready_at IS NOT NULL AND b.home_channel IS NOT NULL AND u.deleting_at IS NULL AND u.paused_at IS NULL
     AND (p_surface = 'slack' AND EXISTS (SELECT 1 FROM bot_slack_apps a WHERE a.bot_id = b.id AND a.user_id = u.id AND a.version = p_gen AND a.status = 'ok' AND a.channels)
       OR p_surface = 'discord' AND EXISTS (SELECT 1 FROM bot_discord_apps a WHERE a.bot_id = b.id AND a.user_id = u.id AND a.version = p_gen AND a.status = 'ok'))${skips ? `
     AND NOT EXISTS (SELECT 1 FROM rule_skips s WHERE s.rule_id = coalesce(t.first_id, t.id) AND s.surface = p_surface AND s.channel_id = p_to->>'channelId')` : ''}
   FOR UPDATE OF t;
  IF NOT FOUND THEN RETURN 'off'; END IF;
  INSERT INTO surface_events (dedupe_key, user_id) VALUES ('rule:' || ${firsts ? 'r.first' : 'p_rule'} || ':' || p_key, r.user_id) ON CONFLICT (dedupe_key) DO NOTHING;
  IF NOT FOUND THEN RETURN 'seen'; END IF;
  n := (SELECT count(*) FROM runs WHERE user_id = r.user_id AND trigger_kind = 'rule' AND ${firsts ? "(trigger_id = p_rule OR event->>'first' = r.first::text)" : 'trigger_id = p_rule'} AND created_at > now() - interval '1 hour');
  d := (SELECT count(*) FROM runs WHERE user_id = r.user_id AND trigger_kind = 'rule' AND created_at > now() - interval '1 day');
  IF n >= ${L.perRuleHour} OR d >= ${L.perOwnerDay} THEN
    UPDATE triggers SET missed_at = now() WHERE id = p_rule;
    RETURN 'held';
  END IF;
  INSERT INTO runs (user_id, bot_id, trigger_id, trigger_kind, event) VALUES (r.user_id, r.bot_id, p_rule, 'rule',
    jsonb_build_object('kind', 'rule', ${firsts ? "'first', r.first, " : ''}'spec', r.spec, 'last', n + 1 >= ${L.perRuleHour} OR d + 1 >= ${L.perOwnerDay}, 'news', ${judged ? `CASE ${passes ? `WHEN r.spec->>'do' = 'pass' THEN jsonb_build_object('passing', ${news}) ` : ''}WHEN r.spec ? 'about' THEN jsonb_build_object('unjudged', ${news}) ELSE ${news} END` : news}));
  RETURN 'sent';
END
$f$;`;
};

/** Migration 0079. */
export function rulesSql(L = RULE_LIMITS) {
  return `-- A rule never comes due by the clock: next_run_at stays null. Its spec is all of it, and nothing changes one: a new one takes its place.
ALTER TABLE triggers DROP CONSTRAINT triggers_kind_check, ADD CONSTRAINT triggers_kind_check CHECK (kind IN ('message', 'schedule', 'task', 'watch', 'hook', 'event', 'rule'));
ALTER TABLE runs DROP CONSTRAINT runs_trigger_kind_check, ADD CONSTRAINT runs_trigger_kind_check CHECK (trigger_kind IN ('message', 'schedule', 'task', 'watch', 'hook', 'event', 'rule'));
-- When something last came up for it that was held back. One that couldn't be sent is a run that failed, and is read from there (packages/triggers/src/store.js):
-- writing it here as that run ends would take the run before the rule, and pausing takes the rule before its runs.
ALTER TABLE triggers ADD COLUMN missed_at timestamptz;
CREATE INDEX runs_rules_idx ON runs (user_id, created_at) WHERE trigger_kind = 'rule';

-- What somebody wrote is there only until its run is over, as what was found in a tool.
DROP TRIGGER event_news_over ON runs;
CREATE TRIGGER event_news_over BEFORE UPDATE ON runs FOR EACH ROW WHEN (NEW.trigger_kind IN ('event', 'rule') AND NEW.status NOT IN ('queued', 'running')) EXECUTE FUNCTION event_news_over();

-- A message fits a rule. p_gen: the installation it was heard by, which p_to, where it was written, has to name as well, with the rule's own bot. p_key: which message, the same however often it comes in. 'sent', or why not.
-- The owner's row is locked, so what comes up at the same moment is counted one by one, and then the rule: pausing it takes back what is waiting.
${ruleFireSql(L)}

-- Allow counts them again: another card may have been allowed since this one was made.
${askedFewRulesSql()}`;
}

/** Undoing it: they all stop, and what isn't done ends here, also what a worker has right now, so that no older worker takes it for something else. */
export function rulesUndoSql() {
  return `UPDATE runs SET status = 'cancelled', finished_at = now(), claim_id = NULL, lease_until = NULL WHERE trigger_kind = 'rule' AND status IN ('queued', 'running');
DROP FUNCTION rule_fire(uuid, text, integer, text, jsonb, text, boolean);
DROP TRIGGER event_news_over ON runs;
DROP INDEX runs_rules_idx;
UPDATE runs SET trigger_kind = 'watch' WHERE trigger_kind = 'rule';
CREATE TRIGGER event_news_over BEFORE UPDATE ON runs FOR EACH ROW WHEN (NEW.trigger_kind = 'event' AND NEW.status NOT IN ('queued', 'running')) EXECUTE FUNCTION event_news_over();
DELETE FROM triggers WHERE kind = 'rule';
ALTER TABLE triggers DROP COLUMN missed_at;
ALTER TABLE runs DROP CONSTRAINT runs_trigger_kind_check, ADD CONSTRAINT runs_trigger_kind_check CHECK (trigger_kind IN ('message', 'schedule', 'task', 'watch', 'hook', 'event'));
ALTER TABLE triggers DROP CONSTRAINT triggers_kind_check, ADD CONSTRAINT triggers_kind_check CHECK (kind IN ('message', 'schedule', 'task', 'watch', 'hook', 'event'));

-- Allow as 0077 made it.
${askedFewLooksSql()}`;
}
