import { settingsForm } from '../forms/settings.js';

const HELP = '/archie settings [bot]';

/** @type {import('@archie/core').Command} */
export default {
  name: 'settings',
  help: `${HELP}   opens a form with its name, personality, greeting and instructions`,
  opensForm: true,
  async run({ user, args, bots, db, canOpen }) {
    const name = args.trim().split(/\s+/)[0].replace(/^@/, '').toLowerCase();
    const ready = bots.filter((b) => b.ready);
    const bot = name ? bots.find((b) => b.name === name) : ready.length === 1 ? ready[0] : null;
    if (!bot) return { answer: bots.length ? `Which bot? ${bots.map((b) => b.name).join(', ')}. Use: ${HELP}` : 'You have no bots yet. Make one with /archie new.' };
    if (!bot.ready) return { answer: `${bot.name} isn't ready yet.` };
    if (!canOpen) return { answer: `I can't open a form from here. Type /archie settings ${bot.name} as a command, or change one thing at a time with /archie edit.` };
    const form = await settingsForm({ db, userId: user.id, botId: bot.id });
    return form ? { form } : { answer: `I can't find ${bot.name} any more.` };
  },
};
