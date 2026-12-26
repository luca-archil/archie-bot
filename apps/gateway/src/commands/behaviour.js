import { APPS, behaviourForm } from '../forms/behaviour.js';

const HELP = '/archie behaviour [bot] [slack|discord]';

/** @type {import('@archie/core').Command} */
export default {
  name: 'behaviour',
  help: `${HELP}   opens a form with who can talk to it, whether it joins in, and more`,
  opensForm: true,
  async run({ user, args, bots, db, canOpen, surface }) {
    const words = args.trim().toLowerCase().split(/\s+/).filter(Boolean).map((w) => w.replace(/^@/, ''));
    const app = words.length && Object.hasOwn(APPS, words.at(-1)) && !(words.length === 1 && bots.some((b) => b.name === words[0])) ? words.pop() : null;
    const ready = bots.filter((b) => b.ready);
    const bot = words.length ? bots.find((b) => b.name === words[0]) : ready.length === 1 ? ready[0] : null;
    if (!bot) return { answer: bots.length ? `Which bot? ${bots.map((b) => b.name).join(', ')}. Use: ${HELP}` : 'You have no bots yet. Make one with /archie new.' };
    if (!bot.ready) return { answer: `${bot.name} isn't ready yet.` };
    if (!canOpen) return { answer: `I can't open a form from here. Type /archie behaviour ${bot.name} as a command, or use the switches on its settings page.` };
    const form = await behaviourForm({ db, userId: user.id, bot, app, here: surface });
    if (!form) return { answer: `I can't find ${bot.name} any more.` };
    return form.none ? { answer: `${bot.name} has no app of its own in ${APPS[app]}. Give it one on your settings page: /archie connect.` } : { form };
  },
};
