// Allow once / Edit / Don't ask again / Decline on a tool-call card. The owner's own press, on the card that was sent for that call; see approvals.js.
import { createApprovals, ENDED } from '@archie/connectors';
import { approvalForm } from '../forms/approval.js';
import { alwaysForm } from '../forms/always.js';

/** The note in a channel (see) and the private card it opens (packages/db/src/tool-notes.js). That card's buttons carry its key. */
const ASIDE = /^tool:(?:(see):([0-9a-f-]{36})|in-(ok|no):([0-9a-f-]{36}):([0-9a-f-]{36}))$/;
const ACTION = /^tool:(ok|no|edit|always):([0-9a-f-]{36})$/;

/** What a press gets to hear. A no for what was let through already: by another card, or as its time was up (a bot that works on its own). */
const said = (result, yes) => ENDED[!yes && ['approved', 'sent', 'failed', 'unknown'].includes(result) ? 'late' : result];

/** @type {import('@archie/core').Press} */
export const toolPress = {
  name: 'tool',
  handles: (action) => ACTION.test(action),
  /** Buttons whose answer is for who pressed alone. show: what they get, or null when it is nothing of theirs. decides: it does something, so only once the service knows that we have it. */
  aside: {
    handles: (action) => ASIDE.test(action),
    decides: (action) => !ASIDE.exec(action)[1],
    async show({ user, action, surface, workspaceId, actor, via, gen, db }) {
      const [, see, asked, answer, id, key] = ASIDE.exec(action);
      const who = { userId: user.id, surface, workspaceId, actor, via, gen };
      if (see) return createApprovals({ db }).openNote(asked, who);
      const result = await createApprovals({ db }).answerNote(id, answer === 'ok', key, who);
      return result && { text: said(result, answer === 'ok') };
    },
  },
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
    return result && said(result, what === 'ok');
  },
};
