import { SUGGESTIONS as S } from '@archie/db';

const HELP = '/archie suggestions [on|off]';
/** The page says the same (renderSuggest in apps/web/public/app.js). */
const ABOUT = `Now and then one of your bots can suggest one thing, going by what you wrote to it yourself lately: a schedule, a rule, a tool to connect or a setting. It comes as a private card, in your direct messages in Slack or Discord or on your page, with Yes, Not now and Stop suggesting, and nothing is added without your Yes. You need to have written to a bot in one of those places first. Text you pasted into a private message counts as what you wrote.
There are at least ${S.apart} days between two. Looking takes one short request from your Claude plan, at most once a day, and only after you wrote to one bot at least ${S.said} times since the last look.`;

/** Only for the person who types it. Whether it is on isn't said: the gateway can't read that. @type {import('@archie/core').Command} */
export default {
  name: 'suggestions',
  help: `${HELP}   lets a bot suggest something useful now and then`,
  async run({ user, args }) {
    const to = args.trim().toLowerCase();
    if (!to) return { answer: `${ABOUT}\nTo turn it on: /archie suggestions on. To turn it off: /archie suggestions off. Settings on your page shows which it is.` };
    if (to !== 'on' && to !== 'off') return { answer: `Use: ${HELP}` };
    return { change: async (tx) => {
      if (!(await tx.query('SELECT suggestions_set($1, $2, NULL) AS done', [user.id, to === 'on'])).rows[0].done) return { answer: 'That didn\'t work. Please try again.' };
      return { answer: to === 'on' ? `Suggestions are on. ${ABOUT}\nTo turn it off: /archie suggestions off` : 'Suggestions are off, also one that was still waiting for your answer.' };
    } };
  },
};
