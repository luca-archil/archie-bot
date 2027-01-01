// Channels where one of a bot's rules doesn't go, by its owner's word. It only ever takes away: a rule goes everywhere its bot hears, except here.
// rule_fire asks as it takes the message, so it also holds for a gateway from before this.
import { lockAll } from './rule-pass.js';
import { RULE_ROUTINES, ruleFireSql } from './rules.js';
import { routineGrantsSql } from './runtime.js';

export const RULE_SKIP_ROUTINES = Object.freeze(['rule_skip_add()', 'rule_skips_over()']);

const fires = (o) => ruleFireSql(undefined, { judged: true, passes: true, firsts: true, ...o }).replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION');

/** Migration 0098. */
export const ruleSkipsSql = () => `${lockAll(['LOCK TABLE bots, triggers IN SHARE ROW EXCLUSIVE MODE;'])}

-- rule_id: the first of the rules that took each other's place (coalesce(first_id, id) in triggers), so that a changed rule stays off where it was. No reference, as the first one is gone.
-- channel_id: of a thread, the channel it is in. name: as the owner saw it, for the page. Without rows nothing changes.
CREATE TABLE rule_skips (
  rule_id    uuid NOT NULL,
  channel_id text NOT NULL CHECK (length(channel_id) BETWEEN 1 AND 40),
  surface    text NOT NULL CHECK (surface IN ('slack', 'discord')),
  bot_id     uuid NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  name       text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (rule_id, surface, channel_id)
);
CREATE INDEX rule_skips_bot_idx ON rule_skips (bot_id);

-- The bot is held too, so that it isn't deleted before this is saved: what goes with it would miss this row. The owner's row comes first and the rule last, as in rule_fire: a message is either taken before this, and then ended here as pausing the rule would, or it finds the row. One that is already being sent goes out.
CREATE FUNCTION rule_skip_add() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE rule uuid;
BEGIN
  PERFORM 1 FROM users u JOIN bots b ON b.user_id = u.id WHERE b.id = NEW.bot_id FOR NO KEY UPDATE OF u;
  PERFORM 1 FROM bots b WHERE b.id = NEW.bot_id AND b.deleted_at IS NULL FOR SHARE;
  IF FOUND THEN SELECT t.id INTO rule FROM triggers t WHERE t.bot_id = NEW.bot_id AND t.kind = 'rule' AND coalesce(t.first_id, t.id) = NEW.rule_id FOR UPDATE; END IF;
  IF rule IS NULL THEN RAISE EXCEPTION 'this bot has no such rule' USING ERRCODE = 'foreign_key_violation'; END IF;
  UPDATE runs SET wake_state = 'cancelled',
      status = CASE WHEN wake_state = 'dispatched' THEN status ELSE 'cancelled' END,
      finished_at = CASE WHEN wake_state = 'dispatched' THEN finished_at ELSE now() END,
      claim_id = CASE WHEN wake_state = 'dispatched' THEN claim_id END,
      lease_until = CASE WHEN wake_state = 'dispatched' THEN lease_until END
    WHERE trigger_id = rule AND status IN ('queued', 'running') AND wake_state IS DISTINCT FROM 'cancelled'
      AND coalesce(event->'news'->'to', event->'news'->'passing'->'to', event->'news'->'unjudged'->'to') @> jsonb_build_object('surface', NEW.surface, 'channelId', NEW.channel_id);
  RETURN NEW;
END
$f$;
CREATE TRIGGER rule_skip_add BEFORE INSERT ON rule_skips FOR EACH ROW EXECUTE FUNCTION rule_skip_add();

-- They go with the rule, but not when another takes its place: known only as the change is saved. And with the bot, whose row stays when it is deleted.
CREATE FUNCTION rule_skips_over() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $f$
BEGIN
  IF TG_TABLE_NAME = 'bots' THEN
    DELETE FROM rule_skips WHERE bot_id = OLD.id;
  ELSE
    DELETE FROM rule_skips s WHERE s.rule_id = coalesce(OLD.first_id, OLD.id) AND NOT EXISTS (SELECT 1 FROM triggers t WHERE t.bot_id = s.bot_id AND t.kind = 'rule' AND coalesce(t.first_id, t.id) = s.rule_id);
  END IF;
  RETURN NULL;
END
$f$;
CREATE TRIGGER rule_skips_over AFTER UPDATE OF deleted_at ON bots FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL) EXECUTE FUNCTION rule_skips_over();
CREATE CONSTRAINT TRIGGER rule_skips_over AFTER DELETE ON triggers DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.kind = 'rule') EXECUTE FUNCTION rule_skips_over();

-- As before, but not for a message from such a channel (packages/db/src/rules.js).
${fires({ skips: true })}

${routineGrantsSql([...RULE_ROUTINES, ...RULE_SKIP_ROUTINES])}
DO $grants$
BEGIN
  EXECUTE format('GRANT SELECT, INSERT, DELETE ON %I.rule_skips TO archie_web', current_schema());
END
$grants$;
`;

/** Undoing it. The version before knows no such choice, so a rule would go again where its owner said it shouldn't: not while there is one. */
export const ruleSkipsUndoSql = () => `${lockAll(['LOCK TABLE bots, triggers, rule_skips IN ACCESS EXCLUSIVE MODE;'])}
DO $left$
BEGIN
  IF EXISTS (SELECT 1 FROM rule_skips) THEN
    RAISE EXCEPTION 'some rules are still off in some channels (rule_skips): their owners have to end that first, or those rules would go there again';
  END IF;
END
$left$;
${fires()}

${routineGrantsSql(RULE_ROUTINES)}
DROP TRIGGER rule_skips_over ON triggers;
DROP TRIGGER rule_skips_over ON bots;
DROP TABLE rule_skips;
DROP FUNCTION rule_skip_add();
DROP FUNCTION rule_skips_over();
`;
