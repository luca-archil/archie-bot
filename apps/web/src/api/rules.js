// Making a rule on a bot's page: see own-rules.js. Listing, turning on and off and deleting one are the same as for every plan (triggers.js).
import { TriggerError } from '@archie/triggers';
import { Refused } from '../onboarding.js';

export const rules = {
  'POST /api/rules/create': async (user, body, { ownRules, claim }) => {
    if (!ownRules) throw new Refused('not_configured');
    try { return { ok: true, id: await ownRules.make(user.id, body ?? {}, { claim }) }; } catch (err) {
      if (!(err instanceof TriggerError)) throw err;
      return { error: 'bad_trigger', message: err.message };
    }
  },
};
