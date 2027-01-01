// Migration 0083: a rule's run becomes one reminder or none, for its worker alone, and not too many of them.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { listMigrations, migrateDown, migrateUp, REMINDER_PRESS_ROUTINES, routineGrantsSql, RULE_REMIND_ROUTINES, RULE_REMINDERS, ruleRemindSql, ruleRemindUndoSql } from '@archie/db';
import { asService, openTestDb } from './helpers.js';

const SPEC = { on: 'mention', who: 'anyone', words: [], do: 'remind', later: 'hour' };
const TO = { surface: 'discord', workspaceId: '1', channelId: 'c9', gen: 1, react: { channelId: 'c9', messageId: '5' } };
let apps = 1000;
let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());

async function world(at = db, zone = null) {
  const { rows: [{ id: userId }] } = await at.query('INSERT INTO users (time_zone) VALUES ($1) RETURNING id', [zone]);
  const { rows: [{ id: botId }] } = await at.query("INSERT INTO bots (user_id, name, job, ready_at) VALUES ($1, 'scout', 'x', now()) RETURNING id", [userId]);
  const rule = async (spec = SPEC) => (await at.query("INSERT INTO triggers (bot_id, kind, spec) VALUES ($1, 'rule', $2) RETURNING id", [botId, JSON.stringify(spec)])).rows[0].id;
  const id = await rule();
  const app = String(apps += 1);
  await at.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version, status) VALUES ($1, $2, $3, $3, 'App', 1, 'ok')", [botId, userId, app]);
  await at.query("INSERT INTO bot_slack_apps (bot_id, user_id, app_id, bot_user_id, app_name, team_id, version, status, channels) VALUES ($1, $2, $3, $4, 'App', $5, 1, 'ok', true)", [botId, userId, `A${app}`, `U${app}`, `T${app}`]);
  const run = async ({ spec = SPEC, created = new Date(), status = 'running', kind = 'rule', to = TO } = {}) => {
    await at.query("UPDATE runs SET status = 'failed' WHERE bot_id = $1 AND status = 'running'", [botId]); // a bot does one thing at a time
    return (await at.query(`INSERT INTO runs (user_id, bot_id, trigger_id, trigger_kind, event, status, claim_id, lease_until, created_at)
    VALUES ($1, $2, $3, $4, $5, $6, gen_random_uuid(), now() + interval '1 minute', $7) RETURNING id, claim_id AS claim`, [userId, botId, id, kind, JSON.stringify({ kind: 'rule', spec, news: { to, text: 'x', own: false } }), status, created])).rows[0];
  };
  const remind = async (r, by = 'worker') => (await asService(at, by).query('SELECT status, due FROM rule_remind($1, $2, $3)', [r.id, r.claim, 'look at it'])).rows[0];
  const set = async () => (await at.query("SELECT * FROM triggers WHERE bot_id = $1 AND kind = 'task' ORDER BY created_at", [botId])).rows;
  const status = async (r) => (await at.query('SELECT status FROM runs WHERE id = $1', [r.id])).rows[0].status;
  return { userId, botId, id, rule, run, remind, set, status };
}

test('0083 is what packages/db builds', () => {
  const file = (name) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8');
  assert.equal(file('0083_rule_remind.up.sql'), `${ruleRemindSql()}\n${routineGrantsSql([...RULE_REMIND_ROUTINES, ...REMINDER_PRESS_ROUTINES])}`);
  assert.equal(file('0083_rule_remind.down.sql'), ruleRemindUndoSql());
});

test('one reminder for a run, however often it is asked for, and the run is over with it', async () => {
  const w = await world();
  const r = await w.run();
  const all = await Promise.all([w.remind(r), w.remind(r), w.remind(r)]);
  assert.deepEqual(all.map((x) => x.status).sort(), ['over', 'over', 'set']);
  const [set, ...more] = await w.set();
  assert.equal(more.length, 0);
  assert.deepEqual(set.spec, { due: set.next_run_at.toISOString(), prompt: 'look at it', say: true, rule: w.id, from: TO });
  assert.equal(await w.status(r), 'succeeded');
});

test('only its worker, while the run is its own, for a rule that reminds', async () => {
  const w = await world();
  const r = await w.run();
  for (const by of ['gateway', 'web']) await assert.rejects(w.remind(r, by), /permission denied/, by);
  assert.equal((await w.remind({ ...r, claim: randomUUID() })).status, 'over', 'another claim');
  for (const o of [{ status: 'queued' }, { status: 'cancelled' }, { spec: { ...SPEC, do: 'message' } }, { kind: 'watch' }]) assert.equal((await w.remind(await w.run(o))).status, 'over', JSON.stringify(o));
  const late = await w.run();
  await db.query("UPDATE runs SET lease_until = now() - interval '1 second' WHERE id = $1", [late.id]);
  assert.equal((await w.remind(late)).status, 'over');
  const stopped = await w.run();
  await db.query('UPDATE runs SET stop_asked_at = now() WHERE id = $1', [stopped.id]);
  assert.equal((await w.remind(stopped)).status, 'stop');
  assert.equal((await w.remind(await w.run({ spec: { ...SPEC, later: 'never' } }))).status, 'off');
  const paused = await w.run();
  await db.query("SELECT change_wake_trigger($1, NULL, 'pause', 'rule', $2, NULL, NULL, NULL, NULL)", [w.userId, w.id]);
  assert.equal((await w.remind(paused)).status, 'over', 'pausing the rule took it back');
  const other = await w.run();
  await db.query('UPDATE users SET paused_at = now() WHERE id = $1', [w.userId]);
  assert.equal((await w.remind(other)).status, 'off');
  await db.query('UPDATE users SET paused_at = NULL WHERE id = $1', [w.userId]);
  await db.query('UPDATE bots SET deleted_at = now() WHERE id = $1', [w.botId]);
  assert.equal((await w.remind(other)).status, 'off');
  assert.equal(await w.status(other), 'running', 'left for the worker to end');
  assert.deepEqual(await w.set(), []);
});

test('the time of day is theirs, also where the clocks change, and never one that has passed', async () => {
  // A Friday far ahead, 9:30 in the evening in New York, which is Saturday in UTC. The clocks there go back that Sunday (Nov 2, 2098).
  const created = new Date('2098-11-01T01:30:00Z');
  const due = async (zone, later) => { const w = await world(db, zone); return (await w.remind(await w.run({ created, spec: { ...SPEC, later } }))).due.toISOString(); };
  const zone = 'America/New_York';
  const local = (iso) => new Intl.DateTimeFormat('en-GB', { timeZone: zone, weekday: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
  assert.equal(await due(zone, 'hour'), '2098-11-01T02:30:00.000Z');
  assert.match(local(await due(zone, 'tomorrow')), /21:30/);
  assert.match(local(await due(zone, 'monday')), /Mon.*21:30/);
  assert.equal(await due(null, 'tomorrow'), '2098-11-02T01:30:00.000Z');
  assert.match(new Date(await due(null, 'monday')).toUTCString(), /^Mon.*01:30:00/);
  const w = await world();
  const old = (await w.remind(await w.run({ created: new Date(Date.now() - 5 * 3600e3) }))).due;
  assert.ok(Math.abs(old - Date.now()) < 65e3, 'one that waited too long comes at once');
  const monday = new Date('2098-11-03T12:00:00Z'); // from a Monday on, the next one
  const on = await world();
  const next = (await on.remind(await on.run({ created: monday, spec: { ...SPEC, later: 'monday' } }))).due;
  assert.ok(next > monday && new Date(next).getUTCDay() === 1);
});

test('only while the bot hears that channel through the app the message came in by', async () => {
  const w = await world();
  const off = async (to, why) => { const r = await w.run({ to }); assert.equal((await w.remind(r)).status, 'off', why); assert.equal(await w.status(r), 'running'); };
  const slack = { ...TO, surface: 'slack' };
  await off({ ...TO, gen: 2 }, 'another Discord app');
  await off({ ...slack, gen: 2 }, 'another Slack app');
  for (const to of [{}, { ...TO, surface: 'web' }, { ...TO, gen: undefined }]) await off(to, JSON.stringify(to));
  assert.equal((await w.remind(await w.run({ to: slack }))).status, 'set');
  await db.query('UPDATE bot_slack_apps SET channels = false WHERE bot_id = $1', [w.botId]);
  await off(slack, 'channels are off');
  assert.equal((await w.remind(await w.run())).status, 'set', 'Discord still');
  await db.query("UPDATE bot_discord_apps SET status = 'left' WHERE bot_id = $1", [w.botId]).catch(() => db.query('DELETE FROM bot_discord_apps WHERE bot_id = $1', [w.botId]));
  await off(TO, 'no app');
});

test('not more than so many in a day, by when they were set, for each bot', async () => {
  const w = await world();
  const yesterday = new Date(Date.now() - 30 * 3600e3);
  for (let i = 0; i < RULE_REMINDERS; i += 1) assert.equal((await w.remind(await w.run({ created: yesterday }))).status, 'set', 'an old one, set now');
  await db.query("UPDATE triggers SET next_run_at = NULL WHERE kind = 'task' AND bot_id = $1", [w.botId]);
  assert.equal((await w.remind(await w.run())).status, 'full', 'though none waits any more');
  await db.query("UPDATE runs SET finished_at = now() - interval '25 hours' WHERE user_id = $1 AND status = 'succeeded'", [w.userId]);
  assert.equal((await w.remind(await w.run())).status, 'set');
  const other = await world();
  assert.equal((await other.remind(await other.run())).status, 'set');
});

test('one that had to wait counts from when it was set, not from when it was asked for', { skip: !process.env.TEST_DATABASE_URL && 'needs two connections (TEST_DATABASE_URL)' }, async () => {
  const w = await world();
  const run = await w.run();
  let setting;
  let freed;
  await db.transaction(async (tx) => {
    await tx.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [w.userId]);
    setting = w.remind(run);
    await new Promise((r) => { setTimeout(r, 700); });
    freed = (await tx.query('SELECT clock_timestamp() AS at')).rows[0].at;
  });
  assert.equal((await setting).status, 'set');
  assert.ok((await db.query('SELECT finished_at >= $2 AS after FROM runs WHERE id = $1', [run.id ?? run, freed])).rows[0].after);
});

test('nor waiting at once, also while they are on their way, each counted once', async () => {
  const w = await world();
  for (let i = 0; i < RULE_REMINDERS; i += 1) assert.equal((await w.remind(await w.run())).status, 'set');
  await db.query("UPDATE runs SET finished_at = now() - interval '25 hours' WHERE user_id = $1 AND status = 'succeeded'", [w.userId]);
  assert.equal((await w.remind(await w.run())).status, 'full', 'they all wait');
  // As the picker does it: no next time any more, and a run.
  const [first, ...rest] = await w.set();
  for (const t of [first, ...rest]) {
    await db.query('UPDATE triggers SET next_run_at = NULL, enabled = false WHERE id = $1', [t.id]);
    await db.query("INSERT INTO runs (user_id, bot_id, trigger_id, trigger_kind, event) VALUES ($1, $2, $3, 'task', '{}')", [w.userId, w.botId, t.id]);
  }
  assert.equal((await w.remind(await w.run())).status, 'full', 'they are all queued');
  await db.query("UPDATE runs SET status = 'succeeded', finished_at = now() WHERE trigger_id = $1", [first.id]);
  assert.equal((await w.remind(await w.run())).status, 'set', 'one was sent');
  assert.equal((await w.remind(await w.run())).status, 'full');
});

test('undoing it takes those rules and what waits for them, and leaves the reminders and other rules', async () => {
  const own = await openTestDb();
  try {
    await migrateUp(own);
    const w = await world(own);
    await w.remind(await w.run());
    const waiting = await w.run({ status: 'queued' });
    const other = await w.rule({ ...SPEC, do: 'message', later: undefined });
    await migrateDown(own, { steps: (await listMigrations()).filter((m) => m.version >= '0083').length });
    assert.equal(await w.status(waiting), 'cancelled');
    assert.equal((await w.set()).length, 1);
    assert.deepEqual((await own.query("SELECT id FROM triggers WHERE kind = 'rule'")).rows, [{ id: other }]);
    await migrateUp(own);
  } finally { await own.close(); }
});
