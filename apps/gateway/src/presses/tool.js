// Allow once / Decline on a tool-call card. The owner's own press, on the card that was sent for that call; see approvals.js.
import { createApprovals, ENDED } from '@archie/connectors';

const ACTION = /^tool:(ok|no):([0-9a-f-]{36})$/;

/** @type {import('@archie/core').Press} */
export const toolPress = {
  name: 'tool',
  handles: (action) => ACTION.test(action),
  async run({ user, action, message, surface, workspaceId, actor, db }) {
    const [, what, id] = ACTION.exec(action);
    const result = await createApprovals({ db }).decide({ userId: user.id, id, yes: what === 'ok', message, surface, workspaceId, actor });
    // Not their card, or not that message: nothing changes and nothing is said.
    return result && ENDED[result];
  },
};
