// The card that asks the person, what its buttons do, and "/archie memory" and "/archie forget".
import { createMemoryStore, LIMITS } from './store.js';

const ACTION = /^fact:(save|discard):([0-9a-f-]{36})$/;
const SAID = {
  saved: (text) => `Saved. All your bots will know:\n\`${text}\``,
  discarded: () => 'Discarded. Nothing was shared.',
  expired: () => 'This suggestion is too old. Nothing was shared.',
  full: () => `Not saved: there is no room for more (${LIMITS.saved} facts, or fewer long ones). Remove one with /archie forget, then save this one on archie's web page.`,
};

/** @returns {{ text: string, buttons: import('@archie/core').Button[] }}  checkFact() keeps backticks out, so the fact shows as it is */
export const suggestionCard = ({ id, bot, text }) => ({
  text: `${bot ?? 'One of your bots'} suggests that all your bots know this about you:\n\`${text}\`\nNothing is shared unless you save it. Saved, your bots can use it anywhere you call them, including channels where others read their answers. When a bot uses a tool you connected, it may send what you saved to the company behind that tool. Forgetting it here doesn't erase their copy.`,
  buttons: [{ action: `fact:save:${id}`, label: 'Save', style: 'primary' }, { action: `fact:discard:${id}`, label: 'Discard' }],
});

/** @type {import('@archie/core').Press} */
export const factPress = {
  name: 'fact',
  handles: (action) => ACTION.test(action),
  async run({ user, action, db }) {
    const [, what, id] = ACTION.exec(action);
    const r = await createMemoryStore(db).decide(user.id, id, what === 'save');
    return r && SAID[r.status](r.text);
  },
};

/** @type {import('@archie/core').Command} */
export const memoryCommand = {
  name: 'memory',
  help: '/archie memory: what all your bots know about you',
  needsMachine: false,
  // The answer holds the facts, so it isn't kept: a command that arrives twice is answered afresh.
  privateLink: true,
  async run({ user, db }) {
    const { facts, suggestions } = await createMemoryStore(db).list(user.id);
    const waiting = suggestions.length ? `\n${suggestions.length} more ${suggestions.length > 1 ? 'are' : 'is'} waiting for your answer.` : '';
    if (!facts.length) return { answer: `Your bots don't share any facts about you yet.${waiting}`, secret: true };
    return { answer: `All your bots know this about you:\n${facts.map((f) => `${f.id.slice(0, 8)}  ${f.text}`).join('\n')}${waiting}\nTo remove one: /archie forget <its code>`, secret: true };
  },
};

/** @type {import('@archie/core').Command} */
export const forgetCommand = {
  name: 'forget',
  help: '/archie forget <code or fact>: remove one of those facts',
  needsMachine: false,
  async run({ user, args, db }) {
    const what = args.trim();
    if (!what) return { answer: 'Which one? Write /archie forget <code>. /archie memory shows the codes.' };
    return { answer: await createMemoryStore(db).forget(user.id, what)
      ? 'Forgotten. No bot starts from now on before it is off the list they share. A bot that was already starting or working may still use it, and one may have it in its own notes or past conversations; ask that bot to forget it too.'
      : "I don't have that fact (any more). /archie memory shows them." };
  },
};
