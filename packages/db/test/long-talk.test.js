// Migration 0103: what the owner and a bot said is kept whole, up to TALK_LIMITS.text.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { listMigrations, migrateDown, migrateUp, talkLongSql, talkLongUndoSql, TALK_LIMITS } from '@archie/db';
import { openTestDb } from './helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());

test('0103 is what packages/db builds; undoing it keeps the beginning of the long ones and leaves the rest', async () => {
  const file = (name) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8');
  assert.deepEqual([file('0103_long_talk.up.sql'), file('0103_long_talk.down.sql')], [talkLongSql(), talkLongUndoSql()]);
  const { rows: [{ id: user }] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
  const { rows: [{ id: bot }] } = await db.query("INSERT INTO bots (user_id, name, job) VALUES ($1, 'pip', 'help') RETURNING id", [user]);
  const add = (said, answer) => db.query("INSERT INTO talk (user_id, bot_id, place, said, answer) VALUES ($1, $2, 'private', $3, $4)", [user, bot, said, answer]);
  const most = '😀'.repeat(TALK_LIMITS.text);
  await add(most, 'short');
  await add(null, most);
  await add('x'.repeat(2000), 'ok');
  for (const [said, answer] of [[`${most}x`, 'ok'], ['ok', `${most}x`]]) await assert.rejects(add(said, answer), { code: '23514' });
  const steps = (await listMigrations()).filter((m) => m.version >= '0103').length;
  await migrateDown(db, { steps });
  const cut = `${'😀'.repeat(1999)}…`;
  assert.deepEqual((await db.query('SELECT said, answer FROM talk ORDER BY id')).rows, [{ said: cut, answer: 'short' }, { said: null, answer: cut }, { said: 'x'.repeat(2000), answer: 'ok' }]);
  await assert.rejects(add('x'.repeat(2001), 'ok'), { code: '23514' });
  await migrateUp(db);
  await add(most, most);
});
