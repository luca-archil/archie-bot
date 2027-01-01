// Migration 0098: channels one of a bot's rules doesn't go in. The database decides, as it takes a message for the rule.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { listMigrations, migrateDown, migrateUp, ruleSkipsSql, ruleSkipsUndoSql } from '@archie/db';
import { asService, openTestDb } from './helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());
let n = 0;
async function world(at = db) {
  n += 1;
  const one = async (sql, params) => (await at.query(sql, params)).rows[0];
  const user = (await one('INSERT INTO users DEFAULT VALUES RETURNING id')).id;
  const bot = (await one(`INSERT INTO bots (user_id, name, job, ready_at, home_channel) VALUES ($1, 'scout', 'x', now(), '{"surface":"slack"}') RETURNING id`, [user])).id;
  await at.query("INSERT INTO bot_slack_apps (bot_id, user_id, app_id, team_id, bot_user_id, app_name, version, channels) VALUES ($1, $2, $3, 'T1', 'U1', 'App', 3, true)", [bot, user, `AS${n}`]);
  await at.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version) VALUES ($1, $2, $3, $4, 'App', 3)", [bot, user, `${n}000`, `${n}001`]);
  const rule = async (spec = {}, first = null, by = at) => (await by.query("INSERT INTO triggers (bot_id, kind, spec, first_id) VALUES ($1, 'rule', $2, $3) RETURNING id", [bot, { on: 'mention', do: 'message', ...spec }, first])).rows[0].id;
  const fire = async (id, key, channelId = 'C1', { surface = 'slack', by = asService(at, 'gateway') } = {}) => (await by.query("SELECT rule_fire($1, $2, 3, $3, $4, 'theirs', false) AS came",
    [id, surface, key, { surface, botId: bot, gen: 3, channelId, threadId: 't9' }])).rows[0].came;
  const skip = (id, channelId = 'C1', { surface = 'slack', by = asService(at, 'web'), of = bot } = {}) => by.query("INSERT INTO rule_skips (rule_id, bot_id, surface, channel_id, name) VALUES ($1, $2, $3, $4, 'general')", [id, of, surface, channelId]);
  const skips = async () => (await at.query("SELECT rule_id || ' ' || surface || ' ' || channel_id AS s FROM rule_skips WHERE bot_id = $1 ORDER BY 1", [bot])).rows.map((r) => r.s);
  const runs = async () => (await at.query('SELECT status, event, claim_id FROM runs WHERE user_id = $1 ORDER BY created_at, id', [user])).rows;
  return { user, bot, rule, fire, skip, skips, runs };
}

test('0098 is what packages/db builds', () => {
  const file = (name) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8');
  assert.deepEqual([file('0098_rule_skips.up.sql'), file('0098_rule_skips.down.sql')], [ruleSkipsSql(), ruleSkipsUndoSql()]);
});

test('a rule does not go in a channel it is off in, also in a thread there, and goes everywhere else as before', async () => {
  const w = await world();
  const [a, b] = [await w.rule(), await w.rule({ words: ['x'] })];
  await w.skip(a);
  assert.deepEqual([await w.fire(a, '1'), await w.fire(a, '2', 'C2'), await w.fire(b, '1'), await w.fire(a, '3', 'C1', { surface: 'discord' })], ['off', 'sent', 'sent', 'sent'], 'that rule, that channel, that app');
  assert.equal((await w.runs()).length, 3);
  await asService(db, 'web').query('DELETE FROM rule_skips WHERE rule_id = $1', [a]);
  assert.deepEqual([await w.fire(a, '4'), await w.fire(a, '4')], ['sent', 'seen'], 'on again, and once for each message');
});

test('what was waiting from that channel is ended and its words go, and nothing else', async () => {
  const w = await world();
  const ids = [await w.rule(), await w.rule({ on: 'mention-about', about: 'parcels' }), await w.rule({ on: 'mention-pass', do: 'pass' })];
  for (const id of ids) { await w.fire(id, '1'); await w.fire(id, '2', 'C2'); }
  await db.query("UPDATE runs SET status = 'running', claim_id = gen_random_uuid(), lease_until = now() + interval '1 minute' WHERE user_id = $1 AND trigger_id = $2 AND event::text LIKE '%C1%'", [w.user, ids[1]]);
  for (const id of ids) await w.skip(id);
  const runs = await w.runs();
  assert.equal(runs.filter((r) => r.status === 'cancelled' && !r.event.news && !r.claim_id).length, 3);
  assert.equal(runs.filter((r) => r.status !== 'cancelled' && JSON.stringify(r.event.news).includes('"C2"')).length, 3);
});

test('one that is being sent at that moment is left to end by itself', async () => {
  const w = await world();
  const id = await w.rule();
  await w.fire(id, '1');
  await db.query("UPDATE runs SET status = 'running', wake_state = 'dispatched', claim_id = gen_random_uuid() WHERE user_id = $1", [w.user]);
  await w.skip(id);
  const [run] = await w.runs();
  assert.deepEqual([run.status, Boolean(run.claim_id)], ['running', true]);
});

test('a changed rule stays off where it was; a deleted rule or bot leaves nothing', async () => {
  const w = await world();
  const old = await w.rule();
  await w.skip(old);
  const web = asService(db, 'web');
  const next = await web.transaction(async (tx) => { await tx.query('DELETE FROM triggers WHERE id = $1', [old]); return w.rule({ words: ['new'] }, old, tx); });
  assert.deepEqual([await w.skips(), await w.fire(next, '1'), await w.fire(next, '1', 'C2')], [[`${old} slack C1`], 'off', 'sent']);
  await w.skip(old, 'C3'); // by its first, as the page will
  await assert.rejects(w.skip(next, 'C4'), { code: '23503' }, 'not by its own id: it would do nothing');
  await web.query('DELETE FROM triggers WHERE id = $1', [next]);
  assert.deepEqual(await w.skips(), []);
  const other = await w.rule();
  await w.skip(other);
  await db.query('UPDATE bots SET deleted_at = now() WHERE id = $1', [w.bot]);
  assert.deepEqual(await w.skips(), []);
  await assert.rejects(w.skip(other), { code: '23503' });
});

test('only for a rule of that bot, and only the page can see or change them', async () => {
  const [w, x] = [await world(), await world()];
  const id = await w.rule();
  await assert.rejects(w.skip(id, 'C1', { of: x.bot }), { code: '23503' });
  const { rows: [{ id: wake }] } = await db.query("INSERT INTO triggers (bot_id, kind, spec) VALUES ($1, 'watch', '{}') RETURNING id", [w.bot]);
  await assert.rejects(w.skip(wake), { code: '23503' });
  for (const service of ['gateway', 'worker']) {
    for (const sql of ['SELECT name FROM rule_skips', 'DELETE FROM rule_skips']) await assert.rejects(asService(db, service).query(sql), /permission denied/);
    await assert.rejects(w.skip(id, 'C1', { by: asService(db, service) }), /permission denied/);
  }
});

test('a message that comes in while it is switched off there waits, and then finds it off', { skip: !process.env.TEST_DATABASE_URL && 'needs two connections (TEST_DATABASE_URL)' }, async () => {
  const w = await world();
  const id = await w.rule();
  let came;
  await asService(db, 'web').transaction(async (tx) => {
    await w.skip(id, 'C1', { by: tx });
    came = w.fire(id, '1');
    assert.equal(await Promise.race([came, new Promise((r) => { setTimeout(r, 300, 'waits'); })]), 'waits');
  });
  assert.equal(await came, 'off');
  assert.equal((await w.runs()).length, 0);
});

for (const first of ['the choice', 'the deletion']) test(`a choice saved while its bot is deleted, ${first} first: nothing of it is left`, { skip: !process.env.TEST_DATABASE_URL && 'needs two connections (TEST_DATABASE_URL)' }, async () => {
  const w = await world();
  const id = await w.rule();
  const remove = (by) => by.query('UPDATE bots SET deleted_at = now() WHERE id = $1', [w.bot]);
  const [one, two] = first === 'the choice' ? [(by) => w.skip(id, 'C1', { by }), remove] : [remove, (by) => w.skip(id, 'C1', { by })];
  let second;
  await asService(db, 'web').transaction(async (tx) => {
    await one(tx);
    second = two(asService(db, 'web')).then(() => 'done', (err) => err.code);
    assert.equal(await Promise.race([second, new Promise((r) => { setTimeout(r, 300, 'waits'); })]), 'waits');
  });
  assert.equal(await second, first === 'the choice' ? 'done' : '23503');
  assert.deepEqual(await w.skips(), []);
});

test('no way back to the version before while a rule is off somewhere; without one, every rule stays', async (t) => {
  const own = await openTestDb();
  t.after(() => own.close());
  await migrateUp(own);
  const steps = (await listMigrations()).filter((m) => m.version >= '0098').length;
  const w = await world(own);
  const id = await w.rule();
  await w.skip(id);
  await assert.rejects(migrateDown(own, { steps }), /still off in some channels/);
  assert.equal(await w.fire(id, '1'), 'off');
  await own.query('DELETE FROM rule_skips');
  await migrateDown(own, { steps });
  assert.equal((await own.query("SELECT to_regclass('rule_skips') AS t")).rows[0].t, null);
  assert.equal(await w.fire(id, '1'), 'sent');
  await own.query('DELETE FROM triggers WHERE id = $1', [id]);
  await migrateUp(own);
});
