// Now and then one of somebody's bots suggests one thing to them: a schedule, a rule that only messages them, a tool to connect, a setting. Off until they turn it on.
// apps/worker/src/suggestions.js looks and writes it. A suggestion is a change that waits for its owner like one they asked for (asked_changes), so its card goes where
// those go and their press does what it shows. What is kept here is the switch, when it may look again, and what was suggested before. Migration 0102 is built from this
// text, and a test keeps them equal.
import { USED_FOR, USED_FOR_63, usedForSql } from './plan-use.js';
import { lockAll } from './rule-pass.js';
import { routineGrantsSql } from './runtime.js';

/**
 * apart: days between two suggestions. quietly: the same once the last `row` of them were not taken up. again: days until the same thing may be suggested once more.
 * wait: hours a card can be answered. ahead: a schedule's first time is at least so many hours away. said: new messages of the owner's before a look.
 */
export const SUGGESTIONS = Object.freeze({ apart: 3, quietly: 14, row: 3, again: 90, wait: 24, ahead: 2, said: 5, days: 14, quiet: Object.freeze({ from: 21, to: 9 }) });
export const SUGGESTION_ROUTINES = Object.freeze(['suggestions_set(uuid, boolean, text)', 'suggestion_propose(uuid, uuid, uuid, text, jsonb, text, text)',
  'suggestion_stop(uuid, uuid, text, text, text, text, text)', 'suggested_came()', 'suggested_forget()']);

/** Migration 0102. */
export const suggestionsSql = () => `${lockAll(['LOCK TABLE users IN EXCLUSIVE MODE;', 'LOCK TABLE bots, asked_changes, usage_events IN ACCESS EXCLUSIVE MODE;'])}

-- A row once somebody has been at the switch. time_zone: of the browser it was set in, for who never told archie theirs. status, claim_id and lease_until: one look,
-- as for bot_check_ins. next_at: when to look again. looked_at: the last time. last_at: the last suggestion.
CREATE TABLE suggestions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL UNIQUE REFERENCES users (id) ON DELETE CASCADE,
  enabled     boolean NOT NULL DEFAULT false,
  time_zone   text,
  next_at     timestamptz NOT NULL DEFAULT now(),
  status      text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'running')),
  claim_id    uuid,
  lease_until timestamptz,
  looked_at   timestamptz,
  last_at     timestamptz
);
CREATE INDEX suggestions_due_idx ON suggestions (next_at) WHERE enabled;

-- What was suggested, by the id of its asked_changes, which is gone a day after it was answered. what: schedule, rule, tool:weather, setting:digest. What the
-- card said is not kept here. came: null while it waits, then the status it ended with.
CREATE TABLE suggested (
  id      uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  bot_id  uuid NOT NULL,
  what    text NOT NULL CHECK (what ~ '^(schedule|rule|(tool|setting):[a-z_]{1,40})$'),
  came    text,
  at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX suggested_user_idx ON suggested (user_id, at);

-- A change is either what its owner asked for in a run, or a suggestion.
ALTER TABLE asked_changes ALTER COLUMN run_id DROP NOT NULL, ADD COLUMN suggests text,
  ADD CONSTRAINT asked_changes_from_check CHECK ((run_id IS NULL) = (suggests IS NOT NULL));
${usedForSql(USED_FOR)}

DO $rights$
DECLARE s text := current_schema();
BEGIN
  EXECUTE format('GRANT SELECT, UPDATE (status, claim_id, lease_until, next_at, looked_at) ON %I.suggestions TO archie_worker', s);
  EXECUTE format('GRANT SELECT ON %I.suggested TO archie_worker', s);
  EXECUTE format('GRANT SELECT ON %I.suggestions TO archie_web', s);
END
$rights$;

-- However a suggestion ended.
CREATE FUNCTION suggested_came() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  UPDATE suggested s SET came = NEW.status WHERE s.id = NEW.id;
  RETURN NULL;
END
$f$;
CREATE TRIGGER asked_changes_suggested AFTER UPDATE OF status ON asked_changes FOR EACH ROW WHEN (NEW.suggests IS NOT NULL AND NEW.status IS DISTINCT FROM OLD.status) EXECUTE FUNCTION suggested_came();
-- A suggestion made from what a bot has to forget that waits for an answer is over: no Yes brings it back. Of one they said Yes to
-- the change itself is kept, so its card keeps its words until it is gone, within a day. This goes from the bot to the change; a press on a suggestion never waits for the bot.
CREATE FUNCTION suggested_forget() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  UPDATE asked_changes a SET says = '', changes = '{"add": []}', status = CASE a.status WHEN 'pending' THEN 'expired' ELSE a.status END
    WHERE a.user_id = NEW.user_id AND a.bot_id = NEW.id AND a.suggests IS NOT NULL AND a.status <> 'done';
  RETURN NULL;
END
$f$;
CREATE TRIGGER bots_suggested_forget AFTER UPDATE OF forgot_at, deleted_at ON bots FOR EACH ROW
  WHEN (NEW.forgot_at IS DISTINCT FROM OLD.forgot_at OR NEW.deleted_at IS DISTINCT FROM OLD.deleted_at) EXECUTE FUNCTION suggested_forget();

-- The switch. Saving it takes a look that is under way its claim, also when it ends up as it was. Off, what waits for an answer is over. False: no such account.
CREATE FUNCTION suggestions_set(p_user uuid, p_on boolean, p_zone text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  PERFORM 1 FROM users u WHERE u.id = p_user AND u.deleting_at IS NULL FOR NO KEY UPDATE;
  IF NOT FOUND OR p_on IS NULL THEN RETURN false; END IF;
  IF p_zone IS NOT NULL THEN PERFORM now() AT TIME ZONE p_zone; END IF;
  INSERT INTO suggestions AS s (user_id, enabled, time_zone) VALUES (p_user, p_on, p_zone)
    ON CONFLICT (user_id) DO UPDATE SET enabled = p_on, time_zone = coalesce(p_zone, s.time_zone), status = 'waiting', claim_id = NULL, lease_until = NULL;
  IF NOT p_on THEN UPDATE asked_changes a SET status = 'declined' WHERE a.user_id = p_user AND a.suggests IS NOT NULL AND a.status = 'pending'; END IF;
  RETURN true;
END
$f$;

-- Puts one on record, for a look that is under way. How often that may be is counted here, whatever the worker thinks. p_changes: one schedule, or one rule that only
-- messages its owner, in their direct messages, for what is written to the bot with one of 1 to 3 words in it; nothing for a tool or a setting, which they turn on themselves on the page. p_era: the bot's forgot_at from before its
-- messages were read. asked, soon (too early for another),
-- told (that was suggested lately: of a schedule or a rule, that they didn't take up another one for this bot), no_dm, or null: no such look, or not what a suggestion can be.
CREATE FUNCTION suggestion_propose(p_id uuid, p_claim uuid, p_bot uuid, p_what text, p_changes jsonb, p_says text, p_era text) RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE o record; c jsonb; until timestamptz := now() + interval '${SUGGESTIONS.wait} hours'; v_id uuid;
BEGIN
  PERFORM 1 FROM users u WHERE u.id = (SELECT s.user_id FROM suggestions s WHERE s.id = p_id) AND u.deleting_at IS NULL AND u.paused_at IS NULL FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO o FROM suggestions s WHERE s.id = p_id AND s.claim_id = p_claim AND s.status = 'running' AND s.lease_until > clock_timestamp() AND s.enabled FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM 1 FROM bots b WHERE b.id = p_bot AND b.user_id = o.user_id AND b.deleted_at IS NULL AND b.ready_at IS NOT NULL AND b.forgot_at IS NOT DISTINCT FROM p_era::timestamptz FOR SHARE;
  IF NOT FOUND OR coalesce(btrim(p_says), '') = '' OR jsonb_typeof(p_changes) IS DISTINCT FROM 'object' OR p_changes - 'add' <> '{}' OR jsonb_typeof(p_changes->'add') IS DISTINCT FROM 'array' THEN RETURN NULL; END IF;
  IF p_what IN ('schedule', 'rule') THEN
    c := p_changes->'add'->0;
    IF jsonb_array_length(p_changes->'add') <> 1 OR c->>'kind' IS DISTINCT FROM p_what OR jsonb_typeof(c->'spec') IS DISTINCT FROM 'object' OR c->'spec' ? 'to' THEN RETURN NULL; END IF;
    IF p_what = 'rule' AND ((c->'spec') - ARRAY['on', 'who', 'words', 'do'] = '{}' AND c->'spec'->>'on' = 'mention' AND c->'spec'->>'do' = 'message' AND c->'spec'->>'who' IN ('anyone', 'others')
      AND (CASE WHEN jsonb_typeof(c->'spec'->'words') = 'array' THEN jsonb_array_length(c->'spec'->'words') BETWEEN 1 AND 3
        AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(c->'spec'->'words') w WHERE jsonb_typeof(w) <> 'string' OR btrim(w #>> '{}') = '') END)) IS NOT TRUE THEN RETURN NULL; END IF;
    IF p_what = 'schedule' THEN
      -- Its first time is on record: a Yes after that would start it at once, so the card is over before.
      IF ((c->>'next')::timestamptz < now() + interval '${SUGGESTIONS.ahead} hours') IS NOT FALSE THEN RETURN NULL; END IF;
      until := least(until, (c->>'next')::timestamptz - interval '1 minute');
    END IF;
  ELSIF (p_what ~ '^(tool|setting):') IS NOT TRUE OR p_changes->'add' <> '[]' THEN RETURN NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM asked_changes a WHERE a.user_id = o.user_id AND a.suggests IS NOT NULL AND a.status = 'pending') OR o.last_at > now() - (CASE
      WHEN (SELECT count(*) = ${SUGGESTIONS.row} AND bool_and(l.came IS DISTINCT FROM 'done') FROM (SELECT s.came FROM suggested s WHERE s.user_id = o.user_id ORDER BY s.at DESC, s.id LIMIT ${SUGGESTIONS.row}) l)
      THEN interval '${SUGGESTIONS.quietly} days' ELSE interval '${SUGGESTIONS.apart} days' END) THEN RETURN 'soon'; END IF;
  IF EXISTS (SELECT 1 FROM suggested s WHERE s.user_id = o.user_id AND s.what = p_what AND s.at > now() - interval '${SUGGESTIONS.again} days' AND (p_what LIKE '%:%' OR s.bot_id = p_bot AND s.came IS DISTINCT FROM 'done')) THEN RETURN 'told'; END IF;
  IF NOT EXISTS (SELECT 1 FROM owner_dms d WHERE d.user_id = o.user_id) THEN RETURN 'no_dm'; END IF;
  INSERT INTO asked_changes (user_id, bot_id, suggests, changes, says, expires_at) VALUES (o.user_id, p_bot, p_what, p_changes, p_says, until) RETURNING id INTO v_id;
  INSERT INTO suggested (id, user_id, bot_id, what) VALUES (v_id, o.user_id, p_bot, p_what);
  DELETE FROM suggested s WHERE s.user_id = o.user_id AND s.at < now() - interval '${SUGGESTIONS.again} days';
  UPDATE suggestions s SET last_at = now() WHERE s.id = o.id;
  RETURN 'asked';
END
$f$;

-- Stop suggesting, on a card: not this one, and no more of them. As a press on it counts (asked_changes_press), and also on one that is over. No row for anybody else.
CREATE FUNCTION suggestion_stop(p_user uuid, p_id uuid, p_surface text, p_workspace text, p_actor text, p_channel text, p_message text) RETURNS TABLE (status text, says text, bot text) LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE r record;
BEGIN
  PERFORM 1 FROM users u WHERE u.id = p_user FOR NO KEY UPDATE;
  IF NOT EXISTS (SELECT 1 FROM asked_changes a WHERE a.id = p_id AND a.user_id = p_user AND a.suggests IS NOT NULL) THEN RETURN; END IF;
  SELECT * INTO r FROM asked_changes_press(p_user, p_id, false, p_surface, p_workspace, p_actor, p_channel, p_message);
  IF NOT FOUND THEN RETURN; END IF;
  PERFORM suggestions_set(p_user, false, NULL);
  RETURN QUERY SELECT r.status, r.says, r.bot;
END
$f$;
${routineGrantsSql(SUGGESTION_ROUTINES)}`;

/** Undoing it: a card that is still out comes off by what asked_cards knows of it. */
export const suggestionsUndoSql = () => `DROP TRIGGER bots_suggested_forget ON bots;
DROP TRIGGER asked_changes_suggested ON asked_changes;
${SUGGESTION_ROUTINES.map((name) => `DROP FUNCTION ${name};`).join('\n')}
DELETE FROM asked_changes WHERE suggests IS NOT NULL;
ALTER TABLE asked_changes DROP CONSTRAINT asked_changes_from_check, DROP COLUMN suggests, ALTER COLUMN run_id SET NOT NULL;
DROP TABLE suggested;
DROP TABLE suggestions;
-- What they took of the plan still counts: as what a bot does by itself.
UPDATE usage_events SET used_for = 'check_in' WHERE used_for = 'suggest';
${usedForSql(USED_FOR_63)}`;
