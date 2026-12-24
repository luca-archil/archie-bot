// Why a bot has been quiet, for its owner: when it looked at a conversation or heard from others and what came of it, which limits it is at, and
// how the owner's Claude sign-in and plan stand. Times and fixed words only. The page has no right on join_looks and guest_messages, where
// other people's messages and places are, and the routine below gives out none of that.
import { GUEST_LEVELS, JOIN_LEVELS } from './levels.js';

/** What the worker may note about a look or a message that came to nothing (`why`). Without a note it just failed, or was dropped. */
export const WHY = Object.freeze(['usage_limit', 'signed_out', 'busy', 'held_back', 'unread']);
const REASONS = { usage_limit: 'usage_limit', login_expired: 'signed_out', login_unreadable: 'signed_out', login_not_renewed: 'signed_out', throttled: 'busy', copies_instructions: 'held_back' };
/** The note for a reason of provisioner.guestReply, or null. */
export const whyOf = (reason) => (Object.hasOwn(REASONS, reason) ? REASONS[reason] : null);

const SHOWN = 10; // the newest looks and messages
const columnSql = (table) => `ALTER TABLE ${table} ADD COLUMN why text CHECK (why IN (${WHY.map((w) => `'${w}'`).join(', ')}));\n`;
const limits = (levels, lane, keys) => Object.entries(levels).map(([name, l]) => `('${lane}', '${name}', ${keys.map((k) => (k ? l[k] : 'NULL::int')).join(', ')})`).join(', ');

/** Migration 0037. */
export function quietSql() {
  return `-- Why a look or a message from somebody else came to nothing: one of a few fixed words, never what anybody wrote.
${columnSql('join_looks')}${columnSql('guest_messages')}
-- Why the owner's bot has been quiet; null for a bot that isn't theirs. Never a text, a place or a person. reached: the limits it is at now, and
-- until when, counted as the ways in of 0036 count.
CREATE FUNCTION bot_quiet(p_user uuid, p_bot uuid) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER AS $f$
  WITH app AS (
    SELECT 'discord' AS service, status = 'ok' AS works, joins, guests, joins_level, guests_level FROM bot_discord_apps
     WHERE bot_id = p_bot AND user_id = p_user AND status <> 'disabled'
    UNION ALL SELECT 'slack', status = 'ok', channels AND joins, channels AND guests, joins_level, guests_level FROM bot_slack_apps
     WHERE bot_id = p_bot AND user_id = p_user AND status <> 'disabled'),
  heard AS (
    SELECT 'joins' AS lane, bot_id, created_at, status, why, spoke_at, NULL::text AS guest, reply_to->>'via' LIKE 'slack:%' AS slack FROM join_looks WHERE user_id = p_user AND created_at > now() - interval '1 day'
    UNION ALL SELECT 'guests', bot_id, created_at, status, why, NULL, guest, reply_to->>'via' LIKE 'slack:%' FROM guest_messages WHERE user_id = p_user AND created_at > now() - interval '1 day'),
  allowed AS (
    SELECT a.service, l.* FROM app a JOIN (VALUES ${limits(JOIN_LEVELS, 'joins', ['perBotHour', 'perOwnerDay', 'afterReplyMinutes', null])},
      ${limits(GUEST_LEVELS, 'guests', ['perBotHour', 'perOwnerDay', null, 'perPerson'])})
      AS l(lane, level, per_bot_hour, per_owner_day, after_reply_minutes, per_person)
      ON (l.lane = 'joins' AND a.joins AND l.level = a.joins_level) OR (l.lane = 'guests' AND a.guests AND l.level = a.guests_level)),
  reached AS (
    SELECT service, lane, 'hour' AS span, (SELECT h.created_at + interval '1 hour' FROM heard h WHERE h.lane = l.lane AND h.bot_id = p_bot
      AND h.created_at > now() - interval '1 hour' ORDER BY h.created_at DESC OFFSET l.per_bot_hour - 1 LIMIT 1) AS until FROM allowed l
    UNION ALL SELECT service, lane, 'day', (SELECT h.created_at + interval '1 day' FROM heard h WHERE h.lane = l.lane
      AND h.created_at > now() - interval '1 day' ORDER BY h.created_at DESC OFFSET l.per_owner_day - 1 LIMIT 1) FROM allowed l
    UNION ALL SELECT service, lane, 'spoke', (SELECT max(h.spoke_at) + l.after_reply_minutes * interval '1 minute' FROM heard h
      WHERE h.lane = 'joins' AND h.bot_id = p_bot AND coalesce(h.slack, false) = (l.service = 'slack')) FROM allowed l WHERE lane = 'joins'
    UNION ALL SELECT service, lane, 'person', (SELECT min(p.until) FROM (SELECT h.created_at + interval '${GUEST_LEVELS.normal.perPersonMinutes} minutes' AS until,
        row_number() OVER (PARTITION BY h.guest ORDER BY h.created_at DESC) AS nth FROM heard h
        WHERE h.lane = 'guests' AND h.bot_id = p_bot AND h.created_at > now() - interval '${GUEST_LEVELS.normal.perPersonMinutes} minutes') p WHERE p.nth = l.per_person)
      FROM allowed l WHERE lane = 'guests')
  SELECT jsonb_build_object(
    'claude', jsonb_build_object('signedIn', u.claude_signed_in, 'expiredAt', u.login_expired_at, 'limitedUntil', CASE WHEN u.limited_until > now() THEN u.limited_until END),
    'apps', (SELECT coalesce(jsonb_agg(jsonb_build_object('service', service, 'works', works, 'joins', joins, 'guests', guests) ORDER BY service), '[]') FROM app),
    'reached', (SELECT coalesce(jsonb_agg(jsonb_build_object('service', service, 'lane', lane, 'span', span, 'until', until) ORDER BY until DESC, service, lane, span), '[]') FROM reached WHERE until > now()),
    'lookedAt', (SELECT max(created_at) FROM heard WHERE bot_id = p_bot AND lane = 'joins' AND (status IN ('done', 'failed') OR why = 'unread')),
    'last', (SELECT coalesce(jsonb_agg(jsonb_build_object('at', created_at, 'lane', lane, 'what', what) ORDER BY created_at DESC), '[]') FROM (
      SELECT created_at, lane, CASE WHEN status = 'done' AND lane = 'joins' AND spoke_at IS NULL THEN 'silent' WHEN status = 'done' THEN 'spoke' ELSE coalesce(why, status) END AS what
        FROM heard WHERE bot_id = p_bot AND status IN ('done', 'failed', 'dropped') ORDER BY created_at DESC LIMIT ${SHOWN}) newest))
    FROM bots b JOIN users u ON u.id = b.user_id WHERE b.id = p_bot AND b.user_id = p_user AND b.deleted_at IS NULL;
$f$;
`;
}
