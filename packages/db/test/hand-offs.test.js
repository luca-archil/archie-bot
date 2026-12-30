// A job from one bot to another of the same owner: who may, and where it ends.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { askStop, HAND_OFFS, handOffsSql, migrateUp } from '../src/index.js';
import { asService, openTestDb } from './helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());
const EVENT = JSON.stringify({ kind: 'task', text: 'file it' });
const HOME = { surface: 'slack', workspaceId: 'T1', externalUserId: 'U1' };

async function world() {
  const worker = asService(db, 'worker');
  const person = async () => (await db.query("INSERT INTO users (time_zone) VALUES ('Asia/Tokyo') RETURNING id")).rows[0].id;
  const user = await person();
  const bot = async (name, { on = true, home = HOME, ready = true, owner = user } = {}) => (await db.query(
    'INSERT INTO bots (user_id, name, home_channel, ready_at, hands_off) VALUES ($1, $2, $3, CASE WHEN $4 THEN now() END, $5) RETURNING id', [owner, name, home && JSON.stringify(home), ready, on])).rows[0].id;
  /** A run the worker holds now. */
  const message = async (botId) => { await db.query("UPDATE runs SET status = 'succeeded', claim_id = NULL, lease_until = NULL WHERE bot_id = $1 AND status = 'running'", [botId]); return (await db.query(`INSERT INTO runs (user_id, bot_id, trigger_kind, event, status, claim_id, lease_until) VALUES ($1, $2, 'message', '{}', 'running', $3, now() + interval '5 minutes') RETURNING *`, [user, botId, randomUUID()])).rows[0]; };
  const hand = async (run, to, { claim = run.claim_id, daily = 20, as = worker } = {}) => (await as.query('SELECT bot_hand_off($1, $2, $3, $4, $5) AS how', [run.id, claim, to, EVENT, daily])).rows[0].how;
  const jobs = async (botId) => (await db.query('SELECT * FROM runs WHERE bot_id = $1 AND handed_from IS NOT NULL ORDER BY created_at', [botId])).rows;
  const start = async (run) => (await db.query("UPDATE runs SET status = 'running', claim_id = $2, lease_until = now() + interval '5 minutes' WHERE id = $1 RETURNING *", [run.id, randomUUID()])).rows[0];
  return { user, person, bot, message, hand, jobs, start };
}

test('a job is queued for the other bot as a run nobody asked for, and counts in its day', async () => {
  assert.equal(readFileSync(new URL('../migrations/0064_hand_offs.up.sql', import.meta.url), 'utf8'), handOffsSql());
  const w = await world();
  const [a, b] = [await w.bot('a'), await w.bot('b', { on: false })];
  const run = await w.message(a);
  assert.equal(await w.hand(run, b), 'done', 'only the bot that hands over needs the switch');
  const [job] = await w.jobs(b);
  assert.deepEqual([job.user_id, job.trigger_kind, job.trigger_id, job.reply_to, job.status, job.event, job.handed_from, job.handed_root, job.handed_path],
    [w.user, 'task', null, null, 'queued', JSON.parse(EVENT), run.id, run.id, [a]]);
  assert.deepEqual((await db.query("SELECT enqueued, day = timezone('Asia/Tokyo', now())::date AS today FROM background_run_days WHERE bot_id = $1", [b])).rows, [{ enqueued: 1, today: true }]);
  for (const service of ['gateway', 'web']) await assert.rejects(w.hand(run, b, { as: asService(db, service) }), { code: '42501' }, service);
});

test('nothing is queued without the switch, for somebody else\'s bot, one that is gone or has nowhere to answer, or by a run that is over', async () => {
  const w = await world();
  const [a, off, b] = [await w.bot('a'), await w.bot('off', { on: false }), await w.bot('b')];
  const run = await w.message(a);
  assert.equal(await w.hand(await w.message(off), b), 'off');
  const deleted = await w.bot('deleted');
  await db.query('UPDATE bots SET deleted_at = now() WHERE id = $1', [deleted]);
  for (const [to, how] of [[await w.bot('theirs', { owner: await w.person() }), 'gone'], [deleted, 'gone'], [await w.bot('half', { ready: false }), 'gone'], [randomUUID(), 'gone'],
    [await w.bot('homeless', { home: null }), 'home'], [await w.bot('public', { home: { surface: 'slack', workspaceId: 'T1', channelId: 'C1' } }), 'home']]) {
    assert.equal(await w.hand(run, to), how);
    assert.equal((await w.jobs(to)).length, 0);
  }
  assert.equal(await w.hand(run, b, { claim: randomUUID() }), 'lost');
  await db.query("UPDATE runs SET lease_until = now() - interval '1 second' WHERE id = $1", [run.id]);
  assert.equal(await w.hand(run, b), 'lost');
  assert.equal((await w.jobs(b)).length, 0);
});

test('no job goes back to a bot that had a part in it, and it is handed on three times at most', async () => {
  const w = await world();
  const bots = [];
  for (const name of ['a', 'b', 'c', 'd', 'e']) bots.push(await w.bot(name));
  let run = await w.message(bots[0]);
  assert.equal(await w.hand(run, bots[0]), 'loop', 'nor to itself');
  for (let i = 1; i <= HAND_OFFS.deep; i++) {
    assert.equal(await w.hand(run, bots[i]), 'done');
    run = await w.start((await w.jobs(bots[i]))[0]);
    for (const before of bots.slice(0, i + 1)) assert.equal(await w.hand(run, before), 'loop');
  }
  assert.deepEqual(run.handed_path, bots.slice(0, 3));
  assert.equal(await w.hand(run, bots[4]), 'deep');
});

test('two jobs from one answer, five from one start, and none past the other bot\'s day', async () => {
  const w = await world();
  const bots = [];
  for (const name of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) bots.push(await w.bot(name));
  const [a, b, c, d, e, f, g] = bots;
  const run = await w.message(a);
  assert.deepEqual([await w.hand(run, b), await w.hand(run, c), await w.hand(run, d)], ['done', 'done', 'many']);
  const [ofB, ofC] = [await w.start((await w.jobs(b))[0]), await w.start((await w.jobs(c))[0])];
  assert.deepEqual([await w.hand(ofB, d), await w.hand(ofB, e), await w.hand(ofC, f), await w.hand(ofC, g)], ['done', 'done', 'done', 'many'], 'the sixth of one start');
  const other = await w.message(a);
  assert.equal(await w.hand(other, g, { daily: 1 }), 'done', 'another start has its own five');
  assert.equal(await w.hand(await w.message(a), g, { daily: 1 }), 'full');
  assert.equal((await w.jobs(g)).length, 1);
});

test('a bot given a job by one with tools counts as having had tools', async () => {
  const w = await world();
  const [a, b, c] = [await w.bot('a'), await w.bot('b'), await w.bot('c')];
  const had = async (id) => (await db.query('SELECT had_tools FROM bots WHERE id = $1', [id])).rows[0].had_tools;
  await w.hand(await w.message(a), b);
  assert.equal(await had(b), false);
  await db.query('UPDATE bots SET had_tools = true WHERE id = $1', [a]);
  await w.hand(await w.message(a), c);
  assert.equal(await had(c), true);
});

test('a claim that runs out while the hand-off waits queues nothing, and doesn\'t use up a run of the day', async () => {
  const w = await world();
  const [a, b] = [await w.bot('a'), await w.bot('b')];
  const run = await w.message(a);
  await db.query('UPDATE bots SET had_tools = true WHERE id = $1', [a]);
  // Stands in for another session's lock: counting the day takes longer than the claim still has.
  await db.query(`CREATE FUNCTION slow_day() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN PERFORM pg_sleep(0.6); RETURN NEW; END $f$`);
  await db.query(`CREATE TRIGGER slow_day BEFORE INSERT ON background_run_days FOR EACH ROW EXECUTE FUNCTION slow_day()`);
  try {
    await db.query("UPDATE runs SET lease_until = clock_timestamp() + interval '300 milliseconds' WHERE id = $1", [run.id]);
    assert.equal(await w.hand(run, b), 'lost');
  } finally { await db.query('DROP TRIGGER slow_day ON background_run_days'); await db.query('DROP FUNCTION slow_day()'); }
  assert.equal((await w.jobs(b)).length, 0);
  assert.equal((await db.query('SELECT 1 FROM background_run_days WHERE bot_id = $1', [b])).rowCount, 0);
  assert.equal((await db.query('SELECT had_tools FROM bots WHERE id = $1', [b])).rows[0].had_tools, false);
  await db.query("UPDATE runs SET lease_until = clock_timestamp() + interval '5 minutes' WHERE id = $1", [run.id]);
  assert.equal(await w.hand(run, b), 'done');
});

test('a run its owner stopped hands nothing over, and uses up no run of the day', async () => {
  const w = await world();
  const [a, b] = [await w.bot('a'), await w.bot('b')];
  const run = await w.message(a);
  assert.equal(await askStop(asService(db, 'gateway'), { userId: w.user, botId: a }), true);
  assert.equal(await w.hand(run, b), 'stopped');
  assert.equal((await w.jobs(b)).length, 0);
  assert.equal((await db.query('SELECT 1 FROM background_run_days WHERE bot_id = $1', [b])).rowCount, 0);
});

const real = { skip: process.env.TEST_DATABASE_URL ? false : 'needs two sessions' };
/** Another session does `hold`, then `then` is started and has to wait for it, for at least ms. */
async function whileHeld(hold, then, ms = 0) {
  let waiting;
  await db.transaction(async (tx) => {
    await hold(tx);
    waiting = then();
    waiting.catch(() => {});
    const blocked = async () => (await tx.query('SELECT 1 FROM pg_locks l WHERE NOT l.granted AND pg_backend_pid() = ANY (pg_blocking_pids(l.pid))')).rows.length > 0;
    for (let i = 0; !await blocked(); i++) { assert.ok(i < 500, 'it never waited'); await new Promise((r) => { setTimeout(r, 10); }); }
    await new Promise((r) => { setTimeout(r, ms); });
  });
  return waiting;
}

test('two real sessions: a claim that runs out while another one holds the owner, the run or the bot queues nothing', real, async () => {
  for (const what of ['users', 'runs', 'bots']) {
    const w = await world();
    const [a, b] = [await w.bot('a'), await w.bot('b')];
    const run = await w.message(a);
    const id = { users: w.user, runs: run.id, bots: b }[what];
    await db.query("UPDATE runs SET lease_until = clock_timestamp() + interval '1 second' WHERE id = $1", [run.id]);
    assert.equal(await whileHeld((tx) => tx.query(`SELECT 1 FROM ${what} WHERE id = $1 FOR UPDATE`, [id]), () => w.hand(run, b), 1200), 'lost', what);
    assert.equal((await w.jobs(b)).length, 0);
    assert.equal((await db.query('SELECT 1 FROM background_run_days WHERE bot_id = $1', [b])).rowCount, 0);
  }
});

test('two real sessions: a stop that is being saved while the hand-off looks at the run counts', real, async () => {
  const w = await world();
  const [a, b] = [await w.bot('a'), await w.bot('b')];
  const run = await w.message(a);
  assert.equal(await whileHeld((tx) => askStop(tx, { userId: w.user, botId: a }), () => w.hand(run, b)), 'stopped');
  assert.equal((await w.jobs(b)).length, 0);
});

test('two real sessions: jobs of one start handed over at once are still five at most', real, async () => {
  const w = await world();
  const bots = [];
  for (const name of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) bots.push(await w.bot(name));
  const [a, b, c, d, e, f, g] = bots;
  const run = await w.message(a);
  await w.hand(run, b); await w.hand(run, c);
  const [ofB, ofC] = [await w.start((await w.jobs(b))[0]), await w.start((await w.jobs(c))[0])];
  const said = await Promise.all([w.hand(ofB, d), w.hand(ofB, e), w.hand(ofC, f), w.hand(ofC, g)]);
  assert.deepEqual(said.sort(), ['done', 'done', 'done', 'many']);
});
