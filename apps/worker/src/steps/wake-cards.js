import { canPractise, dbError, dmFits, DM_ORDER, endLeftCards, endPageCards } from '@archie/db';
import { firstAllowed } from '@archie/core';
// The cards that ask a bot's owner before a schedule, task or watch they asked for in chat is saved, and the closing of them. The press itself does
// the change, in the database (asked_changes_press in packages/db). See ../asked-wakes.js.
import { askedCard, askedCardOver } from '@archie/triggers';
import { clearAsked } from '../examples.js';

const EVERY_MS = 2000;
const PAGE_MS = 10 * 60_000;
/** The recorded direct message d is the one that $n… name. */
const SAME_DM = 'd.surface = $3 AND d.workspace_id = $4 AND d.external_user_id = $5 AND d.channel_id = $6 AND d.app = $7 AND d.verif = $8';
const OPEN = "a.card_tries = $2 AND a.card_ref IS NULL AND a.status = 'pending' AND a.expires_at > now()";
const OWNER = 'EXISTS (SELECT 1 FROM users u WHERE u.id = a.user_id AND u.deleting_at IS NULL)';

/** @type {import('@archie/core').CreateStep} */
export default function createWakeCardsStep({ db, surfaces, log, allowed, practises = false }) {
  const rows = async (sql, params = []) => (await db.query(sql, params)).rows;
  let busy = null;
  let at = 0;
  let pageAt = 0;

  const next = async () => (await rows(`UPDATE asked_changes a SET card_after = now() + interval '1 minute', card_tries = card_tries + 1
    WHERE a.id = (SELECT p.id FROM asked_changes p JOIN users u ON u.id = p.user_id AND u.deleting_at IS NULL JOIN bots b ON b.id = p.bot_id AND b.deleted_at IS NULL
      WHERE p.status = 'pending' AND p.card_ref IS NULL AND p.card_after <= now() AND p.card_tries < 5 AND p.expires_at > now() ORDER BY p.created_at LIMIT 1 FOR UPDATE OF p SKIP LOCKED)
    RETURNING a.id, a.bot_id, a.card_tries AS try, a.says, ${canPractise('a.changes')} AS practice, jsonb_path_query_array(a.changes, '$.add[*].spec.to') || jsonb_path_query_array(a.changes, '$.cancel[*].spec.to') AS places, (SELECT name FROM bots WHERE id = a.bot_id) AS bot,
      (SELECT jsonb_agg(jsonb_build_object('surface', d.surface, 'workspaceId', d.workspace_id, 'externalUserId', d.external_user_id, 'channelId', d.channel_id, 'app', d.app, 'verif', d.verif) ORDER BY ${DM_ORDER})
         FROM owner_dms d WHERE d.user_id = a.user_id AND ${dmFits('a')}) AS "to"`))[0];

  async function deliver() {
    for (let c; (c = await next());) {
      const to = await firstAllowed(c.to ?? [], (who) => surfaces[who.surface] && who.app === String(surfaces[who.surface].appId ?? ''), allowed);
      const card = askedCard({ ...c, practice: c.practice && practises, places: c.places.filter((p) => p.surface === to?.surface) }); // Slack can't show a Discord channel, nor the other way round
      if (!to || !card) continue;
      const dm = [c.id, c.try, to.surface, to.workspaceId, to.externalUserId, to.channelId, to.app, to.verif];
      // Answered, over, sent by a later try, or their account is going, while the chat service made us wait.
      const check = async () => {
        const [open] = await rows(`SELECT 1 FROM asked_changes a JOIN owner_dms d ON d.user_id = a.user_id AND ${SAME_DM} WHERE a.id = $1 AND ${OPEN} AND ${OWNER}`, dm);
        if (!open || !await allowed(to)) throw Object.assign(new Error('nothing to ask any more'), { name: 'NotOpen' });
      };
      try {
        // Only into the direct message the person started (owner_dms), never one we open and never the channel they asked in.
        const ref = await surfaces[to.surface].card({ workspaceId: to.workspaceId, channelId: to.channelId, externalUserId: to.externalUserId, bot: c.bot_id }, card.text, card.buttons, { check, single: true, channels: card.channels, look: card.look });
        const sent = ref?.channelId === to.channelId && (await rows(`UPDATE asked_changes a SET card_surface = $3, card_workspace = $4, card_actor = $5, card_dm = $8, card_ref = $9
          WHERE a.id = $1 AND ${OPEN} AND ${OWNER} AND EXISTS (SELECT 1 FROM owner_dms d WHERE d.user_id = a.user_id AND ${SAME_DM}) RETURNING a.id`, [...dm, JSON.stringify(ref)])).length > 0;
        if (!sent) await surfaces[to.surface].edit(ref, askedCardOver({})).catch(() => {});
      } catch (err) { log('wake card not delivered', { asked: c.id, error: err.name }); }
    }
  }

  async function close() {
    if (Date.now() >= pageAt) {
      // Every card on archie's page, also the tool cards: without the chat nobody else can end what they still show. Not only once, for a worker that was slower to stop.
      if (!surfaces.web) await endPageCards(db);
      await rows('SELECT page_messages_sweep()');
      await rows('SELECT page_texts_sweep()');
      pageAt = Date.now() + PAGE_MS;
    }
    await rows("UPDATE asked_changes SET status = 'expired' WHERE status = 'pending' AND expires_at <= now()");
    for (const c of await rows(`SELECT a.id, a.status, a.says, a.card_surface AS surface, a.card_ref AS ref, b.name AS bot FROM asked_changes a JOIN bots b ON b.id = a.bot_id
      WHERE a.status <> 'pending' AND a.card_ref IS NOT NULL AND a.card_closed_at IS NULL ORDER BY a.created_at LIMIT 20`)) {
      try {
        await surfaces[c.surface]?.edit(c.ref, askedCardOver(c)).catch((err) => { if (!err.gone) throw err; });
        await rows('UPDATE asked_changes SET card_closed_at = now() WHERE id = $1', [c.id]);
      } catch (err) { log('wake card not closed', { asked: c.id, error: err.name }); }
    }
    await endLeftCards(db, 'wake');
    await clearAsked(rows);
  }

  return {
    name: 'wake-cards',
    async tick() {
      if (busy || Date.now() < at) return;
      at = Date.now() + EVERY_MS;
      busy = (async () => { await deliver(); await close(); })().catch((err) => log('wake cards failed', dbError(err))).finally(() => { busy = null; });
    },
  };
}
