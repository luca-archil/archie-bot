import { ALONE } from '@archie/db';

const HELP = '/archie alone <bot> [on|off]';
const ON = 'It works on its own: what it sends is shown to you with Stop and Send now, and goes by itself after about a minute.';

/** Said before it is turned on: what it then does, the risk, and what still asks. The page says the same (KNOW.alone in apps/web/public/app.js). */
const warning = (name) => `Let ${name} work on its own?
It then does most of what you ask it, and what your schedules start, with your tools without asking you first. Before it sends something, or changes what others can see, you get a card with Stop and Send now. If you don't answer, it goes by itself after about a minute, also while you're away.
The risk: something it reads, like a message or a web page, can lead it to do what you didn't want. If you miss the card, it goes out, and a message somebody has read can't be taken back.
It still waits for your Allow for what can't be undone (bans, kicks, deletes), for looking things up where others could read the answer, for what somebody else or another bot asks of it, for what a rule, watch or task starts, for tools archie doesn't know, and for everything while it has Gmail or may know something from your mail. After ${ALONE.day} such things in a day it asks again too.
Two sends that can't be undone don't wait for it, and go after the minute like the rest: publishing an announcement to the servers that follow it, and a Slack message that only one person sees.
To go ahead: /archie alone ${name} on yes`;

/** Only its owner's own word turns it on or off (bot_alone_set), and turning it on is asked about first. @type {import('@archie/core').Command} */
export default {
  name: 'alone',
  help: `${HELP}   lets it work without asking, with a minute to stop what it sends`,
  async run({ user, args, bots, db }) {
    const [name = '', to = '', yes = '', ...more] = args.trim().toLowerCase().split(/\s+/);
    const bot = bots.find((b) => b.name === name.replace(/^@/, ''));
    if (!bot) return { answer: bots.length ? `Which bot? ${bots.map((b) => b.name).join(', ')}. Use: ${HELP}` : 'You have no bots yet. Make one with /archie new.' };
    const set = async (on, tx) => (await tx.query('SELECT bot_alone_set($1, $2, $3) AS on', [user.id, bot.id, on])).rows[0].on;
    const gone = `I can't find ${bot.name} any more.`;
    if (to === 'off' && !yes) return { change: async (tx) => ({ answer: await set(false, tx) === null ? gone : `${bot.name} asks you first again. What was waiting to go by itself is stopped.` }) };
    if (!bot.ready) return { answer: `${bot.name} isn't ready yet.` };
    if (to === 'on' && yes === 'yes' && !more.length) return { change: async (tx) => ({ answer: await set(true, tx) === null ? gone : `${bot.name} works on its own now, with about a minute to stop what it sends. To turn it off: /archie alone ${bot.name} off` }) };
    if (to === 'on' && !yes) return { answer: warning(bot.name) };
    if (to) return { answer: `Use: ${HELP}` };
    const on = await set(null, db);
    return { answer: on === null ? gone : on ? `${ON} To turn it off: /archie alone ${bot.name} off` : `${bot.name} asks you before it uses your tools. To let it work on its own: /archie alone ${bot.name} on` };
  },
};
