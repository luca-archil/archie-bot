/** The person's machine and bots. @type {Record<string, import('@archie/core').ApiHandler>} */
export const setup = {
  'POST /api/provision': async (user, body, { onboarding }) => {
    onboarding.startMachine(user.id).catch(() => {}); // logged there; the page sees it in the state
    return { ok: true };
  },
  'POST /api/bots': async (user, { name, template, job }, { onboarding }) => { await onboarding.createBot(user.id, { name, template, job }); return { ok: true }; },
  'POST /api/bots/edit': async (user, { name, changes }, { onboarding }) => { await onboarding.editBot(user.id, name, changes); return { ok: true }; },
};
