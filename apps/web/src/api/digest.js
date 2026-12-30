/** The morning digest. @type {Record<string, import('@archie/core').ApiHandler>} */
export const digest = {
  'POST /api/digest': async (user, { on, minute, weekdays, surface, bots, zone }, { onboarding, claim }) => {
    await onboarding.setDigest(user.id, { on, minute, weekdays, surface, bots, zone }, { claim });
    return { ok: true };
  },
};
