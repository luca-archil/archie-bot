/** Folders several of a person's bots work in. @type {Record<string, import('@archie/core').ApiHandler>} */
export const folders = {
  'POST /api/folders': async (user, { name, bots }, { onboarding, claim }) => { await onboarding.makeFolder(user.id, { name, bots }, { claim }); return { ok: true }; },
  'POST /api/folders/bot': async (user, { id, bot, on }, { onboarding, claim }) => { await onboarding.setFolderBot(user.id, { id, bot, on: on === true }, { claim }); return { ok: true }; },
  'POST /api/folders/delete': async (user, { id }, { onboarding, claim }) => { await onboarding.deleteFolder(user.id, { id }, { claim }); return { ok: true }; },
};
