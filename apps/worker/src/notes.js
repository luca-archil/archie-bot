import { dbError } from '@archie/db';
// What waits for its owner's Allow, in the channel they asked in: shown there to them alone. Discord can do that only when they press something, so a note with a button
// goes out first; Slack shows the card at once. Used for a tool's request (steps/tool-cards.js) and for what they asked for in chat (steps/wake-cards.js).

/** What everybody in the channel can read: never what it is about, and not what came of it either. */
export const NOTE = Object.freeze({ waits: 'Waiting for your OK. Only the person who asked can see what it is.', over: 'No longer waiting for an OK.' });
/** Said under a card in a channel of Slack while no button of that app has reached us yet: Slack tells nobody whether it has that switched on. */
export const UNSURE = 'If these buttons don\'t work, this bot\'s Slack app still needs Interactivity: switch it on once for the app at api.slack.com/apps. Until then, answer in your direct messages or on the page.';
/** The services that can show one person in a channel something alone: Discord only when they press something (aside), Slack at once (cardAlone). */
const ASIDE = ['discord', 'slack'];
/** The services there are now where a card can come without a sound (card's option quiet). */
export const quietOnes = (surfaces) => Object.keys(surfaces).filter((name) => surfaces[name]?.quiet);
/** So many new ones at a time: then those that are over are changed. The rest comes at the next look. */
const NOTES = 20;

/**
 * @param {object} o
 * @param {object} o.of   what it is about, in the database: take(services) { id, place, buttons } the next one, once each; card(id) the private card; toSend(id, tx) may it still go;
 *   sent(id, ref) false: nobody will take that note off; toClose() [{ id, place, ref }]; closed(id)
 */
export function createNotes({ db, surfaceOf, allowed, log, of }) {
  let busy = null;
  /** A surface for that place, when it can show one person in a channel something alone. */
  const aside = async (place) => { const s = await surfaceOf(place); return s?.aside || s?.cardAlone ? s : null; };

  async function run() {
    for (let i = 0, n; i < NOTES && (n = await of.take(ASIDE)); i++) {
      try {
        const surface = await aside(n.place);
        if (!surface) continue;
        const check = async () => {
          if (!await db.transaction(async (tx) => await allowed(n.place, tx) && await of.toSend(n.id, tx))) throw Object.assign(new Error('nothing to ask any more'), { name: 'NotOpen' });
        };
        if (surface.cardAlone) { // the others see nothing at all, and Slack lets nobody change it later: its buttons say then what it came to
          const card = await of.card(n.id);
          if (card) await surface.cardAlone(n.place, card.unsure ? `${card.text}\n${UNSURE}` : card.text, card.buttons, { check, last: check, channels: card.channels }); // last: also after Slack's own last look at the app, which takes time, and before each try
          continue;
        }
        const ref = await surface.card(n.place, NOTE.waits, n.buttons, { check, single: true, quiet: true });
        if (!await of.sent(n.id, ref)) await surface.edit(ref, NOTE.over);
      } catch (err) { log('note in a channel not delivered', { approval: n.id, error: err.name }); }
    }
    for (const n of await of.toClose()) {
      try {
        // Gone, or refused for good: nothing more can be done about it, and its button says that it is over.
        await (await aside(n.place))?.edit(n.ref, NOTE.over).catch((err) => { if (!err.gone && (!err.refused || err.slow)) throw err; });
        await of.closed(n.id);
      } catch (err) { log('note in a channel not closed', { approval: n.id, error: err.name }); }
    }
  }

  /** On their own: a channel that is slow holds up no card in a direct message. */
  return { tick() { return busy ??= run().catch((err) => log('notes in channels failed', dbError(err))).finally(() => { busy = null; }); } };
}
