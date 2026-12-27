// The numbers of other people's use: what the migration starts from, and who may touch them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { guestDaysSql, listMigrations, migrateDown, migrateUp } from '../src/index.js';
import { asService, openTestDb } from './helpers.js';

test('0047 starts from what is still remembered of others, by person and day; down and up again is clean', async () => {
  assert.equal(readFileSync('packages/db/migrations/0047_guest_days.up.sql', 'utf8'), guestDaysSql(), '0047 is what packages/db builds');
  const db = await openTestDb();
  try {
    await migrateUp(db);
    const { rows: [user] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
    const { rows: [bot] } = await db.query("INSERT INTO bots (user_id, name, job) VALUES ($1, 'scout', 'x') RETURNING id", [user.id]);
    const said = (place, who, ago) => db.query("INSERT INTO talk (user_id, bot_id, place, who, said, answer, created_at) VALUES ($1, $2, $3, $4, 'secret', 'answer', now() - $5 * interval '1 day')", [user.id, bot.id, place, who, ago]);
    for (const [place, who, ago] of [['discord:1:c1', 'g1', 0], ['discord:1:c2', 'g1', 0], ['discord:1:c1', 'g1', 3], ['slack:T1:C1', 'U1', 0], ['discord:1:c1', 'g1', 31], ['discord:1:c1', null, 0], ['private', null, 0]]) await said(place, who, ago);
    await migrateDown(db, { steps: (await listMigrations()).filter((m) => m.version >= '0047').length });
    await migrateUp(db);
    const counted = async () => (await db.query("SELECT surface, guest, (now() AT TIME ZONE 'UTC')::date - day AS ago, answers FROM guest_days ORDER BY surface, guest, ago")).rows.map(Object.values);
    assert.deepEqual(await counted(), [['discord', 'g1', 0, 2], ['discord', 'g1', 3, 1], ['slack', 'U1', 0, 1]], 'not the owner, not what the bot said by itself, not older');

    for (const sql of ["INSERT INTO guest_days (user_id, bot_id, day, surface, guest) VALUES ($1, $2, '2026-01-01', 'discord', 'x')", 'UPDATE guest_days SET answers = 9 WHERE user_id = $1 AND bot_id = $2', 'DELETE FROM guest_days WHERE user_id = $1 AND bot_id = $2']) {
      for (const service of ['web', 'gateway']) await assert.rejects(asService(db, service).query(sql, [user.id, bot.id]), { code: '42501' }, `${service}: ${sql}`);
    }
    await assert.rejects(asService(db, 'gateway').query('SELECT 1 FROM guest_days'), { code: '42501' });
    assert.equal((await asService(db, 'web').query('SELECT answers FROM guest_days')).rows.length, 3);
    await db.query('DELETE FROM bots WHERE id = $1', [bot.id]);
    assert.deepEqual(await counted(), []);
  } finally { await db.close(); }
});
