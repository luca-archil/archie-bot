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
  // The bot's own Discord app: the token of an app its owner made in the developer portal. Only the app's name comes back.
  'POST /api/bots/discord-app': async (user, { bot, token }, { discordApps }) => {
    if (!discordApps) throw new Refused('discord_off');
    const { appName, isPublic } = await discordApps.set(user.id, bot, token);
    return { ok: true, appName, isPublic };
  },
  'POST /api/bots/discord-app/remove': async (user, { bot }, { discordApps }) => {
    if (!discordApps) throw new Refused('discord_off');
    await discordApps.remove(user.id, bot);
    return { ok: true };
  },
  'POST /api/bots/discord-app/sync': async (user, { bot, on }, { discordApps }) => {
    if (!discordApps) throw new Refused('discord_off');
    await discordApps.syncProfile(user.id, bot, on === true);
    return { ok: true };
  },
  'POST /api/bots/discord-app/channel': async (user, { bot, channel, allow }, { discordApps }) => {
    if (!discordApps) throw new Refused('discord_off');
    await (allow === false ? discordApps.forbidChannel(user.id, bot, channel) : discordApps.allowChannel(user.id, bot, channel));
    return { ok: true };
  },
  // The picture comes as base64 of the file; what is kept is a 512x512 PNG made from it.
  'POST /api/bots/avatar': async (user, { bot, image }, { onboarding }) => {
    if (typeof image !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(image)) throw new Refused('bad_image');
    await onboarding.setAvatar(user.id, bot, Buffer.from(image, 'base64'));
    return { ok: true };
  },
};
