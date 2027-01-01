// Migration 0079: a message sets each rule off once, and only while the rule, its bot and the bot's app are there. The database decides, whatever the gateway says.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { listMigrations, migrateDown, migrateUp, routineGrantsSql, RULE_LIMITS, RULE_ROUTINES, rulesSql, rulesUndoSql } from '@archie/db';
import { asService, openTestDb } from './helpers.js';

const SPEC = { on: 'mention', who: 'anyone', words: ['refund'], do: 'message' };
let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());
let n = 0;
async function world(at = db) {
  n += 1;
  const { rows: [{ id: userId }] } = await at.query('INSERT INTO users DEFAULT VALUES RETURNING id');
  const { rows: [{ id: botId }] } = await at.query("INSERT INTO bots (user_id, name, job, ready_at, home_channel) VALUES ($1, 'scout', 'x', now(), '{\"surface\":\"slack\"}') RETURNING id", [userId]);
  await at.query("INSERT INTO bot_slack_apps (bot_id, user_id, app_id, team_id, bot_user_id, app_name, version, channels) VALUES ($1, $2, $3, 'T1', 'U1', 'App', 3, true)", [botId, userId, `A${n}`]);
  const rule = async (spec = SPEC) => (await at.query("INSERT INTO triggers (bot_id, kind, spec) VALUES ($1, 'rule', $2) RETURNING id", [botId, JSON.stringify(spec)])).rows[0].id;
  const id = await rule();
  const fire = async (key = 'slack:C1:1', { rule: r = id, surface = 'slack', gen = 3, text = 'a refund', by = asService(at, 'gateway'), to = {} } = {}) =>
    (await by.query('SELECT rule_fire($1, $2, $3, $4, $5, $6, $7) AS came', [r, surface, gen, key, JSON.stringify({ surface, botId, gen, ...to }), text, false])).rows[0].came;
  const runs = async () => (await at.query('SELECT * FROM runs WHERE user_id = $1 ORDER BY created_at', [userId])).rows;
  const missed = async (r = id) => (await at.query('SELECT missed_at FROM triggers WHERE id = $1', [r])).rows[0].missed_at;
  const fill = (count, age, r = id) => at.query("INSERT INTO runs (user_id, bot_id, trigger_id, trigger_kind, event, status, created_at) SELECT $1, $2, $3, 'rule', '{}', 'succeeded', now() - $5::interval FROM generate_series(1, $4::int)", [userId, botId, r, count, age]);
  return { userId, botId, id, rule, fire, runs, missed, fill };
}

test('0079 is what packages/db builds', () => {
  const file = (name) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8');
  assert.equal(file('0079_rules.up.sql'), `${rulesSql()}\n${routineGrantsSql(RULE_ROUTINES)}`);
  assert.equal(file('0079_rules.down.sql'), rulesUndoSql());
});

test('a message sets a rule off once, however often it comes in, and each rule by itself', async () => {
  const w = await world();
  const other = await w.rule({ ...SPEC, words: [] });
  assert.deepEqual(await Promise.all([w.fire(), w.fire(), w.fire()]).then((r) => r.sort()), ['seen', 'seen', 'sent']);
  assert.equal(await w.fire(), 'seen');
  assert.equal(await w.fire('slack:C1:1', { rule: other }), 'sent');
  assert.equal(await w.fire('slack:C1:2'), 'sent');
  const runs = await w.runs();
  assert.equal(runs.length, 3);
  assert.deepEqual(runs[0].event, { kind: 'rule', first: w.id, spec: SPEC, last: false, news: { to: { surface: 'slack', botId: w.botId, gen: 3 }, text: 'a refund', own: false } });
  assert.equal((await db.query('SELECT next_run_at FROM triggers WHERE id = $1', [w.id])).rows[0].next_run_at, null, 'it never comes due by the clock');
  await w.fire('slack:C1:3', { text: 'x'.repeat(9000) });
  assert.equal((await w.runs()).at(-1).event.news.text.length, RULE_LIMITS.text);
});

test('what has to be judged first is where a worker from before that finds no place and no words, and goes as well when the run is over', async () => {
  const w = await world();
  const id = await w.rule({ ...SPEC, on: 'mention-about', about: 'late parcels' });
  assert.equal(await w.fire('a', { rule: id }), 'sent');
  const [{ event }] = await w.runs();
  assert.deepEqual(event.news, { unjudged: { to: { surface: 'slack', botId: w.botId, gen: 3 }, text: 'a refund', own: false } });
  await asService(db, 'worker').query("UPDATE runs SET status = 'cancelled' WHERE user_id = $1", [w.userId]);
  assert.equal((await w.runs())[0].event.news, undefined);
});

test('nothing comes of it once the rule, the bot or its app is not there as it was', async () => {
  for (const [what, sql] of Object.entries({
    paused: 'UPDATE triggers SET enabled = false WHERE bot_id = $1', cancelled: 'DELETE FROM triggers WHERE bot_id = $1', 'the bot is gone': 'UPDATE bots SET deleted_at = now() WHERE id = $1',
    'the account is going': 'UPDATE users SET deleting_at = now() WHERE id = (SELECT user_id FROM bots WHERE id = $1)', 'away': 'UPDATE users SET paused_at = now() WHERE id = (SELECT user_id FROM bots WHERE id = $1)',
    'another installation': 'UPDATE bot_slack_apps SET version = 4 WHERE bot_id = $1', 'channels off': 'UPDATE bot_slack_apps SET channels = false WHERE bot_id = $1',
    unlinked: "UPDATE bot_slack_apps SET status = 'disabled' WHERE bot_id = $1", 'something else than a rule': "UPDATE triggers SET kind = 'event' WHERE bot_id = $1",
  })) {
    const w = await world();
    await db.query(sql, [w.botId]);
    assert.equal(await w.fire(), 'off', what);
    assert.equal((await w.runs()).length, 0, what);
  }
  const w = await world();
  assert.equal(await w.fire('discord:1:1', { surface: 'discord' }), 'off', 'it has no app there');
  assert.equal(await w.fire('web:1:1', { surface: 'web' }), 'off');
  const other = await world();
  for (const to of [{ botId: other.botId }, { gen: 2 }, { surface: 'discord' }, { botId: undefined }]) assert.equal(await w.fire('slack:C1:9', { to }), 'off', `not where that was heard: ${JSON.stringify(to)}`);
});

test('beyond the limits nothing is sent, the last one says so, and the page can tell when it was', async () => {
  const w = await world();
  await w.fill(RULE_LIMITS.perRuleHour, '61 minutes');
  await w.fill(RULE_LIMITS.perRuleHour - 2, '5 minutes');
  assert.deepEqual([await w.fire('a'), await w.fire('b')], ['sent', 'sent']);
  assert.deepEqual((await w.runs()).slice(-2).map((r) => r.event.last), [false, true]);
  assert.equal(await w.missed(), null);
  assert.equal(await w.fire('c'), 'held');
  assert.ok(await w.missed());
  const other = await w.rule();
  assert.equal(await w.fire('c', { rule: other }), 'sent', 'the hour is each rule\'s own');
  const day = await world();
  await day.fill(RULE_LIMITS.perOwnerDay - 1, '2 hours');
  assert.equal(await day.fire('a'), 'sent');
  assert.equal((await day.runs()).at(-1).event.last, true, 'the last of the day too');
  assert.equal(await day.fire('b', { rule: await day.rule() }), 'held', 'the day is for all of them');
});

test('what somebody wrote goes when the run is over, also when it could not be sent', async () => {
  const w = await world();
  await w.fire('a');
  const worker = asService(db, 'worker');
  await worker.query("UPDATE runs SET status = 'succeeded' WHERE user_id = $1", [w.userId]);
  assert.equal((await w.runs())[0].event.news, undefined);
  await w.fire('b');
  await worker.query("UPDATE runs SET status = 'failed' WHERE user_id = $1 AND status = 'queued'", [w.userId]);
  assert.equal((await w.runs())[1].event.news, undefined);
});

test('pausing a rule while one of its messages fails to be sent: neither waits for the other', { skip: !process.env.TEST_DATABASE_URL && 'needs two connections (TEST_DATABASE_URL)' }, async () => {
  const w = await world();
  await w.fire('a');
  await db.query("UPDATE runs SET status = 'running', wake_state = 'dispatched' WHERE user_id = $1", [w.userId]);
  await db.transaction(async (tx) => {
    await tx.query('SELECT 1 FROM triggers WHERE id = $1 FOR UPDATE', [w.id]); // as pausing begins
    await asService(db, 'worker').transaction(async (other) => {
      await other.query("SET LOCAL lock_timeout = '2s'");
      await other.query("UPDATE runs SET status = 'failed', finished_at = now() WHERE user_id = $1", [w.userId]);
    });
    await tx.query("SELECT change_wake_trigger($1, NULL, 'pause', 'rule', $2, NULL, NULL, NULL, NULL)", [w.userId, w.id]);
  });
  assert.equal((await w.runs())[0].status, 'failed');
  assert.equal((await db.query('SELECT enabled FROM triggers WHERE id = $1', [w.id])).rows[0].enabled, false);
});

test('only the gateway may set one off, and it can read a rule but not when one was missed', async () => {
  const w = await world();
  for (const service of ['web', 'worker']) await assert.rejects(w.fire('a', { by: asService(db, service) }), { code: '42501' }, service);
  await assert.rejects(asService(db, 'gateway').query('SELECT missed_at FROM triggers'), { code: '42501' });
  assert.equal((await asService(db, 'gateway').query('SELECT spec FROM triggers WHERE id = $1', [w.id])).rows.length, 1);
});

test('undone, rules are gone, what waited is over, and everything else stays', async () => {
  const own = await openTestDb();
  try {
    await migrateUp(own);
    const w = await world(own);
    await w.fire('a');
    await own.query("INSERT INTO triggers (bot_id, kind, spec, next_run_at) VALUES ($1, 'schedule', '{}', now())", [w.botId]);
    await migrateDown(own, { steps: (await listMigrations()).filter((m) => m.version >= '0079').length });
    assert.deepEqual((await own.query('SELECT kind FROM triggers')).rows, [{ kind: 'schedule' }]);
    const [run] = await w.runs();
    assert.deepEqual([run.status, run.event.news], ['cancelled', undefined]);
    await assert.rejects(own.query("INSERT INTO triggers (bot_id, kind, spec) VALUES ($1, 'rule', '{}')", [w.botId]), { code: '23514' });
    await migrateUp(own);
    await w.rule();
  } finally { await own.close(); }
});
