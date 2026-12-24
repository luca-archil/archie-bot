// A bot with its own Discord or Slack app joining in on a conversation in a channel that nobody asked it into, when its owner switched that on. The gateway
// only says where people are talking, and the database decides (the switch, the installation, the owner's sign-in and the limits). Nothing
// of what anybody wrote is kept here: the worker reads the channel once, when it is about to look.

/** How often bots may look at a conversation (each look asks the owner's Claude once, also when it then stays quiet). In the routine below, the only way in; since migration 0036 these are the limits of the level "normal" (levels.js). */
export const JOIN_LIMITS = Object.freeze({ waitSeconds: 20, placeMinutes: 3, afterReplyMinutes: 10, perBotHour: 12, perOwnerDay: 60, waiting: 5 });

/** The one way to join_looks, for an app of `table` (also: what else must hold of it). The limits count a bot's and an owner's looks in every service together. */
const lookSql = (name, table, also = '', L = JOIN_LIMITS) => `-- People are talking at p_place: may the bot take a look there soon? The owner's row is locked, so asks at the same moment are counted one by one.
CREATE FUNCTION ${name}(p_bot uuid, p_gen integer, p_rev integer, p_place text, p_to jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE owner uuid;
BEGIN
  SELECT u.id INTO owner FROM ${table} a JOIN bots b ON b.id = a.bot_id JOIN users u ON u.id = a.user_id
   WHERE a.bot_id = p_bot AND a.version = p_gen AND a.status = 'ok' AND ${also}a.joins AND a.joins_rev = p_rev AND b.deleted_at IS NULL AND b.ready_at IS NOT NULL
     AND u.deleting_at IS NULL AND u.claude_signed_in AND u.login_expired_at IS NULL AND (u.limited_until IS NULL OR u.limited_until <= now())
   FOR NO KEY UPDATE OF u;
  IF NOT FOUND THEN RETURN false; END IF;
  IF EXISTS (SELECT 1 FROM join_looks WHERE bot_id = p_bot AND place = p_place
       AND (status IN ('queued', 'running') OR created_at > now() - interval '${L.placeMinutes} minutes' OR spoke_at > now() - interval '${L.afterReplyMinutes} minutes'))
    OR (SELECT count(*) FROM join_looks WHERE bot_id = p_bot AND created_at > now() - interval '1 hour') >= ${L.perBotHour}
    OR (SELECT count(*) FROM join_looks WHERE user_id = owner AND created_at > now() - interval '1 day') >= ${L.perOwnerDay}
    OR (SELECT count(*) FROM join_looks WHERE user_id = owner AND status = 'queued') >= ${L.waiting} THEN RETURN false; END IF;
  INSERT INTO join_looks (user_id, bot_id, gen, joins_rev, place, reply_to, due_at)
    VALUES (owner, p_bot, p_gen, p_rev, p_place, p_to || jsonb_build_object('botId', p_bot, 'userId', owner, 'gen', p_gen), now() + interval '${L.waitSeconds} seconds');
  RETURN true;
END
$f$;
`;

/** Migration 0031. */
export function joinsSql() {
  return `-- The owner's switch, like guests of 0030: off unless they turn it on, off again with another app or an unlink, and joins_rev counts every change of it.
ALTER TABLE bot_discord_apps ADD COLUMN joins boolean NOT NULL DEFAULT false, ADD COLUMN joins_rev integer NOT NULL DEFAULT 0;
CREATE FUNCTION joins_reset() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$
BEGIN
  IF NEW.app_id <> OLD.app_id OR NEW.status = 'disabled' OR OLD.status = 'disabled' THEN NEW.joins := false; END IF;
  NEW.joins_rev := OLD.joins_rev + (NEW.joins <> OLD.joins)::int;
  RETURN NEW;
END
$f$;
REVOKE ALL ON FUNCTION joins_reset() FROM PUBLIC;
CREATE TRIGGER joins_reset BEFORE UPDATE ON bot_discord_apps FOR EACH ROW EXECUTE FUNCTION joins_reset();

-- One look at one conversation. place: the channel or thread. spoke_at: when it said something there, or may have.
CREATE TABLE join_looks (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL,
  bot_id       uuid NOT NULL,
  gen          integer NOT NULL,
  joins_rev    integer NOT NULL,
  place        text NOT NULL,
  reply_to     jsonb NOT NULL,
  spoke_at     timestamptz,
  status       text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed', 'dropped')),
  claim_id     uuid,
  lease_until  timestamptz,
  due_at       timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (bot_id, user_id) REFERENCES bots (id, user_id) ON DELETE CASCADE
);
CREATE INDEX join_looks_bot_idx ON join_looks (bot_id, created_at);
CREATE INDEX join_looks_user_idx ON join_looks (user_id, created_at);
CREATE UNIQUE INDEX join_looks_one_running_idx ON join_looks (user_id) WHERE status = 'running';

-- p_on: joining in on its own. p_gen: the installation the owner was looking at.
CREATE FUNCTION discord_app_joins(p_user uuid, p_bot uuid, p_gen integer, p_on boolean) RETURNS integer LANGUAGE sql SECURITY DEFINER AS $f$
  WITH changed AS (
    UPDATE bot_discord_apps SET joins = p_on, updated_at = now()
     WHERE bot_id = p_bot AND user_id = p_user AND version = p_gen AND status <> 'disabled' RETURNING 1)
  SELECT count(*)::int FROM changed;
$f$;

${lookSql('discord_join_look', 'bot_discord_apps')}`;
}

/** Migration 0035: the same for a bot's own Slack app, with a switch of its own. */
export function slackJoinsSql() {
  return `-- The owner's switch, like guests of 0034: only while the bot answers in channels at all, and off again with it.
ALTER TABLE bot_slack_apps ADD COLUMN joins boolean NOT NULL DEFAULT false, ADD COLUMN joins_rev integer NOT NULL DEFAULT 0;
CREATE FUNCTION channel_joins_reset() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$
BEGIN
  IF NOT NEW.channels THEN NEW.joins := false; END IF;
  NEW.joins_rev := OLD.joins_rev + (NEW.joins <> OLD.joins)::int;
  RETURN NEW;
END
$f$;
REVOKE ALL ON FUNCTION channel_joins_reset() FROM PUBLIC;
-- After channels_reset: triggers go by name.
CREATE TRIGGER joins_reset BEFORE UPDATE ON bot_slack_apps FOR EACH ROW EXECUTE FUNCTION channel_joins_reset();

-- p_on: joining in on its own, only where channels are on. p_gen: the installation the owner was looking at.
CREATE FUNCTION slack_app_joins(p_user uuid, p_bot uuid, p_gen integer, p_on boolean) RETURNS integer LANGUAGE sql SECURITY DEFINER AS $f$
  WITH changed AS (
    UPDATE bot_slack_apps SET joins = p_on, updated_at = now()
     WHERE bot_id = p_bot AND user_id = p_user AND version = p_gen AND status <> 'disabled' AND (channels OR NOT p_on) RETURNING 1)
  SELECT count(*)::int FROM changed;
$f$;

${lookSql('slack_join_look', 'bot_slack_apps', 'a.channels AND ')}`;
}
