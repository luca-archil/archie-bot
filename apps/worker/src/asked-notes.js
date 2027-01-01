// What an owner asked for in a channel, shown to them alone there as well (packages/db/src/asked-notes.js, notes.js): once its card is out in a direct message of theirs, and never what
// may say something of their mail.
import { asksOfMail, IN_CHANNEL, unsureSql } from '@archie/db';
import { askedAside, askedSee } from '@archie/triggers';
import { CARD_OF, OPEN } from './asked-cards.js';

const ASKED = `FROM asked_changes a JOIN runs r ON r.id = a.run_id AND r.user_id = a.user_id AND r.trigger_kind = 'message'
    WHERE ${OPEN} AND a.card_ref IS NOT NULL AND NOT ${asksOfMail('a.changes')} AND ${IN_CHANNEL}`;

/** @param {{ query: Function }} db */
export function askedNotes(db) {
  const rows = async (sql, params = []) => (await db.query(sql, params)).rows;
  return {
    /** Each is tried once: a second note would be one too many. */
    async take(services) {
      const [r] = await rows(`INSERT INTO asked_notes (asked_id, user_id, place) SELECT a.id, a.user_id, r.reply_to ${ASKED} AND r.reply_to->>'surface' = ANY ($1)
          AND NOT EXISTS (SELECT 1 FROM asked_notes n WHERE n.asked_id = a.id) ORDER BY a.created_at LIMIT 1
        ON CONFLICT (asked_id) DO NOTHING RETURNING asked_id AS id, place`, [services]);
      return r ? { ...r, buttons: [askedSee(r.id)] } : null;
    },
    /** null: it is over, or can't be shown whole. It is in their direct messages. */
    async card(id) {
      const [r] = await rows(`SELECT ${CARD_OF}, n.key, n.place->>'surface' AS surface, ${unsureSql('a.bot_id')} AS unsure FROM asked_notes n JOIN asked_changes a ON a.id = n.asked_id AND a.user_id = n.user_id WHERE a.id = $1 AND ${OPEN}`, [id]);
      const card = r && askedAside({ id, key: r.key, bot: r.bot, says: r.says, places: r.places.filter((p) => p?.surface === r.surface) });
      return card ? { ...card, unsure: r.unsure } : null;
    },
    toSend: async (id, tx = db) => (await tx.query(`SELECT 1 ${ASKED} AND a.id = $1 AND EXISTS (SELECT 1 FROM asked_notes n WHERE n.asked_id = a.id AND n.ref IS NULL)`, [id])).rows.length > 0,
    sent: async (id, ref) => (await rows('UPDATE asked_notes SET ref = $2 WHERE asked_id = $1 AND ref IS NULL RETURNING 1', [id, JSON.stringify(ref)])).length > 0,
    /** The newest first, and for a day: one that can't be changed must not keep the others waiting. */
    toClose: () => rows(`SELECT n.asked_id AS id, n.place, n.ref FROM asked_notes n WHERE n.ref IS NOT NULL AND n.closed_at IS NULL AND n.created_at > now() - interval '1 day'
      AND NOT EXISTS (SELECT 1 FROM asked_changes a WHERE a.id = n.asked_id AND ${OPEN}) ORDER BY n.created_at DESC LIMIT 20`),
    closed: (id) => rows('UPDATE asked_notes SET closed_at = now() WHERE asked_id = $1', [id]),
    sweep: () => rows("DELETE FROM asked_notes WHERE created_at < now() - interval '7 days'"),
  };
}
