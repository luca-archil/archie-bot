/** Tools are connected on the page, so that no key is ever typed in a chat. @type {import('@archie/core').Command} */
export default {
  name: 'connect',
  help: '/archie connect: connect a tool, like Linear or your own, and choose which bots may use it',
  needsMachine: false,
  privateLink: true,
  async run({ connect }) {
    const url = await connect();
    return { secret: true, answer: url ? `Connect a tool for your bots on this private page. The link works once, for 15 minutes.
${url}` : 'Your account is being deleted.' };
  },
};
