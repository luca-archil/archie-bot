// Migration 0086: a rule's run becomes one run of another bot of the same owner or none, for its worker alone, and not too many of them.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { listMigrations, migrateDown, migrateUp, RULE_PASSES, rulePassSql, rulePassUndoSql, STOP_HANDED } from '@archie/db';
import { HOOKS_PER_DAY, RUNS_PER_DAY } from '@archie/triggers';
import { asService, openTestDb } from './helpers.js';

const TO = { surface: 'discord', workspaceId: '1', channelId: 'c9', gen: 1, react: { channelId: 'c9', messageId: '5' } };
let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());

async function world(at = db) {
  const user = async () => (await at.query('INSERT INTO users DEFAULT VALUES RETURNING id')).rows[0].id;
  const userId = await user();
  const bot = async (name, { of = userId, home = { surface: 'discord', workspaceId: '', externalUserId: '7' }, ready = true } = {}) => (await at.query("INSERT INTO bots (user_id, name, job, ready_at, home_channel, hands_off) VALUES ($1, $2, 'x', $3, $4, true) RETURNING id", [of, name, ready ? new Date() : null, home && JSON.stringify(home)])).rows[0].id;
  const [botId, other] = [await bot('scout'), await bot('ledger')];
  const account = randomUUID();
  await at.query("INSERT INTO identities (user_id, surface, external_user_id) VALUES ($1, 'discord', $2)", [userId, account]);
  await at.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version) VALUES ($1, $2, $3, $3, 'App', 1)", [botId, userId, String(Date.now()) + Math.floor(Math.random() * 1e4)]);
  const spec = { on: 'mention-pass', who: 'anyone', words: [], do: 'pass', bot: { id: other, name: 'ledger' } };
  const rule = async (s = spec) => (await at.query("INSERT INTO triggers (bot_id, kind, spec) VALUES ($1, 'rule', $2) RETURNING id", [botId, JSON.stringify(s)])).rows[0].id;
  const id = await rule();
  const run = async ({ to, more = {}, status = 'running', kind = 'rule', fits } = {}) => {
    await at.query("UPDATE runs SET status = 'failed' WHERE bot_id = $1 AND status = 'running'", [botId]); // a bot does one thing at a time
    return (await at.query(`INSERT INTO runs (user_id, bot_id, trigger_id, trigger_kind, event, status, claim_id, lease_until)
      VALUES ($1, $2, $3, $4, $5, $6, gen_random_uuid(), now() + interval '1 minute') RETURNING id, claim_id AS claim`, [userId, botId, id, kind, JSON.stringify({ kind: 'rule', spec: { ...spec, ...(to && { bot: { id: to, name: 'x' } }), ...more }, news: { passing: { to: TO, text: 'a secret', own: false }, fits } }), status])).rows[0];
  };
  const pass = async (r, by = 'worker', reader = account) => (await asService(at, by).query('SELECT rule_pass($1, $2, $3, $4) AS status', [r.id, r.claim, 'look at it', reader])).rows[0].status;
  const passed = async (of = other) => (await at.query("SELECT * FROM runs WHERE bot_id = $1 AND trigger_kind = 'hook' ORDER BY created_at", [of])).rows;
  const status = async (r) => (await at.query('SELECT status FROM runs WHERE id = $1', [r.id])).rows[0].status;
  const used = async () => (await at.query('SELECT coalesce(sum(hooks), 0)::int AS n FROM background_run_days WHERE bot_id = $1', [other])).rows[0].n;
  return { userId, user, bot, botId, other, spec, rule, run, pass, passed, status, used };
}

test('0086 is what packages/db builds, with the limits of what arrives at a link', () => {
  const file = (way) => readFileSync(new URL(`../migrations/0086_rule_pass.${way}.sql`, import.meta.url), 'utf8');
  assert.deepEqual([file('up'), file('down')], [rulePassSql(), rulePassUndoSql()]);
  assert.deepEqual([RULE_PASSES.daily, RULE_PASSES.hooks], [RUNS_PER_DAY, HOOKS_PER_DAY]);
  assert.match(readFileSync(new URL('../../triggers/src/hooks.js', import.meta.url), 'utf8'), new RegExp(`WAITING_MAX = ${RULE_PASSES.waiting};`));
});

test('one run for the other bot, however often it is asked for, and this one is over with it', async () => {
  const w = await world();
  const r = await w.run();
  assert.deepEqual((await Promise.all([w.pass(r), w.pass(r), w.pass(r)])).sort(), ['done', 'over', 'over']);
  const [run, ...more] = await w.passed();
  assert.equal(more.length, 0);
  assert.deepEqual(run.event, { kind: 'watch', text: 'look at it', passed: true, news: { to: TO, text: 'a secret', own: false } });
  assert.deepEqual([run.user_id, run.trigger_id, run.reply_to, run.status, run.handed_from, run.handed_root, run.handed_path, run.handed_stopped], [w.userId, null, null, 'queued', r.id, r.id, [w.botId], true], 'marked, so that a worker from before this ends it unseen');
  assert.equal(await w.status(r), 'succeeded');
  assert.equal(await w.used(), 1);
  const { rows: [{ event }] } = await db.query('SELECT event FROM runs WHERE id = $1', [r.id]);
  assert.equal(JSON.stringify(event).includes('secret'), false, 'gone from the one that is over');
  await db.query("UPDATE runs SET status = 'succeeded' WHERE id = $1", [run.id]);
  assert.equal(JSON.stringify((await w.passed())[0].event).includes('secret'), false, 'and from the other once that is');
});

test('only its worker, while the run is its own, for a rule that passes on', async () => {
  const w = await world();
  const r = await w.run();
  for (const by of ['gateway', 'web']) await assert.rejects(w.pass(r, by), /permission denied/, by);
  assert.equal(await w.pass({ ...r, claim: randomUUID() }), 'over');
  for (const o of [{ status: 'queued' }, { status: 'cancelled' }, { more: { do: 'message' } }, { kind: 'watch' }]) assert.equal(await w.pass(await w.run(o)), 'over', JSON.stringify(o));
  const late = await w.run();
  await db.query("UPDATE runs SET lease_until = now() - interval '1 second' WHERE id = $1", [late.id]);
  assert.equal(await w.pass(late), 'over');
  const stopped = await w.run();
  await db.query('UPDATE runs SET stop_asked_at = now() WHERE id = $1', [stopped.id]);
  assert.equal(await w.pass(stopped), 'stop');
  const paused = await w.run();
  await db.query('UPDATE users SET paused_at = now() WHERE id = $1', [w.userId]);
  assert.equal(await w.pass(paused), 'paused');
  assert.equal(await w.status(paused), 'running', 'left for the worker to end');
  assert.deepEqual([await w.passed(), await w.used()], [[], 0]);
});

test('only to another ready bot of the same owner that answers them alone, and only while this one may hand work over', async () => {
  const w = await world();
  const theirs = await w.bot('theirs', { of: await w.user() });
  const gone = await w.bot('gone');
  await db.query('UPDATE bots SET deleted_at = now() WHERE id = $1', [gone]);
  for (const [to, says] of [[theirs, 'gone'], [gone, 'gone'], [w.botId, 'gone'], [randomUUID(), 'gone'], ['x', 'gone'], [await w.bot('raw', { ready: false }), 'gone'],
    [await w.bot('homeless', { home: null }), 'home'], [await w.bot('loud', { home: { surface: 'discord', workspaceId: '1', channelId: 'c' } }), 'home']]) assert.equal(await w.pass(await w.run({ to })), says, to);
  assert.deepEqual(await w.passed(theirs), []);
  await db.query('UPDATE bots SET hands_off = false WHERE id = $1', [w.botId]);
  assert.equal(await w.pass(await w.run()), 'off');
  assert.deepEqual([await w.passed(), await w.used()], [[], 0]);
});

test('only what is still heard by the app it came in by, for an account that is still its owner\'s, and a yes if it has to be about something', async () => {
  const w = await world();
  assert.equal(await w.pass(await w.run(), 'worker', 'somebody'), 'left');
  const about = { about: 'parcels' };
  assert.equal(await w.pass(await w.run({ more: about })), 'over', 'not judged');
  for (const change of ["status = 'broken'", 'version = 2']) {
    await db.query(`UPDATE bot_discord_apps SET ${change} WHERE bot_id = $1`, [w.botId]);
    assert.equal(await w.pass(await w.run()), 'deaf', change);
    await db.query("UPDATE bot_discord_apps SET status = 'ok', version = 1 WHERE bot_id = $1", [w.botId]);
  }
  assert.deepEqual([await w.passed(), await w.used()], [[], 0]);
  assert.equal(await w.pass(await w.run({ more: about, fits: true })), 'done');
});

test('such a rule says where it listens in words of its own, and what sets it off is where no older worker looks', async () => {
  const w = await world();
  for (const spec of [{ ...w.spec, on: 'mention' }, { ...w.spec, on: 'mention-about', about: 'x' }, { on: 'mention-pass', do: 'message' }, { ...w.spec, about: 7 }, { on: 'mention-about', do: 'message' }]) await assert.rejects(w.rule(spec), { code: '23514' }, JSON.stringify(spec));
  for (const [i, more] of [{}, { about: 'x' }].entries()) {
    const id = await w.rule({ ...w.spec, ...more });
    const to = { ...TO, botId: w.botId };
    assert.equal((await db.query("SELECT rule_fire($1, 'discord', 1, $2, $3, 'hi', false) AS s", [id, `m${i}`, JSON.stringify(to)])).rows[0].s, 'sent');
    assert.deepEqual((await db.query('SELECT event FROM runs WHERE trigger_id = $1', [id])).rows[0].event.news, { passing: { to, text: 'hi', own: false } });
  }
});

test('not more than wait, or than a day has, together with what arrives at its links', async () => {
  const w = await world();
  for (let i = 0; i < RULE_PASSES.waiting; i += 1) assert.equal(await w.pass(await w.run()), 'done');
  const more = await w.run();
  assert.equal(await w.pass(more), 'full', 'too many wait');
  assert.equal(await w.used(), RULE_PASSES.waiting, 'and that one wasn\'t counted');
  await db.query("UPDATE runs SET status = 'succeeded' WHERE bot_id = $1", [w.other]);
  await db.query('UPDATE background_run_days SET hooks = $2 WHERE bot_id = $1', [w.other, RULE_PASSES.hooks - 1]);
  assert.equal(await w.pass(more), 'done');
  await db.query("UPDATE runs SET status = 'succeeded' WHERE bot_id = $1", [w.other]);
  assert.equal(await w.pass(await w.run()), 'full', 'enough at its links');
  await db.query('UPDATE background_run_days SET hooks = 0, enqueued = $2 WHERE bot_id = $1', [w.other, RULE_PASSES.daily]);
  assert.equal(await w.pass(await w.run()), 'full', 'enough of all');
});

test('switching hand-offs off takes back what waits', async () => {
  const w = await world();
  await w.pass(await w.run());
  await db.query(STOP_HANDED, [w.botId, w.userId]);
  const [run] = await w.passed();
  assert.deepEqual([run.status, run.handed_revoked], ['cancelled', true]);
  assert.equal(JSON.stringify(run.event).includes('secret'), false);
});

test('undoing it takes those rules, what waits for them and what they passed on, and leaves the rest', async () => {
  const own = await openTestDb();
  try {
    await migrateUp(own);
    const w = await world(own);
    await w.pass(await w.run());
    const waiting = await w.run({ status: 'queued' });
    const link = (await own.query(`INSERT INTO runs (user_id, bot_id, trigger_kind, event) VALUES ($1, $2, 'hook', '{"kind": "watch", "text": "x"}') RETURNING id`, [w.userId, w.other])).rows[0];
    const message = await w.rule({ ...w.spec, on: 'mention', do: 'message', bot: undefined });
    await migrateDown(own, { steps: (await listMigrations()).filter((m) => m.version >= '0086').length });
    assert.equal(await w.status(waiting), 'cancelled');
    assert.equal(await w.status(link), 'queued');
    const [passed] = await w.passed();
    assert.equal(passed.status, 'cancelled');
    assert.equal(JSON.stringify(passed.event).includes('secret'), false);
    assert.deepEqual((await own.query("SELECT id FROM triggers WHERE kind = 'rule'")).rows, [{ id: message }]);
    await migrateUp(own);
  } finally { await own.close(); }
});

// Each takes a row of the one table before the other, as live work does in both orders.
const FIRST = {
  'a rule takes a message in': ['SELECT 1 FROM triggers WHERE id = $1 FOR UPDATE', "INSERT INTO runs (user_id, bot_id, trigger_kind, event) SELECT b.user_id, b.id, 'watch', '{}' FROM triggers t JOIN bots b ON b.id = t.bot_id WHERE t.id = $1"],
  'a run goes on': ["UPDATE runs SET waits = waits WHERE trigger_id = $1", 'SELECT 1 FROM triggers WHERE id = $1 FOR UPDATE'],
};
for (const way of ['up', 'down']) for (const [what, [first, then]] of Object.entries(FIRST)) test(`0086 ${way} while ${what}: neither stops the other`, { skip: !process.env.TEST_DATABASE_URL && 'needs two connections (TEST_DATABASE_URL)' }, async (t) => {
  const own = await openTestDb();
  t.after(() => own.close());
  await migrateUp(own);
  const w = await world(own);
  const id = await w.rule({ on: 'mention', who: 'anyone', words: [], do: 'message' });
  await own.query("INSERT INTO runs (user_id, bot_id, trigger_id, trigger_kind, event) VALUES ($1, $2, $3, 'rule', '{}')", [w.userId, w.botId, id]);
  const steps = (await listMigrations()).filter((m) => m.version >= '0086').length;
  if (way === 'up') await migrateDown(own, { steps });
  let moved;
  await own.transaction(async (tx) => {
    await tx.query(first, [id]);
    moved = way === 'up' ? migrateUp(own) : migrateDown(own, { steps });
    moved.catch(() => {}); // looked at below
    for (const since = Date.now(); !(await tx.query("SELECT 1 FROM pg_locks WHERE NOT granted AND relation IN ('triggers'::regclass, 'runs'::regclass)")).rows.length;) {
      assert.ok(Date.now() - since < 20_000, 'it never waited'); // every later migration is undone before it gets there
      await new Promise((r) => { setTimeout(r, 5); });
    }
    await tx.query(then, [id]);
  });
  await moved;
  assert.equal((await own.query("SELECT 1 FROM pg_attribute WHERE attrelid = 'runs'::regclass AND attname = 'handed_revoked'")).rows.length, way === 'up' ? 1 : 0);
  assert.equal((await own.query('SHOW lock_timeout')).rows[0].lock_timeout, '0');
});
