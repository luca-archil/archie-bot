// The buttons under a plain reminder. The database decides and does it, at once and only once (reminder_press): the gateway can read nothing of it before.
import { reminderOver, reminderPress } from '@archie/triggers';

/** @type {import('@archie/core').Press} */
export const remindPress = {
  name: 'reminder',
  handles: (action) => reminderPress(action) !== null,
  async run({ action, surface, workspaceId, actor, db }) {
    const { what, run } = reminderPress(action);
    const { rows: [came] } = await db.query('SELECT status, words, again, zone FROM reminder_press($1, $2, $3, $4, $5)',
      [String(surface ?? ''), String(workspaceId ?? ''), String(actor ?? ''), run, what]);
    return came ? reminderOver(came) : null; // not theirs: nothing changes and nothing is said
  },
};
