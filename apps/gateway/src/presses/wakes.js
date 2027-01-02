// Allow / Decline / Try it now on the card for a schedule, task or watch the owner asked for in chat. The database decides and does it, at once and only once
// (asked_changes_press): the gateway can read nothing of it before. Try it now only starts a run (asked_changes_practice).
// The same for Yes / Not now / Stop suggesting on a suggestion, where the last one also turns suggestions off (suggestion_stop).
import { askedAside, askedAsidePress, askedCardOver, askedPress } from '@archie/triggers';

/** @type {import('@archie/core').Press} */
export const wakesPress = {
  name: 'wakes',
  handles: (action) => askedPress(action) !== null,
  /** In the channel it was asked in: as toolPress has it. */
  aside: {
    handles: (action) => askedAsidePress(action) !== null,
    decides: (action) => !askedAsidePress(action).see,
    async show({ user, action, surface, workspaceId, actor, via, gen, db }) {
      const { see, id, yes, key } = askedAsidePress(action);
      const who = [String(surface), String(workspaceId ?? ''), String(actor)];
      const { rows: [came] } = see ? await db.query('SELECT * FROM asked_note_open($1, $2, $3, $4, $5, $6, $7)', [user.id, id, ...who, via ?? null, gen ?? null])
        : await db.query('SELECT * FROM asked_note_press($1, $2, $3, $4, $5, $6, $7, $8, $9)', [user.id, id, yes, ...who, key, via ?? null, gen ?? null]);
      if (!came?.key) return came ? { text: askedCardOver(came) } : null;
      return askedAside({ ...came, id, places: came.places.filter((p) => p?.surface === surface) }) ?? { text: 'I can\'t show this one here. It is in your direct messages.' };
    },
  },
  async run({ user, action, message, surface, workspaceId, actor, db }) {
    const { id, yes, practice, suggests, stop } = askedPress(action);
    const card = [String(surface ?? ''), String(workspaceId ?? ''), String(actor ?? ''), String(message?.channelId ?? ''), String(message?.messageId ?? '')];
    const { rows: [came] } = stop ? await db.query('SELECT status, says, bot FROM suggestion_stop($1, $2, $3, $4, $5, $6, $7)', [user.id, id, ...card])
      : practice ? await db.query('SELECT status, says, bot FROM asked_changes_practice($1, $2, $3, $4, $5, $6, $7)', [user.id, id, ...card])
      : await db.query('SELECT status, says, bot FROM asked_changes_press($1, $2, $3, $4, $5, $6, $7, $8)', [user.id, id, yes, ...card]);
    if (came?.status === 'practice') return null; // the card stays as it is, with its buttons
    // Not their card, or not that message: nothing changes and nothing is said.
    return came && askedCardOver({ ...came, suggests, stopped: stop });
  },
};
