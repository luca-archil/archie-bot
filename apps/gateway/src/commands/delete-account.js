/** @type {import('@archie/core').Command} */
export default {
  name: 'delete-account',
  help: '/archie delete-account',
  needsMachine: false,
  availableWhenClosed: true,
  privateLink: true,
  async run({ connect }) {
    const url = await connect(true);
    return { secret: true, answer: url ? `Open this private link to review and confirm account deletion.
${url}` : 'Your account is being deleted.' };
  },
};
