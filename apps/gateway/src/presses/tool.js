// Allow once / Edit / Decline on a tool-call card. The owner's own press, on the card that was sent for that call; see approvals.js.
import { createApprovals, ENDED } from '@archie/connectors';
import { approvalForm } from '../forms/approval.js';

const ACTION = /^tool:(ok|no|edit):([0-9a-f-]{36})$/;

/** @type {import('@archie/core').Press} */
export const toolPress = {
  name: 'tool',
  handles: (action) => ACTION.test(action),
  opensForm: (action) => ACTION.exec(action)?.[1] === 'edit',
  form: ({ user, action, message, surface, workspaceId, actor, db }) => approvalForm({ db, userId: user.id, id: ACTION.exec(action)[2], message, surface, workspaceId, actor }),
  async run({ user, action, message, surface, workspaceId, actor, db }) {
    const [, what, id] = ACTION.exec(action);
    if (what === 'edit') return null; // where no form can be opened. The page has its own
    const result = await createApprovals({ db }).decide({ userId: user.id, id, yes: what === 'ok', message, surface, workspaceId, actor });
    // Not their card, or not that message: nothing changes and nothing is said.
    return result && ENDED[result];
  },
};
