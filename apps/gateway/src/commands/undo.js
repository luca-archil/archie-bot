const HELP = '/archie undo [bot]';

/** Going back happens on the page, which shows what would change first. @type {import('@archie/core').Command} */
export default {
  name: 'undo',
  help: `${HELP}   puts its memory and work files back to an earlier point`,
  async run({ args, bots, origin }) {
    const name = args.trim().split(/\s+/)[0].replace(/^@/, '').toLowerCase();
    const ready = bots.filter((b) => b.ready);
    const bot = name ? bots.find((b) => b.name === name) : ready.length === 1 ? ready[0] : null;
    if (!bot) return { answer: bots.length ? `Which bot? ${bots.map((b) => b.name).join(', ')}. Use: ${HELP}` : 'You have no bots yet. Make one with /archie new.' };
    if (!bot.ready) return { answer: `${bot.name} isn't ready yet.` };
    return { answer: `Pick a point for ${bot.name} here, and see what would change before you go back. Messages it sent and things it did with a tool stay.\n${origin}/#undo=${bot.name}` };
  },
};
