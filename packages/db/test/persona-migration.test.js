// 0015 (per-bot personas), written before it: skipped until the migration is here (WAITING in e2e terms).
// Checks behaviour, not column names: bots made before keep what they had, down removes only what 0015 added, up-down-up is clean.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { migrateUp, migrateDown, listMigrations } from '@archie/db';
import { openTestDb } from './helpers.js';

const landed = (await listMigrations()).some((m) => m.version === '0015');
const columns = async (db) => (await db.query("SELECT column_name AS c FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'bots' ORDER BY 1")).rows.map((r) => r.c);

test('0015: old bots keep everything, new fields start empty, down removes only what it added, and it repeats', { skip: landed ? false : 'WAITING for 0015 (per-bot personas)' }, async () => {
  const db = await openTestDb();
  try {
    await migrateUp(db);
    const later = (await listMigrations()).filter((m) => m.version >= '0015').length;
    await migrateDown(db, { steps: later });
    const without = await columns(db);
    const { rows: [user] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
    await db.query("INSERT INTO bots (user_id, name, job, icon) VALUES ($1, 'old', 'Answer about owls', 'owl')", [user.id]);
    await migrateUp(db);
    const old = (await db.query("SELECT * FROM bots WHERE name = 'old'")).rows[0];
    assert.deepEqual([old.name, old.job, old.icon], ['old', 'Answer about owls', 'owl']);
    const added = (await columns(db)).filter((c) => !without.includes(c));
    assert.ok(added.length >= 3, `0015 adds the persona fields (added: ${added})`);
    // 0040: whether an old bot ever had a tool isn't known, so it counts as having had one.
    assert.equal(old.had_tools, true);
    for (const c of added.filter((x) => x !== 'had_tools')) assert.ok(old[c] === null || old[c] === '' || old[c] === false || old[c] === 0 || (Array.isArray(old[c]) && !old[c].length), `${c} starts empty for an old bot`);
    await db.query("INSERT INTO bots (user_id, name, job) VALUES ($1, 'new', 'x')", [user.id]); // a bot made after works with no persona given
    await migrateDown(db, { steps: later });
    assert.deepEqual(await columns(db), without, 'down removes exactly what up added');
    const kept = (await db.query("SELECT name, job, icon FROM bots ORDER BY name")).rows;
    assert.deepEqual(kept, [{ name: 'new', job: 'x', icon: kept[0].icon }, { name: 'old', job: 'Answer about owls', icon: 'owl' }]);
    await migrateUp(db);
    await migrateDown(db, { steps: later });
    await migrateUp(db);
    assert.ok((await columns(db)).length > without.length, 'up, down, up is clean');
  } finally {
    await db.close();
  }
});
