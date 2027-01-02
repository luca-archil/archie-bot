import { Refused } from '../onboarding.js';

/** Where the person is, for the look-up "Near me": what their browser said when they pressed the button, and later when the page looked again by itself. @type {Record<string, import('@archie/core').ApiHandler>} */
export const where = {
  'POST /api/where': async (user, { lat, lon }, { onboarding, claim }) => {
    if (!await onboarding.shareWhere(user.id, { lat, lon }, { claim })) throw new Refused('bad_field');
    return { ok: true };
  },
  'POST /api/where/again': async (user, { lat, lon }, { onboarding, claim }) => ({ since: await onboarding.whereAgain(user.id, { lat, lon }, { claim }) }),
  'POST /api/where/forget': async (user, _, { onboarding, claim }) => {
    await onboarding.forgetWhere(user.id, { claim });
    return { ok: true };
  },
};
