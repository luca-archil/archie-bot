// Runs nobody asked for, and the worker's steps: the real queue, database and worker, with a fake chat service and
// a stand-in for the machines.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { allowList } from '@archie/core';
import { migrateUp } from '@archie/db';
import { createWorker } from '@archie/worker';
import { openTestDb } from '../../../packages/db/test/helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());
const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const until = async (ok, what = 'that') => { for (let i = 0; i < 500; i++) { const v = await ok(); if (v) return v; await new Promise((r) => { setTimeout(r, 10); }); } throw new Error(`never happened: ${what}`); };
const pause = (ms) => new Promise((r) => { setTimeout(r, ms); });
/** For rows whose order matters: PGlite's clock only counts milliseconds, and the queue goes by it. Postgres has microseconds. */
const inserted = async (sql, params) => { await pause(2); return (await one(sql, params)).id; };

async function start(t, { steps = [], allowed = () => true, result = {}, run, home, sending } = {}) {
  await db.query("UPDATE runs SET status = 'cancelled' WHERE status IN ('queued', 'running')");
  await db.query("UPDATE chores SET status = 'failed' WHERE status IN ('queued', 'running')");
  const posted = [];
  const put = (how) => async (to, text) => { await sending?.(text); posted.push({ how, to: to.channelId ?? to.externalUserId, text }); return { channelId: to.channelId, messageId: String(posted.length) }; };
  const discord = { name: 'discord', parts: (x) => x.match(/[\s\S]{1,20}/g) ?? [''], reply: put('reply'), post: put('post'), dm: put('dm'), edit: put('edit') };
  const ran = [];
  const did = []; // making and deleting bots
  const provisioner = {
    approved: true, abandoned: async () => [], settle: async () => {}, removeBot: async () => { did.push('remove'); },
    runBot: async (user, bot, o) => {
      ran.push(o.event.text);
      o.onText('working');
      await run?.(o);
      return { result: { status: 'succeeded', reason: null, reply: `did ${o.event.text}`, sessionId: randomUUID(), ...result } };
    },
  };
  const who = String(Math.floor(Math.random() * 1e15));
  const user = (await one('INSERT INTO users (claude_signed_in) VALUES (true) RETURNING id')).id;
  await db.query("INSERT INTO identities (user_id, surface, external_user_id) VALUES ($1, 'discord', $2)", [user, who]);
  const bot = (await one("INSERT INTO bots (user_id, name, job, ready_at, home_channel) VALUES ($1, 'notes', 'x', now(), $2) RETURNING id",
    [user, JSON.stringify(home === undefined ? { surface: 'discord', workspaceId: '', externalUserId: who } : home)])).id;
  const logged = [];
  const worker = createWorker({ db, provisioner, onboarding: { createBot: async () => { did.push('create'); } }, surfaces: { discord }, origin: 'https://a.example', allowed, steps, log: (e, f) => logged.push(`${e} ${JSON.stringify(f ?? {})}`), pollMs: 10, leaseMs: 2000, editMs: 1, retryMs: 20 });
  t.after(() => worker.stop({ graceMs: 500 }));
  const queue = (text, { asked = false, notBefore = null } = {}) => inserted(
    'INSERT INTO runs (user_id, bot_id, trigger_kind, event, reply_to, not_before) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
    [user, bot, asked ? 'message' : 'schedule', JSON.stringify({ kind: 'message', text }), asked ? JSON.stringify({ surface: 'discord', workspaceId: '', channelId: 'c', threadId: 't' }) : null, notBefore]);
  const status = async (id) => one('SELECT status, error, attempts, not_before FROM runs WHERE id = $1', [id]);
  const over = (id) => until(async () => !['queued', 'running'].includes((await status(id)).status), 'the run is over');
  return { posted, ran, did, who, user, bot, worker, queue, status, over, logged };
}

test('a run with no message to reply to posts its answer to the bot\'s home: its owner by default', async (t) => {
  const w = await start(t);
  const id = await w.queue('tea');
  await w.worker.start();
  await w.over(id);
  assert.deepEqual(w.posted, [{ how: 'dm', to: w.who, text: 'did tea' }], 'the answer only: no "on it", no preview');
  assert.equal((await w.status(id)).status, 'succeeded');
});

test('or a channel, long answers in parts; a bot without a home runs nothing, and that doesn\'t hold up its messages', async (t) => {
  const w = await start(t, { home: { surface: 'discord', workspaceId: '', channelId: 'home' } });
  const id = await w.queue('x'.repeat(30));
  await w.worker.start();
  await w.over(id);
  assert.deepEqual(w.posted.map((p) => [p.how, p.to]), [['post', 'home'], ['post', 'home']]);
  assert.equal(w.posted.map((p) => p.text).join(''), `did ${'x'.repeat(30)}`);
  await db.query('UPDATE bots SET home_channel = NULL WHERE id = $1', [w.bot]);
  const homeless = await w.queue('nowhere');
  const message = await w.queue('hello', { asked: true });
  await w.over(message);
  assert.equal((await w.status(homeless)).status, 'queued');
  assert.deepEqual(w.ran.slice(1), ['hello']);
});

test('a background run that has to wait doesn\'t hold up a newer message; a message that has to wait does', async (t) => {
  const w = await start(t);
  const later = new Date(Date.now() + 3_600_000);
  const held = await w.queue('later', { notBefore: later });
  const message = await w.queue('hello', { asked: true });
  await w.worker.start();
  await w.over(message);
  assert.deepEqual([w.ran, (await w.status(held)).status], [['hello'], 'queued']);
  const first = await w.queue('first', { asked: true, notBefore: later });
  const second = await w.queue('second', { asked: true });
  await pause(100);
  assert.deepEqual([(await w.status(first)).status, (await w.status(second)).status], ['queued', 'queued']);
  await db.query('UPDATE runs SET not_before = NULL WHERE id = ANY($1::uuid[])', [[held, first]]);
  await w.over(second);
  assert.deepEqual(w.ran, ['hello', 'later', 'first', 'second'], 'oldest first once nothing waits');
});

test('steps: they tick, hold a run back without using up a try, and hear how it ended; one that fails stops nothing', async (t) => {
  const seen = [];
  let ticks = 0;
  let hold = new Date(Date.now() + 3_600_000);
  const steps = [
    () => ({ name: 'broken', tick: async () => { throw new Error('x'); }, beforeRun: async () => { throw new Error('x'); }, afterRun: async () => { throw new Error('x'); } }),
    ({ db: d, surfaces, log, allowed }) => { assert.ok(d && surfaces.discord && log && allowed({ surface: 'discord', externalUserId: '1' })); return { name: 'mine', tick: async () => { ticks++; return true; },
      beforeRun: async (run) => { if (run.trigger_kind === 'message') return; seen.push(['before', run.event.text, run.to.externalUserId]); if (hold) return { notBefore: hold }; },
      afterRun: async (run, result) => { seen.push(['after', run.event.text, result.status, result.limitHit]); } }; },
    () => ({ name: 'other', tick: async () => { ticks += 1000; } }),
    () => ({ name: 'empty' }),
  ];
  const w = await start(t, { steps, result: { limitHit: true } });
  const id = await w.queue('tea');
  await w.worker.start();
  await until(async () => (await w.status(id)).not_before, 'the run is held');
  assert.deepEqual([(await w.status(id)).status, (await w.status(id)).attempts, +(await w.status(id)).not_before], ['queued', 0, +hold]);
  const message = await w.queue('hello', { asked: true });
  await w.over(message);
  await until(() => seen.length === 2);
  hold = null;
  await db.query('UPDATE runs SET not_before = now() WHERE id = $1', [id]);
  await w.over(id);
  await until(() => seen.length === 4);
  assert.deepEqual(seen, [['before', 'tea', w.who], ['after', 'hello', 'succeeded', true], ['before', 'tea', w.who], ['after', 'tea', 'succeeded', true]]);
  assert.ok(ticks > 1001, 'every step ticks');
  assert.ok(w.logged.some((l) => /step failed.*broken.*afterRun/.test(l)));
});

test('a background run whose worker died is closed, its home is told, and steps hear of it', async (t) => {
  const ended = [];
  const w = await start(t, { steps: [() => ({ name: 's', afterRun: async (run, r) => { ended.push([run.id, r]); } })] });
  const id = await w.queue('tea');
  await db.query("UPDATE runs SET status = 'running', claim_id = gen_random_uuid(), lease_until = now() - interval '1 second' WHERE id = $1", [id]);
  await w.worker.start();
  await w.over(id);
  await until(() => ended.length);
  assert.deepEqual(ended, [[id, { status: 'failed', reason: 'interrupted' }]]);
  assert.deepEqual([w.posted.length, w.posted[0].how, w.posted[0].to], [1, 'dm', w.who]);
});

test('runs of someone who is no longer on the list are dropped, and with no list that is everyone', async (t) => {
  for (const allowed of [allowList(['discord:1']), allowList([])]) {
    const ended = [];
    const w = await start(t, { allowed, steps: [() => ({ name: 's', afterRun: async (run, r) => { ended.push([run.id, r]); } })] });
    const ids = [await w.queue('tea'), await w.queue('hello', { asked: true })];
    await w.worker.start();
    for (const id of ids) { await w.over(id); assert.deepEqual([(await w.status(id)).status, (await w.status(id)).error], ['cancelled', 'not invited']); }
    await until(() => ended.length === 2, 'steps hear of it');
    assert.deepEqual([w.ran, w.posted], [[], []]);
    await w.worker.stop();
    assert.deepEqual(ended, ids.map((id) => [id, { status: 'cancelled', reason: 'not invited' }]), 'steps hear of it');
  }
});

test('making or deleting a bot is dropped too when whoever asked is no longer on the list, or never was', async (t) => {
  const chore = (w, kind, args, who = w.who) => inserted("INSERT INTO chores (user_id, kind, args, tell) VALUES ($1, $2, $3, $4) RETURNING id",
    [w.user, kind, JSON.stringify(args), JSON.stringify({ surface: 'discord', workspaceId: '', externalUserId: who })]);
  const settled = (id) => until(async () => { const { status } = await one('SELECT status FROM chores WHERE id = $1', [id]); return !['queued', 'running'].includes(status) && status; }, 'the chore is over');
  const some = (w) => ({ surface, externalUserId }) => surface === 'discord' && externalUserId === w.who;
  for (const [why, list, as] of [['empty list', () => allowList([])], ['others listed', () => allowList(['discord:123456789012345678'])], ['asked by another identity', some, '999']]) {
    let allowed;
    const w = await start(t, { allowed: (who) => allowed(who) });
    allowed = list(w);
    const waiting = await w.queue('tea', { notBefore: new Date(Date.now() + 3_600_000) });
    const ids = [await chore(w, 'new_bot', { name: 'extra', job: 'x' }, as), await chore(w, 'delete_bot', { name: 'notes', botId: w.bot }, as)];
    await w.worker.start();
    for (const id of ids) assert.equal(await settled(id), 'failed', why);
    await w.worker.stop();
    assert.deepEqual([w.did, w.posted, (await one('SELECT deleted_at FROM bots WHERE id = $1', [w.bot])).deleted_at], [[], [], null], why);
    assert.equal((await w.status(waiting)).status, 'queued', why);
  }
  const ended = [];
  const w = await start(t, { steps: [() => ({ name: 's', afterRun: async (run, r) => { ended.push([run.id, r]); } })] });
  const waiting = await w.queue('tea', { notBefore: new Date(Date.now() + 3_600_000) });
  const ids = [await chore(w, 'new_bot', { name: 'extra', job: 'x' }), await chore(w, 'delete_bot', { name: 'notes', botId: w.bot })];
  await w.worker.start();
  for (const id of ids) assert.equal(await settled(id), 'done', 'control: listed');
  assert.deepEqual(w.did, ['create', 'remove']);
  assert.deepEqual(ended, [[waiting, { status: 'cancelled', reason: 'bot deleted' }]], 'steps hear of what was waiting for it');
});

test('steps hear once how a run ended, also when its first worker comes back after another one closed it', async (t) => {
  const ended = [];
  let reached;
  let go;
  const there = new Promise((r) => { reached = r; });
  const held = new Promise((r) => { go = r; });
  const w = await start(t, { steps: [() => ({ name: 's', afterRun: async (run, r) => { ended.push([run.id, r]); } })],
    run: async () => { throw new Error('x'); },
    sending: async (text) => { if (text.endsWith('tes.')) { reached(); await held; } } }); // the last part of "Something went wrong …"
  const id = await w.queue('tea');
  await w.worker.start();
  await there;
  await db.query("UPDATE runs SET lease_until = now() - interval '1 second' WHERE id = $1", [id]);
  await until(() => ended.length, 'it is closed as interrupted');
  go();
  await until(() => w.logged.some((l) => /runs claim lost/.test(l)), 'the first one gives up');
  assert.deepEqual(ended, [[id, { status: 'failed', reason: 'interrupted' }]]);
  assert.equal((await w.status(id)).error, 'interrupted');
});
