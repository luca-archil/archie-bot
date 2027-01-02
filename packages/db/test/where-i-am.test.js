// Migration 0101: where somebody shared they are. Who it is used for is in packages/connectors/test/near-me.test.js.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createWhere, migrateUp, WHERE_HOURS, WHERE_STILL, whereIAmSql, whereIAmUndoSql } from '@archie/db';
import { asService, openTestDb } from './helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());
/** What the look-up would get (grants.near). */
const at = async (who) => (await db.query(`SELECT lat, lon FROM where_i_am WHERE user_id = $1 AND ${WHERE_STILL}`, [who])).rows[0] ?? null;
const person = async () => (await db.query('INSERT INTO users DEFAULT VALUES RETURNING id')).rows[0].id;

test('0101 is what packages/db builds', () => {
  const file = (name) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8');
  assert.deepEqual([file('0101_where_i_am.up.sql'), file('0101_where_i_am.down.sql')], [whereIAmSql(), whereIAmUndoSql()]);
});

test('only the latest place is kept, to about 100 m, for its person alone, and it goes when they say so', async () => {
  const where = createWhere(db);
  const [sam, kim] = [await person(), await person()];
  assert.deepEqual([await at(sam), await where.since(sam)], [null, null]);
  assert.equal(await where.share(sam, { lat: 52.5162746, lon: -13.3777041 }), true);
  assert.deepEqual(await at(sam), { lat: 52.516, lon: -13.378 });
  await where.share(sam, { lat: -0.0001, lon: 180 });
  assert.deepEqual(await at(sam), { lat: 0, lon: 180 });
  assert.equal((await db.query('SELECT 1 FROM where_i_am')).rows.length, 1);
  assert.ok(await where.since(sam) instanceof Date);
  assert.equal(await at(kim), null);
  for (const bad of [{}, { lat: 91, lon: 0 }, { lat: 0, lon: -180.1 }, { lat: NaN, lon: 0 }, { lat: '1', lon: 2 }, { lat: null, lon: 0 }]) assert.equal(await where.share(kim, bad), false, JSON.stringify(bad));
  await where.share(kim, { lat: 1, lon: 1 });
  await where.forget(sam);
  assert.deepEqual([await at(sam), await at(kim)], [null, { lat: 1, lon: 1 }]);
});

test('after a day it is not used, and then it is taken out; a later one counts again', async () => {
  const where = createWhere(db);
  const [old, fresh] = [await person(), await person()];
  for (const who of [old, fresh]) await where.share(who, { lat: 1, lon: 1 });
  const age = (who, minutes) => db.query(`UPDATE where_i_am SET shared_at = now() - interval '${WHERE_HOURS} hours' + make_interval(mins => $2) WHERE user_id = $1`, [who, minutes]);
  await age(old, -1);
  await age(fresh, 5);
  assert.deepEqual([await at(old), await where.since(old)], [null, null]);
  assert.ok(await at(fresh));
  await where.sweep();
  assert.deepEqual((await db.query('SELECT user_id FROM where_i_am WHERE user_id = ANY($1)', [[old, fresh]])).rows, [{ user_id: fresh }]);
  await where.share(old, { lat: 2, lon: 2 });
  assert.ok(await at(old));
});

test('a sign-in that ended meanwhile changes nothing, and an account that is being deleted keeps none', async () => {
  const where = createWhere(db);
  const sam = await person();
  const claim = async () => { throw new Error('signed out'); };
  await assert.rejects(where.share(sam, { lat: 1, lon: 1 }, { claim }), /signed out/);
  assert.equal(await at(sam), null);
  await where.share(sam, { lat: 1, lon: 1 });
  await assert.rejects(where.forget(sam, { claim }), /signed out/);
  assert.ok(await at(sam));
  const gone = await person();
  await db.query('UPDATE users SET deleting_at = now() WHERE id = $1', [gone]);
  assert.equal(await where.share(gone, { lat: 1, lon: 1 }), false);
  await db.query('DELETE FROM users WHERE id = $1', [sam]);
  assert.equal((await db.query('SELECT 1 FROM where_i_am WHERE user_id = $1', [sam])).rows.length, 0);
});

test('the programs that talk to chats and run the bots can\'t see it', async () => {
  assert.equal((await asService(db, 'web').query('SELECT count(*)::int AS n FROM where_i_am')).rows.length, 1);
  for (const service of ['worker', 'gateway']) for (const sql of ['SELECT lat FROM where_i_am', 'DELETE FROM where_i_am']) await assert.rejects(asService(db, service).query(sql), /permission denied/, service);
});
