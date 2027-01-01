// Migration 0084: what a rule's messages have to be about is a short text, and the version before doesn't get such a rule, as it would act on every message.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { listMigrations, migrateDown, migrateUp, routineGrantsSql, ruleAboutSql, ruleAboutUndoSql, RULE_ROUTINES } from '@archie/db';
import { openTestDb } from './helpers.js';

test('0084 is what packages/db builds', () => {
  const file = (name) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8');
  assert.deepEqual([file('0084_rule_about.up.sql'), file('0084_rule_about.down.sql')], [`${ruleAboutSql()}\n${routineGrantsSql(RULE_ROUTINES)}`, ruleAboutUndoSql()]);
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
  const card = async (i, changes) => (await one("INSERT INTO asked_changes (user_id, bot_id, run_id, changes, says, expires_at) VALUES ($1, $2, $3, $4, 'x', now() + interval '1 day') RETURNING id", [user, bot, runs[i], changes])).id;
  const cards = [await card(0, { add: [{ kind: 'rule', spec: { on: 'mention' } }, { kind: 'rule', spec: { on: 'mention-about', about: 'x' } }] }), await card(1, { add: [{ kind: 'rule', spec: { on: 'mention' } }] })];
  await migrateDown(db, { steps: (await listMigrations()).filter((m) => m.version >= '0084').length });
  assert.deepEqual((await db.query('SELECT id FROM triggers')).rows, [{ id: ids[1] }]);
  const left = async (id) => { const r = await one('SELECT status, event FROM runs WHERE id = $1', [id]); return [r.status, r.event.news?.text]; };
  assert.deepEqual([await left(runs[0]), await left(runs[1])], [['cancelled', undefined], ['queued', 'theirs']]);
  const now = async (id) => (await one('SELECT status FROM asked_changes WHERE id = $1', [id])).status;
  assert.deepEqual([await now(cards[0]), await now(cards[1])], ['expired', 'pending'], 'a card that would set one is over');
  await migrateUp(db);
});

for (const during of ['a message is being taken in', 'a reminder is being set']) test(`going back while ${during}: neither stops the other, and that run is cancelled as well`, { skip: !process.env.TEST_DATABASE_URL && 'needs two connections (TEST_DATABASE_URL)' }, async (t) => {
  const db = await openTestDb();
  t.after(() => db.close());
  await migrateUp(db);
  const one = async (sql, params) => (await db.query(sql, params)).rows[0];
  const user = (await one('INSERT INTO users DEFAULT VALUES RETURNING id')).id;
  const bot = (await one(`INSERT INTO bots (user_id, name, job, ready_at, home_channel) VALUES ($1, 'notes', 'x', now(), '{"surface":"slack"}') RETURNING id`, [user])).id;
  await db.query("INSERT INTO bot_slack_apps (bot_id, user_id, app_id, team_id, bot_user_id, app_name, version, channels) VALUES ($1, $2, 'AUNDO', 'T1', 'U1', 'App', 3, true)", [bot, user]);
  const rule = (await one("INSERT INTO triggers (bot_id, kind, spec) VALUES ($1, 'rule', $2) RETURNING id", [bot, { on: 'mention-about', about: 'x' }])).id;
  const fire = (at, key, id = rule) => at.query("SELECT rule_fire($1, 'slack', 3, $2, $3, 'theirs', false) AS came", [id, key, { surface: 'slack', botId: bot, gen: 3 }]).then((r) => r.rows[0].came);
  const later = (await listMigrations()).filter((m) => m.version > '0084').length;
  if (later) await migrateDown(db, { steps: later }); // what came after has its own locks: this is about 0084's
  let down;
  const reminds = during.includes('reminder');
  if (reminds) assert.equal(await fire(db, 'a'), 'sent');
  await db.transaction(async (tx) => {
    if (reminds) { // as rule_remind begins
      await tx.query('SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE', [user]);
      await tx.query('SELECT 1 FROM runs WHERE bot_id = $1 FOR UPDATE', [bot]);
    } else assert.equal(await fire(tx, 'a'), 'sent');
    down = migrateDown(db, { steps: 1 });
    down.catch(() => {}); // looked at below
    for (let i = 0; ; i++) {
      if ((await tx.query("SELECT 1 FROM pg_locks WHERE NOT granted AND relation = 'users'::regclass")).rows.length) break; // the other connection may be the one that waits
      assert.ok(i < 300, 'it never waited');
      await new Promise((r) => { setTimeout(r, 10); });
    }
    await tx.query("SET LOCAL lock_timeout = '2s'");
    await tx.query('SELECT count(*) FROM triggers WHERE bot_id = $1', [bot]); // and goes on
  });
  await down;
  assert.equal(await fire(db, 'b'), 'off');
  assert.deepEqual((await db.query('SELECT status, event ? \'news\' AS kept FROM runs WHERE bot_id = $1', [bot])).rows, [{ status: 'cancelled', kept: false }]);
  // One that a program of the newer version sets even now: what comes in for it is still not where an older worker looks.
  const again = (await one("INSERT INTO triggers (bot_id, kind, spec) VALUES ($1, 'rule', $2) RETURNING id", [bot, { on: 'mention-about', about: 'x' }])).id;
  assert.equal(await fire(db, 'c', again), 'sent');
  assert.deepEqual(Object.keys((await one('SELECT event FROM runs WHERE trigger_id = $1', [again])).event.news), ['unjudged']);
});
