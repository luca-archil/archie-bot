// The morning digest: the page switches it, the worker keeps and forgets what waits, and neither can do the other's part.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { digestSql, migrateUp } from '../src/index.js';
import { asService, openTestDb } from './helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());
const denied = { code: '42501' };
const id = async (sql, params) => (await db.query(`${sql} RETURNING id`, params)).rows[0].id;

test('migration 0069 is what the code writes', () => {
  assert.equal(readFileSync(new URL('../migrations/0069_digest.up.sql', import.meta.url), 'utf8'), digestSql());
});

test('who may do what, and all of it goes with the account', async () => {
  const [web, worker, gateway] = ['web', 'worker', 'gateway'].map((s) => asService(db, s));
  const [user, other] = [await id('INSERT INTO users DEFAULT VALUES'), await id('INSERT INTO users DEFAULT VALUES')];
  const [mine, theirs] = [await id("INSERT INTO bots (user_id, name, job) VALUES ($1, 'scout', 'x')", [user]), await id("INSERT INTO bots (user_id, name, job) VALUES ($1, 'scout', 'x')", [other])];
  await web.query("INSERT INTO digests (user_id, enabled, minute, surface, time_zone) VALUES ($1, true, 510, 'slack', 'UTC')", [user]);
  await web.query('INSERT INTO digest_bots (bot_id, user_id) VALUES ($1, $2)', [mine, user]);
  await assert.rejects(web.query('INSERT INTO digest_bots (bot_id, user_id) VALUES ($1, $2)', [theirs, user]), { code: '23503' }, 'somebody else\'s bot');
  for (const minute of [0, 1440]) await assert.rejects(web.query('UPDATE digests SET minute = $1', [minute]), { code: '23514' });

  const run = await id("INSERT INTO runs (user_id, bot_id, trigger_kind) VALUES ($1, $2, 'schedule')", [user, mine]);
  await worker.query("INSERT INTO digest_answers (run_id, user_id, bot_id, name, said, day, due_at) VALUES ($1, $2, $3, 'Scout', 'hello', '2027-01-04', now())", [run, user, mine]);
  await worker.query("UPDATE digests SET sent_on = '2027-01-04', claim_id = gen_random_uuid(), lease_until = now() WHERE user_id = $1", [user]);
  await worker.query('UPDATE digest_answers SET sent = 1, sent_to = gen_random_uuid(), trying = true');
  await assert.rejects(worker.query("UPDATE digest_answers SET said = 'x'"), denied);
  await assert.rejects(web.query('SELECT 1 FROM digest_answers'), denied, 'the page never shows what waits');
  await assert.rejects(worker.query('UPDATE digests SET enabled = false'), denied, 'what the owner chose');
  await assert.rejects(worker.query('DELETE FROM digest_bots'), denied);
  for (const table of ['digests', 'digest_bots', 'digest_answers']) await assert.rejects(gateway.query(`SELECT 1 FROM ${table}`), denied, table);

  await db.query('DELETE FROM users WHERE id = $1', [user]);
  for (const table of ['digests', 'digest_bots', 'digest_answers']) assert.equal((await db.query(`SELECT 1 FROM ${table}`)).rows.length, 0, table);
});
