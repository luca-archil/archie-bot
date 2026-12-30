// Don't ask again on an approval card: says what the bot may do from then on without asking, and for how long. Only sending this makes the rule, and it allows
// the call that waits (packages/connectors/src/relay/standing.js).
import { HOW_LONG, openStanding, standFor, STOOD } from '@archie/connectors';

const ID = /^always:(reading|words|same):([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;

/** @returns {Promise<import('./index.js').Form | null>}   null: not theirs, not that card, or over */
export async function alwaysForm({ db, ...who }) {
  const asks = await openStanding(db, who);
  if (!asks) return null;
  return {
    id: `always:${asks.covers}:${who.id}`, title: 'Don\'t ask again', // what they are told stays with the form
    fields: [{ id: 'days', label: 'For how long?', options: asks.days.map((d) => ({ ...d })), value: asks.days[0].id, required: true }],
    note: asks.says.join('\n\n'),
  };
}

/** @type {import('./index.js').FormKind} */
export default {
  handles: (id) => ID.test(id),
  async submit({ user, id: form, values, surface, workspaceId, actor }) {
    const [, covers, id] = ID.exec(form);
    if (!HOW_LONG.some((d) => d.id === values.days)) return { answer: 'I can\'t read that form. Nothing was sent, and the bot still asks.' };
    return { save: async (tx) => ({ answer: STOOD[await standFor(tx, { userId: user.id, id, surface, workspaceId, actor }, { covers, forDays: values.days }) ?? 'over'] }) };
  },
};
