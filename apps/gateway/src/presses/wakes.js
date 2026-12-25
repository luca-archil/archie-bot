// Allow / Decline on the card for a schedule, task or watch the owner asked for in chat. The database decides and does it, at once and only once
// (asked_changes_press): the gateway can read nothing of it before.
import { askedCardOver, askedPress } from '@archie/triggers';

/** @type {import('@archie/core').Press} */
export const wakesPress = {
  name: 'wakes',
  handles: (action) => askedPress(action) !== null,
  async run({ user, action, message, surface, workspaceId, actor, db }) {
    const { id, yes } = askedPress(action);
    const { rows: [came] } = await db.query('SELECT status, says, bot FROM asked_changes_press($1, $2, $3, $4, $5, $6, $7, $8)',
      [user.id, id, yes, String(surface ?? ''), String(workspaceId ?? ''), String(actor ?? ''), String(message?.channelId ?? ''), String(message?.messageId ?? '')]);
    // Not their card, or not that message: nothing changes and nothing is said.
    return came && askedCardOver(came);
  },
};
