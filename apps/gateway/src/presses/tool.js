// Allow once / Edit / Don't ask again / Decline on a tool-call card. The owner's own press, on the card that was sent for that call; see approvals.js.
import { createApprovals, ENDED } from '@archie/connectors';
import { approvalForm } from '../forms/approval.js';
import { alwaysForm } from '../forms/always.js';

const ACTION = /^tool:(ok|no|edit|always):([0-9a-f-]{36})$/;

/** @type {import('@archie/core').Press} */
export const toolPress = {
  name: 'tool',
  handles: (action) => ACTION.test(action),
  opensForm: (action) => ['edit', 'always'].includes(ACTION.exec(action)?.[1]),
  form({ user, action, message, surface, workspaceId, actor, db }) {
    const [, what, id] = ACTION.exec(action);
    return (what === 'edit' ? approvalForm : alwaysForm)({ db, userId: user.id, id, message, surface, workspaceId, actor });
  },
  async run({ user, action, message, surface, workspaceId, actor, db }) {
    const [, what, id] = ACTION.exec(action);
    if (what === 'edit' || what === 'always') return null; // where no form can be opened. The page has its own
    const result = await createApprovals({ db }).decide({ userId: user.id, id, yes: what === 'ok', message, surface, workspaceId, actor });
    // Not their card, or not that message: nothing changes and nothing is said.
    return result && ENDED[result];
  },
};
