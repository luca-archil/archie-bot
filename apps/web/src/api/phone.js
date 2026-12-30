import { pushDevice } from '@archie/core';
import { addPhone, dropPhone, phoneTurn, signInName } from '../phone.js';

const moved = (session, as) => (signInName(session.id) === as ? null : { error: 'phone_moved' });

/** as: the sign-in the page was showing when it was pressed (signInName). Notifications in this browser. What gets one is the worker's to decide (apps/worker/src/steps/push.js). */
export const phone = {
  'POST /api/phone/on': async (user, body, { db, claim, phoneKey }) => {
    const device = phoneKey ? pushDevice(body) : null;
    if (!device) return { error: 'phone_unknown' };
    return db.transaction(async (tx) => {
      await phoneTurn(tx, user.id);
      const session = await claim(tx);
      return moved(session, body.as) ?? (await addPhone(tx, session, device, body.was === undefined ? null : String(body.was || '-')) ? { ok: true } : { error: 'phone_moved' });
    });
  },
  'POST /api/phone/off': async (user, body, { db, claim }) => db.transaction(async (tx) => {
    await phoneTurn(tx, user.id);
    const session = await claim(tx);
    const no = moved(session, body.as);
    if (!no) await dropPhone(tx, session.id);
    return no ?? { ok: true };
  }),
};
