// The other cards for what an owner asked for in chat: once the first is out, the same one goes to each other direct message of theirs, and the first answer counts
// (packages/db/src/asked-cards.js). The way createApprovals does it for a tool's request (packages/connectors/src/relay/approvals.js).
import { asksOfMail, canPractise, copyDue, DM_ORDER } from '@archie/db';

const PLACE = "'surface', d.surface, 'workspaceId', d.workspace_id";
/** A direct message of the owner's (owner_dms d), for the card step. */
export const DM = `jsonb_build_object(${PLACE}, 'externalUserId', d.external_user_id, 'channelId', d.channel_id, 'app', d.app, 'verif', d.verif)`;
/** What a card about asked_changes a is made from (askedCard). */
export const CARD_OF = `a.id, a.bot_id, a.says, a.suggests, ${canPractise('a.changes')} AS practice, jsonb_path_query_array(a.changes, '$.add[*].spec.to') || jsonb_path_query_array(a.changes, '$.cancel[*].spec.to') AS places,
      (SELECT name FROM bots WHERE id = a.bot_id) AS bot`;
/** A suggestion (a) whose owner has suggestions off by now: its card says so. */
const OFF = '(a.suggests IS NOT NULL AND NOT EXISTS (SELECT 1 FROM suggestions g WHERE g.user_id = a.user_id AND g.enabled))';
/** What may say something of their mail (asksOfMail) stays in the direct message where a card of it may be: a and d as above. */
export const STAYS = `(NOT ${asksOfMail('a.changes')} OR NOT EXISTS (SELECT 1 FROM asked_cards c WHERE c.asked_id = a.id AND c.showing <> '[]' AND NOT (c.surface = d.surface AND c.workspace_id = d.workspace_id AND c.dm = d.verif)))`;
/** That change can still be answered: last, by the clock. */
export const OPEN = `a.status = 'pending' AND a.expires_at > clock_timestamp() AND EXISTS (SELECT 1 FROM users u WHERE u.id = a.user_id AND u.deleting_at IS NULL)
      AND EXISTS (SELECT 1 FROM bots b WHERE b.id = a.bot_id AND b.deleted_at IS NULL)`;

/** @param {{ query: Function }} db */
export function createAskedCards(db) {
  const rows = async (sql, params = []) => (await db.query(sql, params)).rows;
  const at = (to) => [to.surface, to.workspaceId];
  const less = (gone) => `(SELECT coalesce(jsonb_agg(s), '[]') FROM jsonb_array_elements(c.showing) s WHERE NOT (${gone}))`;
  /** How a try is named in showing: of another card, or of the first. */
  const name = (c) => (c.copy ? { try: c.try } : { first: c.try });
  return {
    /**
     * For the first card, in the transaction that says it may go (tx) and right before it does: writes down where. From then on it may show there, whatever becomes of the answer. False: it may
     * not go after all. Its owner is locked before the change, as everywhere.
     */
    async begin(c, to, tx) {
      const { rows: [a] } = await tx.query('SELECT user_id FROM asked_changes WHERE id = $1', [c.id]);
      if (!a || !(await tx.query('SELECT 1 FROM users WHERE id = $1 AND deleting_at IS NULL FOR KEY SHARE', [a.user_id])).rows.length) return false;
      return (await tx.query(`WITH a AS (SELECT a.id, a.user_id, a.changes FROM asked_changes a WHERE a.id = $1 AND a.card_tries = $2 AND a.card_ref IS NULL AND ${OPEN} FOR NO KEY UPDATE)
        INSERT INTO asked_cards AS c (asked_id, user_id, surface, workspace_id, actor, dm, tries, after, showing)
          SELECT a.id, a.user_id, d.surface, d.workspace_id, d.external_user_id, d.verif, 0, now(), jsonb_build_array(jsonb_build_object(${PLACE}, 'actor', d.external_user_id, 'channelId', d.channel_id, 'first', $2::int))
          FROM a JOIN owner_dms d ON d.user_id = a.user_id AND d.surface = $3 AND d.workspace_id = $4 AND d.external_user_id = $5 AND d.channel_id = $6 AND d.app = $7 AND d.verif = $8 WHERE ${STAYS}
        ON CONFLICT (asked_id, surface, workspace_id) DO UPDATE SET actor = excluded.actor, dm = excluded.dm,
          showing = CASE WHEN c.showing @> jsonb_build_array(jsonb_build_object('first', $2::int)) THEN c.showing ELSE c.showing || excluded.showing END RETURNING 1`,
      [c.id, c.try, ...at(to), to.externalUserId, to.channelId, to.app, to.verif])).rows.length > 0;
    },
    /** A card is out: this is the one, before it counts. Also when a later try has taken over: then it is closed with the others. */
    known: (c, to, ref) => rows(`UPDATE asked_cards c SET showing = (SELECT coalesce(jsonb_agg(CASE WHEN s @> $2::jsonb AND NOT s ? 'messageId' THEN s || jsonb_build_object('messageId', $3::jsonb->>'messageId', 'ref', $3::jsonb) ELSE s END), '[]')
        FROM jsonb_array_elements(c.showing) s) WHERE asked_id = $1 AND showing @> jsonb_build_array($2::jsonb)`, [c.id, JSON.stringify({ ...name(c), surface: to.surface, workspaceId: to.workspaceId }), JSON.stringify(ref)]),
    /** The next one to send, with its one place (to). Nothing for a change that may say something of their mail. quiet: as for takeCopy. */
    async take(quiet = null) {
      const [r] = await rows(`WITH next AS (SELECT a.id, a.user_id, d.surface, d.workspace_id, d.external_user_id, d.verif,
            jsonb_build_object(${PLACE}, 'actor', d.external_user_id, 'channelId', d.channel_id) AS place FROM asked_changes a JOIN owner_dms d ON d.user_id = a.user_id
          LEFT JOIN asked_cards c ON c.asked_id = a.id AND c.surface = d.surface AND c.workspace_id = d.workspace_id
          WHERE ${OPEN} AND a.card_ref IS NOT NULL AND NOT (d.surface = a.card_surface AND d.workspace_id = a.card_workspace) AND NOT ${asksOfMail('a.changes')} AND ${copyDue('a', '$1')}
            AND (c.asked_id IS NULL OR c.ref IS NULL AND c.after <= now() AND c.tries < 5)
          ORDER BY a.created_at, ${DM_ORDER} LIMIT 1),
        taken AS (INSERT INTO asked_cards AS c (asked_id, user_id, surface, workspace_id, actor, dm, after, showing)
            SELECT id, user_id, surface, workspace_id, external_user_id, verif, now() + interval '1 minute', jsonb_build_array(place || '{"try": 1}') FROM next
          ON CONFLICT (asked_id, surface, workspace_id) DO UPDATE SET actor = excluded.actor, dm = excluded.dm, tries = c.tries + 1, after = excluded.after,
            showing = c.showing || jsonb_build_array((excluded.showing->0) || jsonb_build_object('try', c.tries + 1))
            WHERE c.ref IS NULL AND c.after <= now() RETURNING *)
        SELECT ${CARD_OF}, taken.tries AS try, ${DM} AS "to" FROM taken JOIN asked_changes a ON a.id = taken.asked_id
          JOIN owner_dms d ON d.user_id = a.user_id AND d.surface = taken.surface AND d.workspace_id = taken.workspace_id AND d.verif = taken.dm`, [quiet]);
      return r ? { ...r, to: [r.to], copy: true } : null;
    },
    /** Can it still be answered, is this the latest try, and is it still that direct message of theirs? */
    toSend: async (c, to, tx = db) => (await tx.query(`SELECT 1 FROM asked_changes a JOIN asked_cards c ON c.asked_id = a.id AND c.surface = $3 AND c.workspace_id = $4 AND c.tries = $2 AND c.ref IS NULL
        JOIN owner_dms d ON d.user_id = a.user_id AND d.surface = $3 AND d.workspace_id = $4 AND d.external_user_id = $5 AND d.channel_id = $6 AND d.app = $7 AND d.verif = $8 AND d.verif = c.dm
      WHERE a.id = $1 AND ${OPEN}`, [c.id, c.try, ...at(to), to.externalUserId, to.channelId, to.app, to.verif])).rows.length > 0,
    /** It is out. Also when the change was answered meanwhile: then toClose says on it how. False: nobody will, so whoever sent it has to end it. */
    sent: async (c, to, ref) => (await rows(`UPDATE asked_cards SET ref = $5
      WHERE asked_id = $1 AND surface = $3 AND workspace_id = $4 AND tries = $2 AND ref IS NULL AND dm = $6 RETURNING 1`, [c.id, c.try, ...at(to), JSON.stringify(ref), to.verif])).length > 0,
    /** Nothing shows of that try: it was never posted, or is off again. Not when it is written down there after all: then toClose has it. */
    off: (c, to) => rows(`UPDATE asked_cards c SET showing = ${less("s @> $2::jsonb AND NOT s ? 'messageId'")} WHERE asked_id = $1 AND showing @> jsonb_build_array($2::jsonb)`,
      [c.id, JSON.stringify({ ...name(c), surface: to.surface, workspaceId: to.workspaceId })]),
    /**
     * Cards that still show buttons though the change is over: the one that counts (at: null), the others, and each that is known to show
     * though it is neither (the change is gone, or a later try took its place). places: the services there are now. A card in one that isn't there waits for it.
     */
    toClose: (places) => rows(`(SELECT a.id, a.status, a.says, a.suggests, ${OFF} AS stopped, b.name AS bot, a.card_surface AS surface, NULL AS at, a.card_ref AS ref FROM asked_changes a JOIN bots b ON b.id = a.bot_id
          WHERE a.status <> 'pending' AND a.card_ref IS NOT NULL AND a.card_closed_at IS NULL AND NOT EXISTS (SELECT 1 FROM asked_cards c WHERE c.asked_id = a.id AND (c.close_after > now() OR a.card_surface <> ALL ($1))
            AND c.showing @> jsonb_build_array(jsonb_build_object('surface', a.card_surface, 'workspaceId', a.card_workspace, 'messageId', a.card_ref->>'messageId'))) ORDER BY a.created_at LIMIT 20)
        UNION ALL (SELECT a.id, a.status, a.says, a.suggests, ${OFF}, b.name, c.surface, c.workspace_id, c.ref FROM asked_cards c JOIN asked_changes a ON a.id = c.asked_id JOIN bots b ON b.id = a.bot_id
          WHERE a.status <> 'pending' AND c.ref IS NOT NULL AND c.closed_at IS NULL AND c.surface = ANY ($1) AND c.close_after <= now() ORDER BY c.close_after LIMIT 20)
        UNION ALL (SELECT c.asked_id, coalesce(a.status, 'gone'), coalesce(a.says, ''), a.suggests, ${OFF}, b.name, s->>'surface', s->>'workspaceId', s->'ref' FROM asked_cards c CROSS JOIN jsonb_array_elements(c.showing) s
          LEFT JOIN asked_changes a ON a.id = c.asked_id LEFT JOIN bots b ON b.id = a.bot_id
          WHERE s ? 'ref' AND s->>'surface' = ANY ($1) AND c.close_after <= now() AND (a.id IS NULL OR a.status <> 'pending'
            AND (s->>'surface', s->>'workspaceId', s->>'messageId') IS DISTINCT FROM (a.card_surface, a.card_workspace, a.card_ref->>'messageId')
            AND NOT EXISTS (SELECT 1 FROM asked_cards o WHERE o.asked_id = c.asked_id AND o.surface = s->>'surface' AND o.workspace_id = s->>'workspaceId' AND o.ref->>'messageId' = s->>'messageId')) ORDER BY c.close_after LIMIT 20)`, [places]),
    /** Taking it off failed: later again, and the longer it lasts the less often (a quarter of its age, at most 6 hours), so that none keeps the others waiting. */
    later: ({ id, ref }) => rows(`UPDATE asked_cards SET close_after = now() + least(greatest((now() - created_at) / 4, interval '10 seconds'), interval '6 hours')
      WHERE asked_id = $1 AND showing @> jsonb_build_array(jsonb_build_object('messageId', $2::text))`, [id, String(ref?.messageId)]),
    /** It is off, or its message is gone. By the message: a card that was answered is the one that counts by then, and its place still stands with the others. */
    closed: ({ id, surface, at: workspace, ref }) => {
      const gone = (place, message) => less(`s @> jsonb_build_object('surface', $2::text, 'workspaceId', ${place}, 'messageId', ${message})`);
      return workspace === null ? rows(`WITH a AS (UPDATE asked_changes SET card_closed_at = now() WHERE id = $1 RETURNING id, card_workspace, card_ref)
          UPDATE asked_cards c SET showing = ${gone('a.card_workspace', "a.card_ref->>'messageId'")} FROM a WHERE c.asked_id = a.id AND $2::text IS NOT NULL`, [id, surface])
        : rows(`UPDATE asked_cards c SET closed_at = CASE WHEN c.surface = $2 AND c.workspace_id = $3 AND c.ref->>'messageId' = $4 THEN now() ELSE c.closed_at END, showing = ${gone('$3::text', '$4::text')}
          WHERE c.asked_id = $1`, [id, surface, workspace, String(ref.messageId)]);
    },
    /** Where nothing shows any more. Of an account that is gone, one that nobody can find (no ref) is kept for a week. One that is known stays until it is off, or somebody looked and cleared it by hand (0091's down file says how). */
    sweep: () => rows("DELETE FROM asked_cards c WHERE (c.showing = '[]' OR c.user_id IS NULL AND c.created_at < now() - interval '7 days' AND NOT jsonb_path_exists(c.showing, '$[*].ref')) AND NOT EXISTS (SELECT 1 FROM asked_changes a WHERE a.id = c.asked_id)"),
  };
}
