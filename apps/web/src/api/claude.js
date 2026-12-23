/** Claude on the person's machine: is it signed in, and their own API key. @type {Record<string, import('@archie/core').ApiHandler>} */
export const claude = {
  'POST /api/claude/check': (user, body, { onboarding, claim }) => onboarding.check(user.id, { claim }),
  'POST /api/claude/key': (user, body, { onboarding, claim }) => onboarding.setKey(user.id, body.key, { claim }),
  'POST /api/claude/key/remove': async (user, body, { onboarding }) => { await onboarding.removeKey(user.id); return { ok: true }; },
};
