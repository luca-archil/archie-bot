/** @type {import('@archie/core').Command} */
export default {
  name: 'delete-account',
  help: '/archie delete-account',
  needsMachine: false,
  async run({ origin }) {
    return { answer: `Open your archie account settings to review and confirm deletion: ${origin}/#account` };
  },
};
