import { createHookStore, TriggerError } from '@archie/triggers';

/** Private links that wake a bot (packages/triggers/src/hooks.js). The answer to making one is the only place its address is ever shown. */
const handle = (run) => async (user, body, { db, claim, hooks, origin }) => {
  if (!hooks) return { error: 'hooks_off' };
  try {
    return await db.transaction(async (tx) => {
      await claim(tx); // still signed in, in the same transaction
      const made = await run(createHookStore(), tx, user.id, body);
      if (!made) return { error: 'not_found' };
      return { ok: true, ...(made.secret && { id: made.id, url: `${origin}/hook/${made.secret}` }) };
    });
  } catch (err) {
    if (!(err instanceof TriggerError)) throw err;
    return { error: 'bad_trigger', message: err.message };
  }
};

/** @type {Record<string, import('@archie/core').ApiHandler>} */
export const hooks = {
  'POST /api/hooks/create': handle((store, tx, user, { botId, prompt }) => store.create(tx, user, botId, prompt)),
  'POST /api/hooks/renew': handle((store, tx, user, { id }) => store.renew(tx, user, id)),
  'POST /api/hooks/resume': handle((store, tx, user, { id }) => store.resume(tx, user, id)),
};
