// The browsers that get notifications: which program may read or write what, and what ends one.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { migrateUp } from '../src/index.js';
import { asService, openTestDb } from './helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());

const denied = { code: '42501' };
const person = async () => (await db.query('INSERT INTO users DEFAULT VALUES RETURNING id')).rows[0].id;
const session = (user, id, more = '') => db.query(`INSERT INTO web_sessions (id_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '1 day' ${more})`, [id, user]);
const add = (who, user, id) => who.query('INSERT INTO push_devices (session_hash, user_id, endpoint, p256dh, auth) VALUES ($1, $2, $3, $4, $5)', [id, user, `https://push.example/${id}`, 'p'.repeat(87), 'a'.repeat(22)]);

test('the page keeps the browsers, the worker only learns where to send, and only for a sign-in that lasts', async () => {
  const [web, worker, gateway] = ['web', 'worker', 'gateway'].map((role) => asService(db, role));
  const [user, other] = [await person(), await person()];
  for (const id of ['one', 'two', 'three']) { await session(user, id); await add(web, user, id); }
  await session(other, 'theirs');
  await add(web, other, 'theirs');
  const targets = async (u = user) => (await worker.query('SELECT endpoint FROM push_targets($1)', [u])).rows.map((r) => r.endpoint.split('/').pop()).sort();
  assert.deepEqual(await targets(), ['one', 'three', 'two']);

  for (const sql of ['SELECT 1 FROM push_devices', 'DELETE FROM push_devices', "UPDATE push_devices SET endpoint = ''"]) await assert.rejects(worker.query(sql), denied, sql);
  await assert.rejects(add(worker, user, 'one'), denied);
  for (const sql of ['SELECT 1 FROM push_devices', 'SELECT 1 FROM push_notices', 'SELECT push_gone(gen_random_uuid())']) await assert.rejects(gateway.query(sql), denied, sql);
  await assert.rejects(gateway.query('SELECT * FROM push_targets($1)', [user]), denied);
  await assert.rejects(web.query("UPDATE push_devices SET endpoint = ''"), denied, 'a browser is replaced, never changed');
  await assert.rejects(web.query("INSERT INTO push_notices (about, user_id) VALUES ('x', $1)", [user]), denied);

  await assert.rejects(web.query('SELECT 1 FROM push_notices'), denied);
  await db.query("UPDATE push_devices SET user_id = $1 WHERE session_hash = 'one'", [other]);
  assert.deepEqual([await targets(), await targets(other)], [['three', 'two'], ['theirs']], 'never one person\'s notifications to another\'s sign-in');
  await db.query("UPDATE push_devices SET user_id = $1 WHERE session_hash = 'one'", [user]);

  await db.query("UPDATE web_sessions SET expires_at = now() - interval '1 second' WHERE id_hash = 'one'");
  assert.deepEqual(await targets(), ['three', 'two'], 'not where the sign-in ran out');
  await web.query("DELETE FROM web_sessions WHERE id_hash = 'two'");
  assert.deepEqual(await targets(), ['three'], 'signing out ends it');
  assert.equal((await db.query("SELECT 1 FROM push_devices WHERE session_hash = 'two'")).rows.length, 0);
  const { id: before } = (await worker.query('SELECT id FROM push_targets($1)', [user])).rows[0];
  await web.query("DELETE FROM push_devices WHERE session_hash = 'three'");
  await add(web, user, 'three');
  await worker.query('SELECT push_gone($1)', [before]);
  assert.deepEqual(await targets(), ['three'], 'switched on again since: another one');
  await worker.query('SELECT push_gone(id) FROM push_targets($1)', [user]);
  assert.deepEqual([await targets(), await targets(other)], [[], ['theirs']]);

  const told = "INSERT INTO push_notices (about, user_id) VALUES ('ask:1', $1) ON CONFLICT DO NOTHING RETURNING 1";
  assert.deepEqual([(await worker.query(told, [other])).rows.length, (await worker.query(told, [other])).rows.length], [1, 0], 'once');
  await db.query('DELETE FROM users WHERE id = $1', [other]);
  assert.equal((await db.query('SELECT (SELECT count(*) FROM push_devices WHERE user_id = $1)::int + (SELECT count(*) FROM push_notices)::int AS n', [other])).rows[0].n, 0, 'nothing stays of an account that is gone');
});
