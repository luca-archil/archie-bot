// Migration 0089: what archie tells in fixed words of a page is gone with its run, and undoing it leaves nothing that the version before would ask Claude about.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { listMigrations, migrateDown, migrateUp } from '../src/index.js';
import { openTestDb } from './helpers.js';

test('a watch\'s news is dropped when its run is over, and undoing 0089 ends what is told in fixed words and nothing else', async (t) => {
  const db = await openTestDb();
  t.after(() => db.close());
  await migrateUp(db);
  const all = async (sql, params) => (await db.query(sql, params)).rows;
  const [{ id: user }] = await all('INSERT INTO users DEFAULT VALUES RETURNING id');
  const [{ id: bot }] = await all("INSERT INTO bots (user_id, name, ready_at) VALUES ($1, 'helper', now()) RETURNING id", [user]);
  const run = async (kind, event, status = 'queued') => (await all('INSERT INTO runs (user_id, bot_id, trigger_kind, event, status) VALUES ($1, $2, $3, $4, $5) RETURNING id', [user, bot, kind, event, status]))[0].id;
  const state = async (id) => (await all('SELECT status, event FROM runs WHERE id = $1', [id]))[0];
  const plain = { page: 'words', url: 'https://example.com/' };
  const event = { kind: 'watch', plain, news: { new: ['secret'] } };
  for (const status of ['succeeded', 'failed', 'cancelled']) {
    const id = await run('watch', event);
    await db.query("UPDATE runs SET status = 'running' WHERE id = $1", [id]);
    assert.deepEqual((await state(id)).event, event, 'there while it is needed');
    await db.query('UPDATE runs SET status = $2 WHERE id = $1', [id, status]);
    assert.deepEqual((await state(id)).event, { kind: 'watch', plain });
  }
  const claimed = async (kind, spec, claim) => (await all(`WITH t AS (INSERT INTO triggers (bot_id, kind, spec, next_run_at) VALUES ($1, $2, $3, now()) RETURNING id) SELECT id FROM t`, [bot, kind, spec]).then(([{ id }]) =>
    all("UPDATE triggers SET watch_claim = $2, next_run_at = now() + interval '1 hour' WHERE id = $1 RETURNING watch_claim, next_run_at > now() AS moved", [id, claim])))[0];
  const [before, knows] = ['11111111-1111-4111-8111-111111111111', '11111111-1111-8111-8111-111111111111'];
  for (const kind of ['watch', 'event']) {
    assert.deepEqual(await claimed(kind, { do: 'message' }, before), { watch_claim: null, moved: true }, 'no claim for a picker that doesn\'t know of these, and it isn\'t due for it again at once');
    assert.equal((await claimed(kind, { do: 'message' }, knows)).watch_claim, knows);
    assert.equal((await claimed(kind, { prompt: 'x' }, before)).watch_claim, before, 'the others as before');
  }
  await db.query('DELETE FROM triggers');
  const [page, mail, asks] = [await run('watch', event), await run('event', { kind: 'watch', plain: { what: 'mail' }, news: { facts: [] } }), await run('watch', { kind: 'watch', text: 'x' })];
  const trigger = async (kind, spec) => (await all('INSERT INTO triggers (bot_id, kind, spec, next_run_at) VALUES ($1, $2, $3, now()) RETURNING id', [bot, kind, spec]))[0].id;
  await trigger('watch', { url: 'https://x@example.com/', do: 'message' });
  await trigger('event', { what: 'mail', do: 'message' });
  const kept = await trigger('watch', { url: 'https://example.com/', prompt: 'x' });
  const card = async (add) => (await all("INSERT INTO asked_changes (user_id, bot_id, run_id, changes, says, expires_at) VALUES ($1, $2, $3, $4, 'x', now() + interval '1 day') RETURNING id", [user, bot, await run('message', {}), { add: [add] }]))[0].id;
  const cards = [await card({ kind: 'watch', spec: { do: 'message' } }), await card({ kind: 'watch', spec: { prompt: 'x' } }), await card({ kind: 'rule', spec: { do: 'message' } })];
  await migrateDown(db, { steps: (await listMigrations()).filter((m) => m.version >= '0089').length });
  assert.deepEqual([(await state(page)).status, (await state(mail)).status, (await state(asks)).status], ['cancelled', 'cancelled', 'queued']);
  assert.deepEqual((await state(page)).event, { kind: 'watch', plain });
  const now = new Map((await all('SELECT id, status FROM asked_changes')).map((c) => [c.id, c.status]));
  assert.deepEqual(cards.map((id) => now.get(id)), ['expired', 'pending', 'pending']);
  assert.deepEqual((await all('SELECT id FROM triggers')).map((r) => r.id), [kept]);
  await migrateUp(db);
});
