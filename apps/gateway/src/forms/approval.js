// Edit on an approval card: the text of a tool call, for its owner to change before they allow it. Saving it sends nothing: the changed request gets a card of
// its own (packages/connectors/src/relay/edit.js).
import { changeCall, changesOf, openCall } from '@archie/connectors';

const ID = /^approval:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
const OVER = 'That request is over. Nothing was changed or sent.';

/** @returns {Promise<import('./index.js').Form | null>}   null: not theirs, not that card, over, or nothing in it to change */
export async function approvalForm({ db, ...who }) {
  const call = await openCall(db, who);
  if (!call?.fields.length) return null;
  return {
    id: `approval:${who.id}`, title: 'Change before sending', // Slack takes 24 characters
    fields: call.fields.map(({ id, label, value, lines }, i) => ({ id, label, value, lines, max: 600, required: true, ...(i === 0 && { hint: 'This sends nothing yet. You get a new card to allow or decline.' }) })),
  };
}

/** @type {import('./index.js').FormKind} */
export default {
  handles: (id) => ID.test(id),
  async submit({ user, id: form, values, db, surface, workspaceId, actor }) {
    const who = { userId: user.id, id: ID.exec(form)[1], surface, workspaceId, actor };
    const call = await openCall(db, who);
    if (!call) return { answer: OVER };
    const { errors, ...to } = changesOf(call, values);
    if (errors) return { errors, answer: `Nothing was changed. ${Object.values(errors)[0]} Press Edit on the card to try again.` };
    if (!to.changes.length) return { answer: 'You changed nothing, so the card still counts as it is.' };
    return { save: async (tx) => ({ answer: await changeCall(tx, who, to) ? 'Changed. Nothing is sent yet: a new card with your text comes in a moment. Press Allow once there to send it.' : OVER }) };
  },
};
