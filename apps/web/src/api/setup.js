import { personaValue } from '@archie/core';
import { Refused } from '../onboarding.js';

/** The person's machine and bots. @type {Record<string, import('@archie/core').ApiHandler>} */
export const setup = {
  'POST /api/provision': async (user, body, { onboarding, claim }) => {
    onboarding.startMachine(user.id, { claim }).catch(() => {}); // logged there; the page sees it in the state
    return { ok: true };
  },
  'POST /api/bots': async (user, { name, template, job, personality, searches, yesFor }, { onboarding, claim }) => { const { keptOff } = await onboarding.createBot(user.id, { name, template, job, personality, searches, yesFor }, { claim }); return { ok: true, ...(keptOff && { keptOff }) }; },
  'POST /api/bots/export': async (user, { id }, { onboarding, claim }) => onboarding.exportBot(user.id, id, { claim }),
  'POST /api/bots/import': async (user, { name, job, personality, searches, yesFor, greeting, displayName, notes, plans }, { onboarding, claim }) => {
    const made = await onboarding.createBot(user.id, { name, job, personality, searches, yesFor, from: { greeting, displayName, notes, plans } }, { claim });
    return { ok: true, ...made };
  },
  // The bot is its name. Fields left out stay as they are; "" clears personality and greeting.
  // Undo gives the bot's id instead, and was: what these fields said when that was saved. Nothing is put back if one says something else by now.
  'POST /api/bots/persona': async (user, { bot, id, was, ...changes }, { onboarding, claim }) => {
    if (was === undefined) {
      if (id !== undefined) throw new Refused('bad_field');
      await onboarding.editBot(user.id, bot, changes, { claim });
    } else {
      if (!was || typeof was !== 'object' || Array.isArray(was) || Object.keys(changes).some((field) => typeof was[field] !== 'string')) throw new Refused('bad_value');
      await onboarding.editBot(user.id, id, changes, { claim, undo: true, was: Object.fromEntries(Object.keys(changes).map((field) => [field, personaValue(was[field])])) });
    }
    return { ok: true };
  },
  'POST /api/bots/pause': async (user, { on }, { onboarding, claim }) => {
    await onboarding.pauseBots(user.id, on, { claim });
    return { ok: true };
  },
  'POST /api/bots/delete': async (user, { id }, { onboarding, claim, allowed }) => {
    await onboarding.deleteBot(user.id, id, { claim, allowed });
    return { ok: true };
  },
  'POST /api/bots/guest-tool': async (user, { id, tool, on }, { onboarding, claim }) => {
    await onboarding.guestTool(user.id, id, tool, on === true, { claim });
    return { ok: true };
  },
  'POST /api/bots/read-channels': async (user, { id, on }, { onboarding, claim }) => {
    await onboarding.readChannels(user.id, id, on === true, { claim });
    return { ok: true };
  },
  'POST /api/bots/web-search': async (user, { id, on }, { onboarding, claim }) => {
    await onboarding.searchesWeb(user.id, id, on === true, { claim });
    return { ok: true };
  },
  'POST /api/bots/works-alone': async (user, { id, on }, { onboarding, claim }) => {
    await onboarding.worksAlone(user.id, id, on === true, { claim });
    return { ok: true };
  },
  'POST /api/bots/hand-offs': async (user, { id, on }, { onboarding, claim }) => {
    await onboarding.handsOff(user.id, id, on === true, { claim });
    return { ok: true };
  },
  'POST /api/bots/check-ins': async (user, { id, ...settings }, { onboarding, claim }) => {
    await onboarding.checkIns(user.id, id, settings, { claim });
    return { ok: true };
  },
  'POST /api/bots/guest-reminders': async (user, { id, on }, { onboarding, claim }) => {
    await onboarding.guestReminders(user.id, id, on, { claim });
    return { ok: true };
  },
  // What others are waiting to be reminded of. Cancelling one answers with what is left.
  'POST /api/bots/guest-reminders/list': async (user, { id }, { onboarding, claim }) => onboarding.waitingReminders(user.id, id, undefined, { claim }),
  'POST /api/bots/guest-reminders/cancel': async (user, { id, reminder }, { onboarding, claim }) => onboarding.waitingReminders(user.id, id, reminder ?? null, { claim }),
  // What a bot may do without asking ("Don't ask again" on a card). Stopping one answers with what is left.
  'POST /api/bots/without-asking/list': async (user, { id }, { onboarding, claim }) => onboarding.withoutAsking(user.id, id, undefined, { claim }),
  'POST /api/bots/without-asking/stop': async (user, { id, rule }, { onboarding, claim }) => onboarding.withoutAsking(user.id, id, rule ?? null, { claim }),
  'POST /api/bots/use': async (user, { id }, { onboarding, claim }) => onboarding.botUse(user.id, id, { claim }),
  'POST /api/bots/quiet': async (user, { bot }, { onboarding, claim }) => {
    const why = await onboarding.whyQuiet(user.id, bot);
    await claim(); // signed out or no longer invited while it was looked up: it isn't theirs to see any more
    return why;
  },
  // The bot's own Discord app: the token of an app its owner made in the developer portal. Only the app's name comes back.
  'POST /api/bots/discord-app': async (user, { bot, token }, { discordApps, claim }) => {
    if (!discordApps) throw new Refused('discord_off');
    const { appName, isPublic } = await discordApps.set(user.id, bot, token, { claim });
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
  'POST /api/bots/discord-app/permission': async (user, { id, version, permission, on }, { discordApps }) => {
    if (!discordApps) throw new Refused('discord_off');
    await discordApps.permit(user.id, { id, version }, permission, on === true);
    return { ok: true };
  },
  'POST /api/bots/discord-app/level': async (user, { id, version, permission, level }, { discordApps }) => {
    if (!discordApps) throw new Refused('discord_off');
    await discordApps.level(user.id, { id, version }, permission, level);
    return { ok: true };
  },
  // The bot's own Slack app: a filled-in link to make it, then its two tokens. Only the app's name comes back.
  'POST /api/bots/slack-app/link': async (user, { bot }, { slackApps }) => {
    if (!slackApps) throw new Refused('slack_off');
    return { ok: true, url: await slackApps.link(user.id, bot) };
  },
  'POST /api/bots/slack-app': async (user, { bot, botToken, appToken }, { slackApps, claim }) => {
    if (!slackApps) throw new Refused('slack_off');
    return { ok: true, ...await slackApps.set(user.id, bot, { botToken, appToken }, { claim }) };
  },
  'POST /api/bots/slack-app/remove': async (user, { bot }, { slackApps }) => {
    if (!slackApps) throw new Refused('slack_off');
    await slackApps.remove(user.id, bot);
    return { ok: true };
  },
  'POST /api/bots/slack-app/permission': async (user, { id, version, permission, on }, { slackApps }) => {
    if (!slackApps) throw new Refused('slack_off');
    await slackApps.permit(user.id, { id, version }, permission, on === true);
    return { ok: true };
  },
  'POST /api/bots/slack-app/level': async (user, { id, version, permission, level }, { slackApps }) => {
    if (!slackApps) throw new Refused('slack_off');
    await slackApps.level(user.id, { id, version }, permission, level);
    return { ok: true };
  },
  // What the bot has written down for itself. Forgetting takes a file, a line of its index or all, and answers with what is left.
  'POST /api/bots/memory': async (user, { id }, { onboarding, claim }) => onboarding.botMemory(user.id, id, null, { claim }),
  'POST /api/bots/memory/forget': async (user, { id, file, line, all }, { onboarding, claim }) => onboarding.botMemory(user.id, id, { file, line, all }, { claim }),
  // Its earlier points; what going back to one changes; going back to it.
  'POST /api/bots/undo': async (user, { id }, { onboarding, claim }) => onboarding.botUndo(user.id, id, {}, { claim }),
  'POST /api/bots/undo/look': async (user, { id, point }, { onboarding, claim }) => onboarding.botUndo(user.id, id, { look: point ?? null }, { claim }),
  'POST /api/bots/undo/go': async (user, { id, point, seen }, { onboarding, claim }) => onboarding.botUndo(user.id, id, { undo: point ?? null, seen }, { claim }),
  // What was said with the bot lately, by its owner; id: one exchange; all: everything of that place.
  'POST /api/bots/talk': async (user, { id }, { onboarding, claim }) => onboarding.botTalk(user.id, id, null, { claim }),
  'POST /api/bots/talk/forget': async (user, { bot, place, id, all }, { onboarding, claim }) => onboarding.botTalk(user.id, bot, { place, id, all }, { claim }),
  // The picture comes as base64 of the file, or as the name of one of archie's own drawings; what is kept is a 512x512 PNG made from it.
  'POST /api/bots/avatar': async (user, { bot, image, figure, background }, { onboarding, claim }) => {
    if (image === undefined && figure !== undefined) { await onboarding.setAvatar(user.id, bot, { figure, background }, { claim }); return { ok: true }; }
    if (typeof image !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(image)) throw new Refused('bad_image');
    await onboarding.setAvatar(user.id, bot, Buffer.from(image, 'base64'), { claim });
    return { ok: true };
  },
};
