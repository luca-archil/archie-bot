import { Refused } from '../onboarding.js';

/** The person's machine and bots. @type {Record<string, import('@archie/core').ApiHandler>} */
export const setup = {
  'POST /api/provision': async (user, body, { onboarding }) => {
    onboarding.startMachine(user.id).catch(() => {}); // logged there; the page sees it in the state
    return { ok: true };
  },
  'POST /api/bots': async (user, { name, template, job }, { onboarding }) => { await onboarding.createBot(user.id, { name, template, job }); return { ok: true }; },
  // The bot is its name. Fields left out stay as they are; "" clears personality and greeting.
  'POST /api/bots/persona': async (user, { bot, ...changes }, { onboarding }) => {
    await onboarding.editBot(user.id, bot, changes);
    return { ok: true };
  },
  // The picture comes as base64 of the file; what is kept is a 512x512 PNG made from it.
  'POST /api/bots/avatar': async (user, { bot, image }, { onboarding }) => {
    if (typeof image !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(image)) throw new Refused('bad_image');
    await onboarding.setAvatar(user.id, bot, Buffer.from(image, 'base64'));
    return { ok: true };
  },
};
