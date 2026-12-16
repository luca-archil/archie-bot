/** @type {import('@archie/core').Command} */
export default {
  name: 'delete',
  help: '/archie delete <name>',
  async run({ args, bots }) {
    const [, name = '', rest = ''] = /^(\S*)\s*([\s\S]*)$/.exec(args);
    const bot = bots.find((b) => b.name === name.toLowerCase());
    if (!bot) return { answer: `You have no bot called ${name || '(no name given)'}.` };
    if (rest.trim().toLowerCase() !== 'yes') return { answer: `This deletes ${bot.name} with everything it remembers and all its files. That can't be undone. To go ahead: /archie delete ${bot.name} yes` };
    return { answer: `Deleting ${bot.name}. I'll message you when it's gone.`, chore: { kind: 'delete_bot', args: { botId: bot.id, name: bot.name } } };
  },
};
