import { toolsForm } from '../forms/tools.js';

const HELP = '/archie tools [bot]';

/** @type {import('@archie/core').Command} */
export default {
  name: 'tools',
  help: `${HELP}   opens a form to turn its tools on and off, like weather, Wikipedia or one you connected`,
  opensForm: true,
  async run({ user, args, bots, db, canOpen, connect, tools }) {
    const name = args.trim().split(/\s+/)[0].replace(/^@/, '').toLowerCase();
    const ready = bots.filter((b) => b.ready);
    const bot = name ? bots.find((b) => b.name === name) : ready.length === 1 ? ready[0] : null;
    if (!bot) return { answer: bots.length ? `Which bot? ${bots.map((b) => b.name).join(', ')}. Use: ${HELP}` : 'You have no bots yet. Make one with /archie new.' };
    if (!bot.ready) return { answer: `${bot.name} isn't ready yet.` };
    if (!tools || tools.off) return { answer: 'Tools are switched off here for now.' };
    if (!canOpen) return { answer: `I can't open a form from here. Type /archie tools ${bot.name} as a command, or write /archie connect for your private page.` };
    const form = await toolsForm({ db, userId: user.id, bot, tools });
    if (!form) return { answer: `I can't find ${bot.name} any more.` };
    const url = await connect();
    if (!url) return { answer: 'Your account is being deleted.' };
    if (!form.fields.length) return { secret: true, answer: `There is nothing to turn on yet. Connect a tool on your private page. The link works once, for 15 minutes.\n${url}` };
    return { form: { ...form, link: { label: 'Connect another tool', url } } };
  },
};
