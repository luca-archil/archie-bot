import { pushDevice } from '@archie/core';
import { addPhone, dropPhone } from '../phone.js';

/** Notifications in this browser. What gets one is the worker's to decide (apps/worker/src/steps/push.js). */
export const phone = {
  'POST /api/phone/on': async (_user, body, { db, claim, phoneKey }) => {
    const device = phoneKey ? pushDevice(body) : null;
    if (!device) return { error: 'phone_unknown' };
    return db.transaction(async (tx) => { await addPhone(tx, await claim(tx), device); return { ok: true }; });
  },
  'POST /api/phone/off': async (_user, _body, { db, claim }) => {
    await dropPhone(db, (await claim()).id);
    return { ok: true };
  },
};
