// Migration 0099: a bot its owner lets work on its own. How a call goes is in packages/connectors/test/relay.test.js.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { listMigrations, migrateDown, migrateUp, worksAloneSql, worksAloneUndoSql } from '@archie/db';
import { asService, openTestDb } from './helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());
const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const person = async () => (await one('INSERT INTO users DEFAULT VALUES RETURNING id')).id;
const botOf = async (user, name = 'scout') => (await one("INSERT INTO bots (user_id, name, job) VALUES ($1, $2, 'x') RETURNING id", [user, name])).id;
const turn = async (user, bot, on, by = 'web') => (await asService(db, by).query('SELECT bot_alone_set($1, $2, $3) AS on', [user, bot, on])).rows[0].on;

test('0099 is what packages/db builds', () => {
  const file = (name) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8');
  assert.deepEqual([file('0099_works_alone.up.sql'), file('0099_works_alone.down.sql')], [worksAloneSql(), worksAloneUndoSql()]);
});

test('off until its owner says so, one bot at a time, and nobody else\'s word counts', async () => {
  const [sam, kim] = [await person(), await person()];
  const [a, b] = [await botOf(sam), await botOf(sam, 'writer')];
  assert.deepEqual([await turn(sam, a, null), await turn(sam, b, null)], [false, false]);
  assert.equal(await turn(kim, a, true), null);
  assert.deepEqual([await turn(sam, a, true, 'gateway'), await turn(sam, a, null), await turn(sam, b, null)], [true, true, false]);
  const { id } = await one('SELECT id FROM bot_alone WHERE bot_id = $1', [a]);
  await turn(sam, a, true);
  assert.equal((await one('SELECT id FROM bot_alone WHERE bot_id = $1', [a])).id, id, 'on twice is once');
  await turn(sam, a, false);
  await turn(sam, a, true);
  assert.notEqual((await one('SELECT id FROM bot_alone WHERE bot_id = $1', [a])).id, id);
  await db.query('UPDATE bots SET deleted_at = now() WHERE id = $1', [a]);
  assert.equal(await turn(sam, a, null), null);
});

test('no program writes it but through that, and only the page and the gateway can', async () => {
  const user = await person();
  const bot = await botOf(user);
  for (const service of ['web', 'worker', 'gateway']) {
    await assert.rejects(asService(db, service).query('INSERT INTO bot_alone (bot_id) VALUES ($1)', [bot]), /permission denied/, service);
    await assert.rejects(asService(db, service).query('DELETE FROM bot_alone'), /permission denied/, service);
  }
  await assert.rejects(turn(user, bot, true, 'worker'), /permission denied/);
});

test('undoing it takes all of it, and doing it again starts with every bot off', async (t) => {
  const own = await openTestDb();
  t.after(() => own.close());
  await migrateUp(own);
  const user = (await own.query('INSERT INTO users DEFAULT VALUES RETURNING id')).rows[0].id;
  const bot = (await own.query("INSERT INTO bots (user_id, name, job) VALUES ($1, 'scout', 'x') RETURNING id", [user])).rows[0].id;
  await own.query('SELECT bot_alone_set($1, $2, true)', [user, bot]);
  await migrateDown(own, { steps: (await listMigrations()).filter((m) => m.version >= '0099').length });
  assert.equal((await own.query("SELECT to_regclass('bot_alone') AS is")).rows[0].is, null);
  await migrateUp(own);
  assert.equal((await own.query('SELECT 1 FROM bot_alone')).rows.length, 0);
});
