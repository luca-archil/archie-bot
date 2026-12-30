import { createTriggerStore, TriggerError, UUID } from './store.js';

export function triggerRoutes() {
  const handle = (run) => async (user, body, { db }) => {
    const store = createTriggerStore(db);
    const userId = typeof user === 'string' ? user : user.id;
    try { return await run(store, userId, body); } catch (err) {
      if (!(err instanceof TriggerError)) throw err;
      return { error: 'bad_trigger', message: err.message };
    }
  };
  const change = (operation) => handle(async (store, user, { id, kind }) => {
    if (!UUID.test(id)) throw new TriggerError('Trigger not found.');
    const result = await store[operation](user, kind, id);
    return result ? { ok: true, ...(operation === 'remove' ? {} : { trigger: result }) } : { error: 'not_found' };
  });
  return {
    'POST /api/triggers/list': handle(async (store, user, { kind, botId }) => {
      return { triggers: await store.list(user, kind, botId, { looks: true }) };
    }),
    'POST /api/triggers/create': handle(async (store, user, { botId, kind, ...input }) => {
      if (!UUID.test(botId)) throw new TriggerError('Bot not found.');
      const trigger = await store.create(user, botId, kind, input);
      return trigger ? { ok: true, trigger } : { error: 'not_found' };
    }),
    'POST /api/triggers/pause': change('pause'),
    'POST /api/triggers/resume': change('resume'),
    'POST /api/triggers/delete': change('remove'),
  };
}
