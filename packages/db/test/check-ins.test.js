// The table of what a bot may write to its owner by itself: who may touch it, and what it holds an owner to.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkInsSql, migrateUp } from '../src/index.js';
import { asService, openTestDb } from './helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());

test('the web switches it, the worker only works on what is there, the gateway has no part in it; off unless said, and gone with the bot', async () => {
  assert.equal(readFileSync(new URL('../migrations/0053_check_ins.up.sql', import.meta.url), 'utf8'), checkInsSql());
  const { rows: [{ id: user }] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
  const { rows: [{ id: bot }] } = await db.query("INSERT INTO bots (user_id, name, job) VALUES ($1, 'a', 'x') RETURNING id", [user]);
  const add = (who) => who.query("INSERT INTO bot_check_ins (user_id, bot_id, time_zone) VALUES ($1, $2, 'UTC')", [user, bot]);
  const denied = { code: '42501' };
  for (const role of ['worker', 'gateway']) await assert.rejects(add(asService(db, role)), denied, role);
  await add(asService(db, 'web'));
  assert.deepEqual((await asService(db, 'worker').query('SELECT enabled, per_day, quiet_from, quiet_to FROM bot_check_ins')).rows, [{ enabled: false, per_day: 1, quiet_from: 21, quiet_to: 9 }]);
  await asService(db, 'worker').query('UPDATE bot_check_ins SET next_at = now()');
  for (const chosen of ['enabled = true', 'per_day = 3', 'quiet_from = 1', 'quiet_to = 1', "time_zone = 'Asia/Tokyo'", 'user_id = user_id']) await assert.rejects(asService(db, 'worker').query(`UPDATE bot_check_ins SET ${chosen}`), denied, chosen);
  await assert.rejects(asService(db, 'gateway').query('SELECT 1 FROM bot_check_ins'), denied);
  for (const role of ['web', 'worker']) await assert.rejects(asService(db, role).query('DELETE FROM bot_check_ins'), denied, role);
  for (const bad of ['per_day = 0', 'per_day = 4', 'quiet_from = 24', 'quiet_to = quiet_from', 'time_zone = NULL']) await assert.rejects(db.query(`UPDATE bot_check_ins SET ${bad}`), /violates/, bad);
  const { rows: [{ id: stranger }] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
  await assert.rejects(db.query('UPDATE bot_check_ins SET user_id = $1', [stranger]), /violates foreign key/);
  await db.query('DELETE FROM bots WHERE id = $1', [bot]);
  assert.equal((await db.query('SELECT 1 FROM bot_check_ins')).rowCount, 0);
});
