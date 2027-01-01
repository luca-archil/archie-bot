import { dbError, endLeftCards } from '@archie/db';
import { firstAllowed, SURFACES } from '@archie/core';
// The cards that ask a person before a bot's tool call goes out, and the closing of them when the request is over.
// The call itself waits in the web service (the relay); this only delivers and tidies the card. See packages/connectors/src/relay/approvals.js.
import { createApprovals, closedText, ENDED } from '@archie/connectors';

const EVERY_MS = 10_000;
/** What everybody in the channel can read: never what it is about, and not what came of it either. */
export const NOTE = Object.freeze({ waits: 'Waiting for your OK. Only the person who asked can see what it is.', over: 'No longer waiting for an OK.' });
/** Said under a card in a channel of Slack while no button of that app has reached us yet: Slack tells nobody whether it has that switched on. */
export const UNSURE = 'If these buttons don\'t work, this bot\'s Slack app still needs Interactivity: switch it on once for the app at api.slack.com/apps. Until then, answer in your direct messages or on the page.';
/** The services that can show one person in a channel something alone: Discord only when they press something (aside), Slack at once (cardAlone). */
const ASIDE = ['discord', 'slack'];
/** So many new ones at a time: then those that are over are changed. The rest comes at the next look. */
const NOTES = 20;

/** @type {import('@archie/core').CreateStep} */
export default function createToolCardsStep({ db, surfaces, surfaceOf = async () => null, log, allowed }) {
  const approvals = createApprovals({ db });
  const linkTo = async (place) => {
    const link = await (await surfaceOf(place))?.linkTo?.(place).catch((err) => { log('no link to where somebody asked', dbError(err)); return null; });
    return link ?? null;
  };
  let busy = null;
  let noting = null;
  let at = 0;

  async function deliver() {
    // A DM with a shared app that is not the configured one any more is no place to send anything: it is forgotten, and cards for it end.
    for (const [name, s] of Object.entries(surfaces)) if (s?.appId !== undefined && SURFACES.includes(name)) await approvals.forgetOtherApps(name, String(s.appId));
    // The first card for each request, and then the same one in the owner's other direct messages.
    for (let f; (f = await approvals.takeCard(linkTo) ?? await approvals.takeCopy(linkTo));) {
      const to = await firstAllowed(f.to, (who) => surfaces[who.surface] && who.app === String(surfaces[who.surface].appId ?? ''), allowed);
      const none = () => f.copy && approvals.copyOff(f.id, f.try, f.to[0]).catch((err) => log('tool card not noted', dbError(err)));
      if (!to || !f.text) { await none(); continue; }
      let passed = false; // before that nothing was sent
      const [still, sent] = f.copy ? [approvals.copyToSend, approvals.copySent] : [approvals.stillToSend, approvals.cardSent];
      // The list of people first: the database keeps it as it is until this is over, so all the rest is looked at last, and nothing is waited for after it.
      const check = async () => {
        if (!await db.transaction(async (tx) => await allowed(to, tx) && await still(f, to, tx))) throw Object.assign(new Error('nothing to ask any more'), { name: 'NotOpen' });
        passed = true;
      };
      try {
        // Only into the direct message the person started (owner_dms), never one we open and never a channel of the run. On the page, in the chat with that bot.
        const ref = await surfaces[to.surface].card({ workspaceId: to.workspaceId, channelId: to.channelId, externalUserId: to.externalUserId, bot: f.botId }, f.text, f.buttons, { check, single: true, look: f.look });
        const over = () => surfaces[to.surface].edit(ref, ENDED.over).catch((err) => { if (!err.gone) throw err; }).then(none, () => {});
        // Where another card is can't be written down: nothing would ever take it off, so it goes now. The same is asked elsewhere still.
        const known = ref?.channelId === to.channelId && await sent(f.id, f.try, { surface: to.surface, workspaceId: to.workspaceId, actor: to.externalUserId, app: to.app, verif: to.verif }, ref)
          .catch(async (err) => { if (f.copy) await over(); throw err; });
        if (!known) await over();
      } catch (err) {
        // Refused: the service itself said no, so nothing is there. After any other error it may be, and nobody can say: that stays written down.
        if (!passed || err.refused || err.name === 'NotOpen') await none();
        log('tool card not delivered', { approval: f.id, error: err.name });
      }
    }
  }

  /** A surface for that place, when it can show one person in a channel something alone. */
  const aside = async (place) => { const s = await surfaceOf(place); return s?.aside || s?.cardAlone ? s : null; };

  /** Asked in a channel, its owner can answer right there: the others see only that something waits. An extra: the card in their direct messages is out already, and nothing here holds that up. */
  async function note() {
    for (let i = 0, n; i < NOTES && (n = await approvals.takeNote(ASIDE)); i++) {
      try {
        const surface = await aside(n.place);
        if (!surface) continue;
        const check = async () => {
          if (!await db.transaction(async (tx) => await allowed(n.place, tx) && await approvals.noteToSend(n.id, tx))) throw Object.assign(new Error('nothing to ask any more'), { name: 'NotOpen' });
        };
        if (surface.cardAlone) { // the others see nothing at all, and Slack lets nobody change it later: its buttons say then what it came to
          const card = await approvals.noteCard(n.id);
          if (card) await surface.cardAlone(n.place, card.unsure ? `${card.text}\n${UNSURE}` : card.text, card.buttons, { check, last: check }); // last: also after Slack's own last look at the app, which takes time, and before each try
          continue;
        }
        const ref = await surface.card(n.place, NOTE.waits, n.buttons, { check, single: true });
        if (!await approvals.noteSent(n.id, ref)) await surface.edit(ref, NOTE.over);
      } catch (err) { log('note in a channel not delivered', { approval: n.id, error: err.name }); }
    }
    for (const n of await approvals.notesToClose()) {
      try {
        // Gone, or refused for good: nothing more can be done about it, and its button says that it is over.
        await (await aside(n.place))?.edit(n.ref, NOTE.over).catch((err) => { if (!err.gone && (!err.refused || err.slow)) throw err; });
        await approvals.noteClosed(n.id);
      } catch (err) { log('note in a channel not closed', { approval: n.id, error: err.name }); }
    }
  }

  async function close() {
    await approvals.expire();
    for (const c of await approvals.toClose(Object.keys(surfaces).filter((name) => surfaces[name]))) {
      try {
        await surfaces[c.surface]?.edit(c.ref, closedText(c)).catch((err) => { if (!err.gone) throw err; });
        await approvals.closed(c);
      } catch (err) { log('tool card not closed', { approval: c.id, error: err.name }); }
    }
    await endLeftCards(db, 'tool');
  }

  /** On their own: a channel that is slow holds up no card in a direct message. */
  const notes = () => { noting ??= note().catch((err) => log('notes in channels failed', dbError(err))).finally(() => { noting = null; }); };

  return {
    name: 'tool-cards',
    async tick() {
      if (busy || Date.now() < at) return;
      at = Date.now() + EVERY_MS / 5;
      busy = (async () => { await deliver(); notes(); await close(); await approvals.sweep(); })()
        .catch((err) => log('tool cards failed', dbError(err)))
        .finally(() => { busy = null; });
    },
  };
}
