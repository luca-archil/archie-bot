// Migration 0084: what a rule's messages have to be about is a short text, and the version before doesn't get such a rule, as it would act on every message.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { listMigrations, migrateDown, migrateUp, routineGrantsSql, ruleAboutSql, ruleAboutUndoSql, RULE_ROUTINES } from '@archie/db';
import { openTestDb } from './helpers.js';

test('0084 is what packages/db builds', () => {
  const file = (name) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8');
  assert.deepEqual([file('0084_rule_about.up.sql'), file('0084_rule_about.down.sql')], [ruleAboutSql(), ruleAboutUndoSql()].map((sql) => `${sql}\n${routineGrantsSql(RULE_ROUTINES)}`));
});

test('the topic is a short text or not there; going back a version takes those rules and what they had begun, and no others', async (t) => {
  const db = await openTestDb();
  t.after(() => db.close());
  await migrateUp(db);
  const one = async (sql, params) => (await db.query(sql, params)).rows[0];
  const user = (await one('INSERT INTO users DEFAULT VALUES RETURNING id')).id;
  const bot = (await one("INSERT INTO bots (user_id, name, job) VALUES ($1, 'notes', 'x') RETURNING id", [user])).id;
  const add = async (spec, kind = 'rule') => (await one('INSERT INTO triggers (bot_id, kind, spec) VALUES ($1, $2, $3) RETURNING id', [bot, kind, spec])).id;
  for (const about of ['', 'x'.repeat(201), 7, null, ['x']]) await assert.rejects(add({ on: 'mention-about', about }), { code: '23514' }, JSON.stringify(about));
  // Where it listens has a name that the version before doesn't know, always and only with a topic.
  for (const spec of [{ on: 'mention', about: 'x' }, { on: 'channel', about: 'x' }, { about: 'x' }, { on: 'mention-about' }, { on: 'channel-about' }]) await assert.rejects(add(spec), { code: '23514' }, JSON.stringify(spec));
  const ids = [await add({ on: 'mention-about', about: 'x'.repeat(200) }), await add({ on: 'mention' })];
  const runs = [];
  for (const [i, id] of ids.entries()) runs.push((await one("INSERT INTO runs (user_id, bot_id, trigger_id, trigger_kind, event) VALUES ($1, $2, $3, 'rule', $4) RETURNING id", [user, bot, id, { kind: 'rule', spec: i ? {} : { about: 'x' }, news: { text: 'theirs' } }])).id);
  await migrateDown(db, { steps: (await listMigrations()).filter((m) => m.version >= '0084').length });
  assert.deepEqual((await db.query('SELECT id FROM triggers')).rows, [{ id: ids[1] }]);
  const left = async (id) => { const r = await one('SELECT status, event FROM runs WHERE id = $1', [id]); return [r.status, r.event.news?.text]; };
  assert.deepEqual([await left(runs[0]), await left(runs[1])], [['cancelled', undefined], ['queued', 'theirs']]);
  await migrateUp(db);
});
