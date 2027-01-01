// Making and changing a rule on a bot's page: see own-rules.js. Listing, turning on and off and deleting one are the same as for every plan (triggers.js).
import { TriggerError } from '@archie/triggers';
import { Refused } from '../onboarding.js';

/** Gives the id of the rule as it is saved, or what is wrong with a text in it. */
const saves = (how) => async (user, body, { ownRules, claim }) => {
  if (!ownRules) throw new Refused('not_configured');
  try { return { ok: true, id: await ownRules[how](user.id, body ?? {}, { claim }) }; } catch (err) {
    if (!(err instanceof TriggerError)) throw err;
    return { error: 'bad_trigger', message: err.message };
  }
};
export const rules = {
  'POST /api/rules/create': saves('make'),
  'POST /api/rules/change': saves('change'),
};
