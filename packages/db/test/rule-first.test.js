// Migration 0095: a rule that took another's place goes by what that one has done.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { listMigrations, migrateDown, migrateUp, ruleFirstSql, ruleFirstUndoSql } from '@archie/db';
import { openTestDb } from './helpers.js';

test('0095 is what packages/db builds', () => {
  const file = (name) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8');
  assert.deepEqual([file('0095_rule_first.up.sql'), file('0095_rule_first.down.sql')], [ruleFirstSql(), ruleFirstUndoSql()]);
});

test('a rule from before it keeps what it has done, and going back a version keeps every rule', async (t) => {
  const db = await openTestDb();
  t.after(() => db.close());
  await migrateUp(db);
  const steps = (await listMigrations()).filter((m) => m.version >= '0095').length;
  await migrateDown(db, { steps });
  const one = async (sql, params) => (await db.query(sql, params)).rows[0];
  const user = (await one('INSERT INTO users DEFAULT VALUES RETURNING id')).id;
  const bot = (await one(`INSERT INTO bots (user_id, name, job, ready_at, home_channel) VALUES ($1, 'notes', 'x', now(), '{"surface":"slack"}') RETURNING id`, [user])).id;
  await db.query("INSERT INTO bot_slack_apps (bot_id, user_id, app_id, team_id, bot_user_id, app_name, version, channels) VALUES ($1, $2, 'AFIRST', 'T1', 'U1', 'App', 3, true)", [bot, user]);
  const add = async (first) => (await one(`INSERT INTO triggers (bot_id, kind, spec${first ? ', first_id' : ''}) VALUES ($1, 'rule', $2${first ? ', $3' : ''}) RETURNING id`, [bot, { on: 'mention', do: 'message' }, ...(first ? [first] : [])])).id;
  const fire = async (id, key) => (await one("SELECT rule_fire($1, 'slack', 3, $2, $3, 'theirs', false) AS came", [id, key, { surface: 'slack', botId: bot, gen: 3 }])).came;
  const old = await add();
  assert.equal(await fire(old, 'a'), 'sent');
  await migrateUp(db);
  assert.equal(await fire(old, 'a'), 'seen');
  const next = await add(old);
  assert.deepEqual([await fire(next, 'a'), await fire(next, 'b'), await fire(old, 'b')], ['seen', 'sent', 'seen']);
  await assert.rejects(db.query("INSERT INTO triggers (bot_id, kind, spec, first_id) VALUES ($1, 'task', '{}', $2)", [bot, old]), { code: '23514' });
  await migrateDown(db, { steps });
  assert.equal((await one('SELECT count(*)::int AS n FROM triggers')).n, 2);
  assert.equal(await fire(next, 'c'), 'sent');
  await migrateUp(db);
});
