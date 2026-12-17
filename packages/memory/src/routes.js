import { createMemoryStore } from './store.js';

/** What the memory part of the web page does, always to the signed-in person's own facts. It gets them with GET /api/state. */
export function memoryRoutes() {
  const route = (fn) => (user, body, { db }) => fn(createMemoryStore(db), typeof user === 'string' ? user : user.id, body ?? {});
  const answer = (save) => route(async (store, userId, { id }) => await store.decide(userId, id, save) ?? { error: 'not_found' });
  return {
    'POST /api/memory/save': answer(true),
    'POST /api/memory/discard': answer(false),
    'POST /api/memory/forget': route(async (store, userId, { id }) => (await store.forget(userId, id) ? { ok: true } : { error: 'not_found' })),
  };
}
