import { asksOfMail, CARD_OUT, dbError, dmFits, endLeftCards, endPageCards, firstDm } from '@archie/db';
import { firstAllowed } from '@archie/core';
// The cards that ask a bot's owner before a schedule, task or watch they asked for in chat is saved, and the closing of them. The press itself does
// the change, in the database (asked_changes_press in packages/db). See ../asked-wakes.js, and ../asked-cards.js for the same card in their other direct messages.
import { askedCard, askedCardOver } from '@archie/triggers';
import { CARD_OF, createAskedCards, DM, STAYS } from '../asked-cards.js';
import { askedNotes } from '../asked-notes.js';
import { clearAsked } from '../examples.js';
import { createNotes, quietOnes } from '../notes.js';

const EVERY_MS = 2000;
const PAGE_MS = 10 * 60_000;
/** The recorded direct message d is the one that $n… name. */
const SAME_DM = 'd.surface = $3 AND d.workspace_id = $4 AND d.external_user_id = $5 AND d.channel_id = $6 AND d.app = $7 AND d.verif = $8';
const OPEN = "a.card_tries = $2 AND a.card_ref IS NULL AND a.status = 'pending' AND a.expires_at > clock_timestamp()";
const OWNER = 'EXISTS (SELECT 1 FROM users u WHERE u.id = a.user_id AND u.deleting_at IS NULL)';

/** @type {import('@archie/core').CreateStep} */
export default function createWakeCardsStep({ db, surfaces, surfaceOf = null, log, allowed, practises = false }) {
  const rows = async (sql, params = []) => (await db.query(sql, params)).rows;
  const others = createAskedCards(db);
  const inChannels = askedNotes(db);
  const notes = surfaceOf && createNotes({ db, surfaceOf, allowed, log, of: inChannels });
  let busy = null;
  let at = 0;
  let pageAt = 0;

  const next = async () => (await rows(`UPDATE asked_changes a SET card_after = now() + interval '1 minute', card_tries = card_tries + 1
    WHERE a.id = (SELECT p.id FROM asked_changes p JOIN users u ON u.id = p.user_id AND u.deleting_at IS NULL JOIN bots b ON b.id = p.bot_id AND b.deleted_at IS NULL
      WHERE p.status = 'pending' AND p.card_ref IS NULL AND p.card_after <= now() AND p.card_tries < 5 AND p.expires_at > now() ORDER BY p.created_at LIMIT 1 FOR UPDATE OF p SKIP LOCKED)
    RETURNING ${CARD_OF}, a.card_tries AS try, ${asksOfMail('a.changes')} AS mail,
      (SELECT jsonb_agg(${DM} ORDER BY ${firstDm('a')})
         FROM owner_dms d WHERE d.user_id = a.user_id AND ${dmFits('a')} AND ${STAYS}) AS "to"`))[0];

  async function deliver() {
    for (let c; (c = await next() ?? await others.take(quietOnes(surfaces)));) {
      // Where it didn't go out, another one of their direct messages is next. What may say something of their mail stays with the first.
      const all = c.to ?? [];
      const from = c.copy || c.mail || !all.length ? 0 : (c.try - 1) % all.length;
      const none = (where = all[0]) => where && others.off(c, where).catch((err) => log('wake card not noted', dbError(err)));
      const to = await firstAllowed([...all.slice(from), ...all.slice(0, from)], (who) => surfaces[who.surface] && who.app === String(surfaces[who.surface].appId ?? ''), allowed);
      const card = askedCard({ ...c, practice: c.practice && practises, places: c.places.filter((p) => p.surface === to?.surface) }); // Slack can't show a Discord channel, nor the other way round
      if (!to || !card) { await none(); continue; }
      let passed = false; // before that nothing was sent
      const dm = [c.id, c.try, to.surface, to.workspaceId, to.externalUserId, to.channelId, to.app, to.verif];
      // Answered, over, sent by a later try, or their account is going, while the chat service made us wait.
      const check = async () => {
        // The list of people first: the database keeps it as it is until this is over, so all the rest is looked at last.
        const open = await db.transaction(async (tx) => await allowed(to, tx) && others[c.copy ? 'toSend' : 'begin'](c, to, tx));
        if (!open) throw Object.assign(new Error('nothing to ask any more'), { name: 'NotOpen' });
        passed = true;
      };
      try {
        // Only into the direct message the person started (owner_dms), never one we open and never the channel they asked in.
        const ref = await surfaces[to.surface].card({ workspaceId: to.workspaceId, channelId: to.channelId, externalUserId: to.externalUserId, bot: c.bot_id }, card.text, card.buttons, { check, single: true, quiet: c.copy === true, channels: card.channels, look: card.look });
        const over = () => surfaces[to.surface].edit(ref, askedCardOver({})).catch((err) => { if (!err.gone) throw err; })
          .then(async () => { await none(to); await others.closed({ id: c.id, surface: to.surface, at: to.workspaceId, ref }); }).catch(() => {});
        const note = async () => {
          if (ref?.messageId) await others.known(c, to, ref); // first of all: whatever comes of it, it can be taken off
          if (ref?.channelId !== to.channelId) return false;
          return c.copy ? others.sent(c, to, ref) : (await rows(`UPDATE asked_changes a SET card_surface = $3, card_workspace = $4, card_actor = $5, card_dm = $8, card_ref = $9, ${CARD_OUT}
          WHERE a.id = $1 AND ${OPEN} AND ${OWNER} AND EXISTS (SELECT 1 FROM owner_dms d WHERE d.user_id = a.user_id AND ${SAME_DM}) RETURNING a.id`, [...dm, JSON.stringify(ref)])).length > 0;
        };
        // Where another card is can't be written down: nothing would ever take it off, so it goes now. The same is asked elsewhere still.
        if (!await note().catch(async (err) => { if (c.copy) await over(); throw err; })) await over();
      } catch (err) {
        // Refused: the service itself said no, so nothing is there. After any other error it may be, and nobody can say: that stays written down.
        if (!passed || err.refused || err.name === 'NotOpen') await none(to);
        log('wake card not delivered', { asked: c.id, error: err.name });
      }
    }
  }

  /** First of all: what was asked on the page is over while the chat there is off, and then no card of it goes anywhere. */
  async function tidy() {
    if (Date.now() >= pageAt) {
      // Every card on archie's page, also the tool cards: without the chat nobody else can end what they still show. Not only once, for a worker that was slower to stop.
      if (!surfaces.web) await endPageCards(db);
      await rows('SELECT page_messages_sweep()');
      await rows('SELECT page_texts_sweep()');
      pageAt = Date.now() + PAGE_MS;
    }
  }

  async function close() {
    await rows("UPDATE asked_changes SET status = 'expired' WHERE status = 'pending' AND expires_at <= now()");
    for (const c of await others.toClose([...Object.keys(surfaces).filter((name) => surfaces[name]), ...(surfaces.web ? [] : ['web'])])) { // without the chat its cards have ended already
      try {
        await surfaces[c.surface]?.edit(c.ref, askedCardOver(c)).catch((err) => { if (!err.gone) throw err; });
        await others.closed(c);
      } catch (err) {
        log('wake card not closed', { asked: c.id, error: err.name });
        await others.later(c);
      }
    }
    await endLeftCards(db, 'wake');
    await others.sweep();
    await inChannels.sweep();
    await clearAsked(rows);
  }

  return {
    name: 'wake-cards',
    async tick() {
      if (busy || Date.now() < at) return;
      at = Date.now() + EVERY_MS;
      busy = (async () => { await tidy(); await deliver(); notes?.tick(); await close(); })().catch((err) => log('wake cards failed', dbError(err))).finally(() => { busy = null; });
    },
  };
}
