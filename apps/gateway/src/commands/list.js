/** @type {import('@archie/core').Command} */
export default {
  name: 'list',
  help: '/archie list',
  async run({ bots }) {
    return { answer: bots.length ? bots.map((b) => `${b.name}${b.ready ? '' : ' (not ready yet)'}: ${b.job.split('\n')[0].slice(0, 120)}`).join('\n') : 'You have no bots yet. Make one with /archie new <name> "<what it should do>".' };
  },
};
