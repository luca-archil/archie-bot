// Other people talking to a bot with its own Discord app, in a server, when its owner switched that on. What they write is kept apart from the
// owner's runs: a table of its own, for about a day. The gateway has no right on it. It can only ask for one message to be taken in, and the
// database decides (the switch, the installation, the owner's sign-in and the limits), so nothing the gateway says gets past the limits.

/** How much others may ask of one owner's Claude. In the routine below, which is the only way in; since migration 0036 these are the limits of the level "normal" (levels.js). */
export const GUEST_LIMITS = Object.freeze({ perPerson: 5, perPersonMinutes: 10, perBotHour: 30, perOwnerDay: 100, waiting: 5, text: 2000 });

/** The one way in for a message to a bot's own app on one service. The limits count all of an owner's bots and both services together. */
const admitSql = (name, table, also = '') => `-- p_rev: guests_rev when the sender was let in. Switched off since then, and on again too, the message is not taken in.
-- Takes one message in, or not: then nobody is told why. The owner's row is locked, so messages at the same moment are counted one by one.
CREATE FUNCTION ${name}(p_bot uuid, p_gen integer, p_rev integer, p_key text, p_guest text, p_to jsonb, p_text text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE owner uuid;
BEGIN
  SELECT u.id INTO owner FROM ${table} a JOIN bots b ON b.id = a.bot_id JOIN users u ON u.id = a.user_id
   WHERE a.bot_id = p_bot AND a.version = p_gen AND a.status = 'ok' AND ${also}a.guests AND a.guests_rev = p_rev AND b.deleted_at IS NULL AND b.ready_at IS NOT NULL
     AND u.deleting_at IS NULL AND u.claude_signed_in AND u.login_expired_at IS NULL AND (u.limited_until IS NULL OR u.limited_until <= now())
   FOR NO KEY UPDATE OF u;
  IF NOT FOUND THEN RETURN false; END IF;
  IF (SELECT count(*) FROM guest_messages WHERE bot_id = p_bot AND guest = p_guest AND created_at > now() - interval '${GUEST_LIMITS.perPersonMinutes} minutes') >= ${GUEST_LIMITS.perPerson}
    OR (SELECT count(*) FROM guest_messages WHERE bot_id = p_bot AND created_at > now() - interval '1 hour') >= ${GUEST_LIMITS.perBotHour}
    OR (SELECT count(*) FROM guest_messages WHERE user_id = owner AND created_at > now() - interval '1 day') >= ${GUEST_LIMITS.perOwnerDay}
    OR (SELECT count(*) FROM guest_messages WHERE user_id = owner AND status = 'queued') >= ${GUEST_LIMITS.waiting} THEN RETURN false; END IF;
  INSERT INTO guest_messages (user_id, bot_id, gen, guests_rev, dedupe_key, guest, reply_to, text)
    VALUES (owner, p_bot, p_gen, p_rev, p_key, p_guest, p_to || jsonb_build_object('botId', p_bot, 'userId', owner, 'gen', p_gen), left(p_text, ${GUEST_LIMITS.text}))
    ON CONFLICT (dedupe_key) DO NOTHING;
  RETURN FOUND;
END
$f$;
`;

/** Migration 0030. */
export function guestsSql() {
  const L = GUEST_LIMITS;
  return `-- The owner's switch. Off unless they turn it on, and off again with another app or an unlink, whichever routine does that.
-- guests_rev counts every change of it: a message belongs to the time the switch was on when it came in, and off and on again doesn't bring it back.
ALTER TABLE bot_discord_apps ADD COLUMN guests boolean NOT NULL DEFAULT false, ADD COLUMN guests_rev integer NOT NULL DEFAULT 0;
CREATE FUNCTION guests_reset() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$
BEGIN
  IF NEW.app_id <> OLD.app_id OR NEW.status = 'disabled' OR OLD.status = 'disabled' THEN NEW.guests := false; END IF;
  NEW.guests_rev := OLD.guests_rev + (NEW.guests <> OLD.guests)::int;
  RETURN NEW;
END
$f$;
REVOKE ALL ON FUNCTION guests_reset() FROM PUBLIC;
CREATE TRIGGER guests_reset BEFORE UPDATE ON bot_discord_apps FOR EACH ROW EXECUTE FUNCTION guests_reset();

CREATE TABLE guest_messages (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL,
  bot_id       uuid NOT NULL,
  gen          integer NOT NULL,
  guests_rev   integer NOT NULL,
  dedupe_key   text NOT NULL UNIQUE,
  guest        text NOT NULL,
  reply_to     jsonb NOT NULL,
  text         text NOT NULL CHECK (char_length(text) BETWEEN 1 AND ${L.text}),
  answer       text,
  status       text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed', 'dropped')),
  claim_id     uuid,
  lease_until  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (bot_id, user_id) REFERENCES bots (id, user_id) ON DELETE CASCADE
);
CREATE INDEX guest_messages_bot_idx ON guest_messages (bot_id, created_at);
CREATE INDEX guest_messages_user_idx ON guest_messages (user_id, created_at);
-- One at a time for each owner: others never take more of their Claude or machine than that.
CREATE UNIQUE INDEX guest_messages_one_running_idx ON guest_messages (user_id) WHERE status = 'running';

-- p_gen: the installation the owner was looking at. Another one has replaced it, and nothing changes.
CREATE FUNCTION discord_app_guests(p_user uuid, p_bot uuid, p_gen integer, p_on boolean) RETURNS integer LANGUAGE sql SECURITY DEFINER AS $f$
  WITH changed AS (
    UPDATE bot_discord_apps SET guests = p_on, updated_at = now()
     WHERE bot_id = p_bot AND user_id = p_user AND version = p_gen AND status <> 'disabled' RETURNING 1)
  SELECT count(*)::int FROM changed;
$f$;

${admitSql('discord_guest_admit', 'bot_discord_apps')}`;
}

/** Migration 0034: the same for a bot's own Slack app, in the channels its owner lets it answer in. guest_messages and the limits are those of 0030. */
export function slackGuestsSql() {
  return `-- The owner's switch, only while the bot answers in channels at all (bot_slack_apps.channels): that off, and this is off too, and stays off.
-- The trigger runs after channels_reset (triggers go by name), so another app, another workspace and an unlink count as well.
ALTER TABLE bot_slack_apps ADD COLUMN guests boolean NOT NULL DEFAULT false, ADD COLUMN guests_rev integer NOT NULL DEFAULT 0;
CREATE FUNCTION channel_guests_reset() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$
BEGIN
  IF NOT NEW.channels THEN NEW.guests := false; END IF;
  NEW.guests_rev := OLD.guests_rev + (NEW.guests <> OLD.guests)::int;
  RETURN NEW;
END
$f$;
REVOKE ALL ON FUNCTION channel_guests_reset() FROM PUBLIC;
CREATE TRIGGER guests_reset BEFORE UPDATE ON bot_slack_apps FOR EACH ROW EXECUTE FUNCTION channel_guests_reset();

-- p_gen: the installation the owner was looking at. On only where channels are on.
CREATE FUNCTION slack_app_guests(p_user uuid, p_bot uuid, p_gen integer, p_on boolean) RETURNS integer LANGUAGE sql SECURITY DEFINER AS $f$
  WITH changed AS (
    UPDATE bot_slack_apps SET guests = p_on, updated_at = now()
     WHERE bot_id = p_bot AND user_id = p_user AND version = p_gen AND status <> 'disabled' AND (channels OR NOT p_on) RETURNING 1)
  SELECT count(*)::int FROM changed;
$f$;

${admitSql('slack_guest_admit', 'bot_slack_apps', 'a.channels AND ')}`;
}
