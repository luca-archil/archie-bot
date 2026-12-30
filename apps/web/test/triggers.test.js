import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { migrateUp } from '@archie/db';
import { createHooks } from '@archie/triggers';
import { openTestDb } from '../../../packages/db/test/helpers.js';
import { openSession } from '../src/access.js';
import { createWeb } from '../src/server.js';

test('the registered web routes require a same-origin session and restrict trigger actions to its owner', async (t) => {
  const db = await openTestDb();
  t.after(() => db.close());
  await migrateUp(db);
  const person = async (externalId) => {
    const { rows: [user] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
    await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'slack', 'T1', $2)", [user.id, externalId]);
    return user.id;
  };
  const owner = await person('U1');
  const other = await person('U2');
  const { rows: [bot] } = await db.query("INSERT INTO bots (user_id, name) VALUES ($1, 'notes') RETURNING id", [owner]);
  const first = await openSession(db, owner);
  const second = await openSession(db, other);
  const origin = 'https://archie.example';
  const server = createWeb({ db, origin, oauth: {}, onboarding: {}, allowed: () => true });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const call = (action, body, session, from = origin) => fetch(`http://127.0.0.1:${server.address().port}/api/triggers/${action}`, {
    method: 'POST',
    headers: {
      origin: from,
      'content-type': 'application/json',
      ...(session ? { cookie: `__Host-archie_session=${session}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const input = { botId: bot.id, kind: 'schedule', when: 'every 6h', prompt: 'Read the inbox' };
  assert.equal((await call('create', input)).status, 401);
  assert.equal((await call('create', input, first, 'https://other.example')).status, 403);
  assert.deepEqual(await (await call('create', input, second)).json(), { error: 'not_found' });
  const created = await (await call('create', input, first)).json();
  assert.equal(created.ok, true);
  assert.equal(created.trigger.spec.when, 'every 6h');
  const trigger = { id: created.trigger.id, kind: 'schedule' };
  assert.deepEqual(await (await call('list', {}, second)).json(), { triggers: [] });
  assert.deepEqual(await (await call('pause', trigger, second)).json(), { error: 'not_found' });
  assert.equal((await (await call('pause', trigger, first)).json()).trigger.enabled, false);
  assert.deepEqual(await (await call('delete', trigger, first)).json(), { ok: true });
});

test('a link is made by its signed-in owner, works at the way in without a session, and is told to nobody else', async (t) => {
  const db = await openTestDb();
  t.after(() => db.close());
  await migrateUp(db);
  const person = async (id) => {
    const { rows: [user] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
    await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'slack', 'T1', $2)", [user.id, id]);
    return user.id;
  };
  const [owner, other] = [await person('U1'), await person('U2')];
  const { rows: [bot] } = await db.query(`INSERT INTO bots (user_id, name, ready_at, home_channel) VALUES ($1, 'notes', now(), '{"surface":"slack","workspaceId":"T1","channelId":"D1"}') RETURNING id`, [owner]);
  const [mine, theirs] = [await openSession(db, owner), await openSession(db, other)];
  const origin = 'https://archie.example';
  const serve = async (hooks) => {
    const server = createWeb({ db, origin, oauth: {}, onboarding: {}, allowed: () => true, hooks });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}`;
    return { base, call: (path, body, session, from = origin) => fetch(`${base}${path}`, { method: 'POST', headers: { origin: from, 'content-type': 'application/json', ...(session && { cookie: `__Host-archie_session=${session}` }) }, body: JSON.stringify(body) }) };
  };
  const { base, call } = await serve(createHooks({ db, allowed: () => true }));
  const input = { botId: bot.id, prompt: 'Say who wrote' };
  assert.equal((await call('/api/hooks/create', input)).status, 401);
  assert.equal((await call('/api/hooks/create', input, mine, 'https://other.example')).status, 403);
  assert.deepEqual(await (await call('/api/hooks/create', input, theirs)).json(), { error: 'not_found' });
  assert.equal((await (await call('/api/hooks/create', { ...input, prompt: 7 }, mine)).json()).error, 'bad_trigger');
  const { ok, id, url } = await (await call('/api/hooks/create', input, mine)).json();
  assert.ok(ok && url.startsWith(`${origin}/hook/`));
  const push = (link) => fetch(link.replace(origin, base), { method: 'POST', body: 'hello' }).then((r) => r.status);
  assert.equal(await push(url), 202);
  const list = await (await call('/api/triggers/list', {}, mine)).text();
  assert.ok(list.includes(id) && !list.includes(url.split('/').pop()), 'the list never has the address');
  for (const path of ['renew', 'resume']) assert.deepEqual(await (await call(`/api/hooks/${path}`, { id }, theirs)).json(), { error: 'not_found' });
  const next = await (await call('/api/hooks/renew', { id }, mine)).json();
  assert.deepEqual([await push(url), await push(next.url)], [404, 202]);
  assert.equal((await (await call('/api/triggers/pause', { id, kind: 'hook' }, mine)).json()).ok, true);
  assert.equal(await push(next.url), 404);
  assert.deepEqual(await (await call('/api/hooks/resume', { id }, mine)).json(), { ok: true });
  assert.equal(await push(next.url), 202);
  const off = await serve(null);
  assert.deepEqual(await (await off.call('/api/hooks/create', input, mine)).json(), { error: 'hooks_off' });
  assert.equal(await push(next.url.replace(origin, off.base)), 404);
  assert.deepEqual(await (await call('/api/triggers/delete', { id, kind: 'hook' }, mine)).json(), { ok: true });
  assert.equal(await push(next.url), 404);
});
