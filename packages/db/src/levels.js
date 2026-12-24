// How much a bot with its own app does of what its owner switched on (joins.js, guests.js), chosen for each app. The switches stay as they are:
// a choice lets nobody in and starts nothing. "normal" is what the bot did before there was a choice, and the last one is as far as it goes.
import { GUEST_LIMITS } from './guests.js';
import { JOIN_LIMITS } from './joins.js';

/** Joining in on its own: looks at a conversation. The worker words its rules to match (packages/provision/src/guest.js). */
export const JOIN_LEVELS = Object.freeze({
  quiet: Object.freeze({ ...JOIN_LIMITS, placeMinutes: 10, afterReplyMinutes: 30, perBotHour: 6, perOwnerDay: 30 }),
  normal: JOIN_LIMITS,
  chatty: Object.freeze({ ...JOIN_LIMITS, placeMinutes: 1, afterReplyMinutes: 3, perBotHour: 30, perOwnerDay: 120 }),
});
/** Others talking to it: messages taken in. */
export const GUEST_LEVELS = Object.freeze({
  less: Object.freeze({ ...GUEST_LIMITS, perPerson: 2, perBotHour: 10, perOwnerDay: 30 }),
  normal: GUEST_LIMITS,
  more: Object.freeze({ ...GUEST_LIMITS, perPerson: 10, perBotHour: 60, perOwnerDay: 200 }),
});
/** The choices for each permission that has them. */
export const LEVELS = Object.freeze({ joins: JOIN_LEVELS, guests: GUEST_LEVELS });

const names = (levels) => Object.keys(levels).map((name) => `'${name}'`).join(', ');
const values = (levels, keys) => Object.entries(levels).map(([name, l]) => `('${name}', ${keys.map((k) => l[k]).join(', ')})`).join(', ');

const columnsSql = (table) => `ALTER TABLE ${table}
  ADD COLUMN joins_level text NOT NULL DEFAULT 'normal' CHECK (joins_level IN (${names(JOIN_LEVELS)})),
  ADD COLUMN guests_level text NOT NULL DEFAULT 'normal' CHECK (guests_level IN (${names(GUEST_LEVELS)}));
`;

const chooseSql = (name, table) => `CREATE FUNCTION ${name}(p_user uuid, p_bot uuid, p_gen integer, p_permission text, p_level text) RETURNS integer LANGUAGE sql SECURITY DEFINER AS $f$
  WITH changed AS (
    UPDATE ${table} SET joins_level = CASE p_permission WHEN 'joins' THEN p_level ELSE joins_level END,
        guests_level = CASE p_permission WHEN 'guests' THEN p_level ELSE guests_level END, updated_at = now()
     WHERE bot_id = p_bot AND user_id = p_user AND version = p_gen AND status <> 'disabled' AND p_permission IN ('joins', 'guests') RETURNING 1)
  SELECT count(*)::int FROM changed;
$f$;
`;

/** As lookSql of joins.js, with the limits of the bot's own level. */
const lookSql = (name, table, also = '') => `CREATE OR REPLACE FUNCTION ${name}(p_bot uuid, p_gen integer, p_rev integer, p_place text, p_to jsonb) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE owner uuid; chosen text; l record;
BEGIN
  SELECT u.id, a.joins_level INTO owner, chosen FROM ${table} a JOIN bots b ON b.id = a.bot_id JOIN users u ON u.id = a.user_id
   WHERE a.bot_id = p_bot AND a.version = p_gen AND a.status = 'ok' AND ${also}a.joins AND a.joins_rev = p_rev AND b.deleted_at IS NULL AND b.ready_at IS NOT NULL
     AND u.deleting_at IS NULL AND u.claude_signed_in AND u.login_expired_at IS NULL AND (u.limited_until IS NULL OR u.limited_until <= now())
   FOR NO KEY UPDATE OF u;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO l FROM (VALUES ${values(JOIN_LEVELS, ['placeMinutes', 'afterReplyMinutes', 'perBotHour', 'perOwnerDay'])})
    AS v(level, place_minutes, after_reply_minutes, per_bot_hour, per_owner_day) WHERE v.level = chosen;
  IF NOT FOUND THEN RETURN false; END IF;
  IF EXISTS (SELECT 1 FROM join_looks WHERE bot_id = p_bot AND place = p_place
       AND (status IN ('queued', 'running') OR created_at > now() - l.place_minutes * interval '1 minute' OR spoke_at > now() - l.after_reply_minutes * interval '1 minute'))
    OR (SELECT count(*) FROM join_looks WHERE bot_id = p_bot AND created_at > now() - interval '1 hour') >= l.per_bot_hour
    OR (SELECT count(*) FROM join_looks WHERE user_id = owner AND created_at > now() - interval '1 day') >= l.per_owner_day
    OR (SELECT count(*) FROM join_looks WHERE user_id = owner AND status = 'queued') >= ${JOIN_LIMITS.waiting} THEN RETURN false; END IF;
  INSERT INTO join_looks (user_id, bot_id, gen, joins_rev, place, reply_to, due_at)
    VALUES (owner, p_bot, p_gen, p_rev, p_place, p_to || jsonb_build_object('botId', p_bot, 'userId', owner, 'gen', p_gen), now() + interval '${JOIN_LIMITS.waitSeconds} seconds');
  RETURN true;
END
$f$;
`;

/** As admitSql of guests.js, with the limits of the bot's own level. */
const admitSql = (name, table, also = '') => `CREATE OR REPLACE FUNCTION ${name}(p_bot uuid, p_gen integer, p_rev integer, p_key text, p_guest text, p_to jsonb, p_text text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER AS $f$
DECLARE owner uuid; chosen text; l record;
BEGIN
  SELECT u.id, a.guests_level INTO owner, chosen FROM ${table} a JOIN bots b ON b.id = a.bot_id JOIN users u ON u.id = a.user_id
   WHERE a.bot_id = p_bot AND a.version = p_gen AND a.status = 'ok' AND ${also}a.guests AND a.guests_rev = p_rev AND b.deleted_at IS NULL AND b.ready_at IS NOT NULL
     AND u.deleting_at IS NULL AND u.claude_signed_in AND u.login_expired_at IS NULL AND (u.limited_until IS NULL OR u.limited_until <= now())
   FOR NO KEY UPDATE OF u;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO l FROM (VALUES ${values(GUEST_LEVELS, ['perPerson', 'perBotHour', 'perOwnerDay'])}) AS v(level, per_person, per_bot_hour, per_owner_day) WHERE v.level = chosen;
  IF NOT FOUND THEN RETURN false; END IF;
  IF (SELECT count(*) FROM guest_messages WHERE bot_id = p_bot AND guest = p_guest AND created_at > now() - interval '${GUEST_LIMITS.perPersonMinutes} minutes') >= l.per_person
    OR (SELECT count(*) FROM guest_messages WHERE bot_id = p_bot AND created_at > now() - interval '1 hour') >= l.per_bot_hour
    OR (SELECT count(*) FROM guest_messages WHERE user_id = owner AND created_at > now() - interval '1 day') >= l.per_owner_day
    OR (SELECT count(*) FROM guest_messages WHERE user_id = owner AND status = 'queued') >= ${GUEST_LIMITS.waiting} THEN RETURN false; END IF;
  INSERT INTO guest_messages (user_id, bot_id, gen, guests_rev, dedupe_key, guest, reply_to, text)
    VALUES (owner, p_bot, p_gen, p_rev, p_key, p_guest, p_to || jsonb_build_object('botId', p_bot, 'userId', owner, 'gen', p_gen), left(p_text, ${GUEST_LIMITS.text}))
    ON CONFLICT (dedupe_key) DO NOTHING;
  RETURN FOUND;
END
$f$;
`;

/** Migration 0036. */
export function levelsSql() {
  return `-- How chatty joining in is, and how much others may ask of the bot. Every bot starts at what it did before.
${columnsSql('bot_discord_apps')}${columnsSql('bot_slack_apps')}
-- p_permission: which of the two. p_gen: the installation the owner was looking at. The switches and their counts are not touched.
${chooseSql('discord_app_level', 'bot_discord_apps')}${chooseSql('slack_app_level', 'bot_slack_apps')}
-- The same ways in as before (0030, 0031, 0034, 0035), with the limits of the level the owner chose for this bot. What is counted stays the same:
-- a bot's hour in every service together, and the day over all of an owner's bots.
${lookSql('discord_join_look', 'bot_discord_apps')}${lookSql('slack_join_look', 'bot_slack_apps', 'a.channels AND ')}${admitSql('discord_guest_admit', 'bot_discord_apps')}${admitSql('slack_guest_admit', 'bot_slack_apps', 'a.channels AND ')}`;
}
