/** Suggestions, on or off: now and then a bot suggests one thing (apps/worker/src/suggestions.js). @type {Record<string, import('@archie/core').ApiHandler>} */
export const suggestions = {
  'POST /api/suggestions': async (user, { on, zone }, { onboarding, claim }) => {
    await onboarding.setSuggestions(user.id, { on, zone }, { claim });
    return { ok: true };
  },
};
