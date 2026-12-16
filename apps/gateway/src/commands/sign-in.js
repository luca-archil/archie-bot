/** @type {import('@archie/core').Command} */
export default {
  name: 'sign-in',
  help: '/archie sign-in',
  needsMachine: false,
  availableWhenClosed: true,
  privateLink: true,
  async run({ connect }) {
    const url = await connect();
    return { secret: true, answer: url ? `Open this private sign-in link. It works once, for 15 minutes.
${url}` : 'Your account is being deleted.' };
  },
};
