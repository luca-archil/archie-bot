// What other people asked a bot to remind them of, once, while its owner lets them (bots.guest_reminders, off by itself). Nothing here runs Claude: when
// one is due the worker posts its words, for the person who asked, where they asked (apps/worker/src/steps/guest-reminders.js). The owner's own
// reminders are triggers, a table of their own that nothing here reads.

/** perPerson, perBot: how many can wait at once. days: how far ahead. text: in characters. */
export const REMINDER_LIMITS = Object.freeze({ perPerson: 5, perBot: 20, days: 366, text: 500 });

/** For a query on guest_reminders r. The app it was asked through, unreplaced, and others let in without a break since. That over, the worker drops it, so on again doesn't bring it back. */
export const reminderApp = (service, on = '') => `EXISTS (SELECT 1 FROM bot_${service}_apps a WHERE a.bot_id = r.bot_id AND '${service}:' || a.app_id = r.reply_to->>'via' AND a.version = r.gen AND a.guests_rev = r.guests_rev AND a.guests${on})`;
export const REMINDER_STANDS = `(${reminderApp('discord')} OR ${reminderApp('slack', ' AND a.channels')})`;

const same = (service) => `a.bot_id = g.bot_id AND a.user_id = g.user_id AND '${service}:' || a.app_id = g.via AND a.version = g.gen AND a.guests_rev = g.guests_rev AND a.status = 'ok'`;

/** Migration 0045. */
export function guestRemindersSql() {
  return `-- May other people have this bot remind them of something? Only where they may talk to it at all.
ALTER TABLE bots ADD COLUMN guest_reminders boolean NOT NULL DEFAULT false;
-- This message has had its one reminder. Kept here, because the reminder itself goes once it is sent.
ALTER TABLE guest_messages ADD COLUMN reminded boolean NOT NULL DEFAULT false;

-- guest and reply_to: who asked, and where, as in the message they asked in (guest_messages). sent: it is being posted, or was, so it isn't posted again.
CREATE TABLE guest_reminders (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL,
  bot_id      uuid NOT NULL,
  gen         integer NOT NULL,
  guests_rev  integer NOT NULL,       -- as in the message: letting others in again doesn't bring it back
  message_id  uuid NOT NULL UNIQUE,   -- one message asks for one
  guest       text NOT NULL,
  reply_to    jsonb NOT NULL,
  words       text NOT NULL CHECK (char_length(words) BETWEEN 1 AND ${REMINDER_LIMITS.text}),
  due_at      timestamptz NOT NULL,
  sent        boolean NOT NULL DEFAULT false,
  claim_id    uuid,
  lease_until timestamptz,            -- not taken before then
  created_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (bot_id, user_id) REFERENCES bots (id, user_id) ON DELETE CASCADE
);
CREATE INDEX guest_reminders_bot_idx ON guest_reminders (bot_id, guest);
CREATE INDEX guest_reminders_due_idx ON guest_reminders (due_at);

-- Switched off, and what was waiting is gone, so on again starts with none.
CREATE FUNCTION guest_reminders_off() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$
BEGIN
  EXECUTE format('DELETE FROM %I.guest_reminders WHERE bot_id = $1', TG_TABLE_SCHEMA) USING NEW.id;
  RETURN NULL;
END
$f$;
REVOKE ALL ON FUNCTION guest_reminders_off() FROM PUBLIC;
CREATE TRIGGER guest_reminders_off AFTER UPDATE OF guest_reminders ON bots FOR EACH ROW WHEN (OLD.guest_reminders AND NOT NEW.guest_reminders) EXECUTE FUNCTION guest_reminders_off();

-- The one way to a new one: from a message of somebody else's that is being answered right now, for the person who wrote it, where they wrote it.
-- 'set', 'past', 'far' (over a year), 'yours_full', 'bot_full', or null: no such message, or the owner doesn't let others, through the installation it
-- came in by and without a break since. The app's row is held, so switching that off comes either before this or after it.
CREATE FUNCTION guest_reminder_set(p_message uuid, p_claim uuid, p_due timestamptz, p_words text) RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE g record;
BEGIN
  SELECT m.user_id, m.bot_id, m.gen, m.guests_rev, m.guest, m.reminded, m.reply_to->>'via' AS via, m.reply_to - 'answered' - 'follows' AS place INTO g FROM guest_messages m
    JOIN bots b ON b.id = m.bot_id AND b.user_id = m.user_id AND b.deleted_at IS NULL AND b.guest_reminders
    JOIN users u ON u.id = m.user_id AND u.deleting_at IS NULL
    WHERE m.id = p_message AND m.claim_id = p_claim AND m.status = 'running' AND m.lease_until > now() FOR NO KEY UPDATE OF m FOR SHARE OF b;
  IF NOT FOUND OR p_due IS NULL OR p_words IS NULL THEN RETURN NULL; END IF;
  IF g.via LIKE 'slack:%' THEN PERFORM 1 FROM bot_slack_apps a WHERE ${same('slack')} AND a.channels AND a.guests FOR SHARE;
  ELSE PERFORM 1 FROM bot_discord_apps a WHERE ${same('discord')} AND a.guests FOR SHARE; END IF;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF g.reminded THEN RETURN 'set'; END IF;
  IF p_due <= now() THEN RETURN 'past'; END IF;
  IF p_due > now() + interval '${REMINDER_LIMITS.days} days' THEN RETURN 'far'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('guest_reminders:' || g.bot_id::text, 0));
  IF (SELECT count(*) FROM guest_reminders r WHERE r.bot_id = g.bot_id AND r.guest = g.guest AND NOT r.sent) >= ${REMINDER_LIMITS.perPerson} THEN RETURN 'yours_full'; END IF;
  IF (SELECT count(*) FROM guest_reminders r WHERE r.bot_id = g.bot_id AND NOT r.sent) >= ${REMINDER_LIMITS.perBot} THEN RETURN 'bot_full'; END IF;
  INSERT INTO guest_reminders (user_id, bot_id, gen, guests_rev, message_id, guest, reply_to, words, due_at) VALUES (g.user_id, g.bot_id, g.gen, g.guests_rev, p_message, g.guest, g.place, p_words, p_due);
  UPDATE guest_messages SET reminded = true WHERE id = p_message;
  RETURN 'set';
END
$f$;

-- The rights runtime.js gives, for these two alone: the worker sends and cancels, the owner's page shows and cancels, the gateway has none.
DO $rights$
DECLARE s text := current_schema();
BEGIN
  EXECUTE format('GRANT SELECT, UPDATE, DELETE ON %I.guest_reminders TO archie_worker', s);
  EXECUTE format('GRANT SELECT, DELETE ON %I.guest_reminders TO archie_web', s);
  EXECUTE format('ALTER FUNCTION %I.guest_reminder_set(uuid, uuid, timestamptz, text) SET search_path = pg_catalog, %I, pg_temp', s, s);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.guest_reminder_set(uuid, uuid, timestamptz, text) FROM PUBLIC', s);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.guest_reminder_set(uuid, uuid, timestamptz, text) TO archie_worker', s);
END
$rights$;
`;
}
