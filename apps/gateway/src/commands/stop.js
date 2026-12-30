import { askStop } from '@archie/db';

/** @type {import('@archie/core').Command} */
export default {
  name: 'stop',
  help: '/archie stop <name>',
  async run({ user, args, bots }) {
    const name = args.trim();
    const bot = name ? bots.find((b) => b.name === name.toLowerCase()) : bots.length === 1 ? bots[0] : null;
    if (!bot) return { answer: name ? `You have no bot called ${name}.` : bots.length ? `Which bot? Write /archie stop and its name: ${bots.map((b) => b.name).join(', ')}.` : 'You have no bots yet.' };
    return { change: async (tx) => ({ answer: await askStop(tx, { userId: user.id, botId: bot.id }) ? `Stopping ${bot.name}.` : `${bot.name} isn't working on anything.` }) };
  },
};
