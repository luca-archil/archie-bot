// Runs nobody asked for, and the worker's steps: the real queue, database and worker, with a fake chat service and
// a stand-in for the machines.
import { createDiscord } from '@archie/discord';
import { createSlack } from '@archie/slack';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { allowList } from '@archie/core';
import { PRESSES } from '../../gateway/src/presses/index.js';
import { createRouter } from '@archie/gateway/router';
import { connect, migrateUp, STOP_HANDED } from '@archie/db';
import { sourceLook } from '../src/own-surfaces.js';
import { createWorker } from '@archie/worker';
import { UnresolvedRunError } from '@archie/provision';
import { createDuePicker, createTriggerStore, createWakeStep } from '@archie/triggers';
import { STEPS } from '../src/steps/index.js';
import { withoutRealFetch } from './no-real-fetch.js';
import { MachineLimitError } from '@archie/provision';
import { Refused } from '@archie/web';
import { asService, openTestDb } from '../../../packages/db/test/helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());
const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const until = async (ok, what = 'that') => { for (let i = 0; i < 500; i++) { const v = await ok(); if (v) return v; await new Promise((r) => { setTimeout(r, 10); }); } throw new Error(`never happened: ${what}`); };
const pause = (ms) => new Promise((r) => { setTimeout(r, ms); });
/** For rows whose order matters: PGlite's clock only counts milliseconds, and the queue goes by it. Postgres has microseconds. */
const inserted = async (sql, params) => { await pause(2); return (await one(sql, params)).id; };

async function start(t, { leaseMs = 2000, steps = [], allowed = () => true, result = {}, run, home, sending, create, roomMs = 10, tools, grants, guestReply, more = {} } = {}) {
  await db.query("UPDATE runs SET status = 'cancelled' WHERE status IN ('queued', 'running')");
  await db.query("UPDATE chores SET status = 'failed' WHERE status IN ('queued', 'running')");
  // An earlier test's wakes stay due. A watch left behind would make this worker's due picker fetch a real page,
  // and while that fetch is out it picks nothing else: on CI, the resumed one-shot then waited past `until`.
  await db.query('UPDATE triggers SET enabled = false WHERE enabled');
  const posted = [];
  const put = (how) => async (to, text, o) => { await o?.last?.(); await sending?.(text, to); posted.push({ how, to: to.channelId ?? to.externalUserId, text, ...(o?.mention && { mention: o.mention }) }); return { channelId: to.channelId, messageId: String(posted.length) }; };
  const discord = { name: 'discord', parts: (x) => x.match(/[\s\S]{1,20}/g) ?? [''], reply: put('reply'), post: put('post'), dm: put('dm'), edit: put('edit') };
  const ran = [];
  const did = []; // making and deleting bots
  const provisioner = {
    approved: true, closesNotes: true, closesWeb: true, abandoned: async () => [], settle: async () => {}, removeBot: async () => { did.push('remove'); },
    guestReply, botMemory: async () => ({ files: [], lines: [], more: false }),
    writeAgents: async (user, bot, render) => { await render(); },
    runBot: async (user, bot, o) => {
      const text = o.event.text.split('\n\n(archie: ')[0]; // without archie's own notes
      ran.push(text);
      o.onText('working');
      await run?.(o);
      return { result: { status: 'succeeded', reason: null, reply: `did ${text}`, sessionId: randomUUID(), ...result } };
    },
  };
  const who = String(Math.floor(Math.random() * 1e15));
  const user = (await one('INSERT INTO users (claude_signed_in) VALUES (true) RETURNING id')).id;
  await db.query("INSERT INTO identities (user_id, surface, external_user_id) VALUES ($1, 'discord', $2)", [user, who]);
  const bot = (await one("INSERT INTO bots (user_id, name, job, ready_at, home_channel) VALUES ($1, 'notes', 'x', now(), $2) RETURNING id",
    [user, JSON.stringify(home === undefined ? { surface: 'discord', workspaceId: '', externalUserId: who } : home)])).id;
  const logged = [];
  const noFetch = withoutRealFetch(steps);
  const worker = createWorker({ roomMs, tools, grants, db, provisioner, onboarding: { createBot: async () => { await create?.(); did.push('create'); } }, surfaces: { discord, ...more }, origin: 'https://a.example', allowed, steps: noFetch.makers, log: (e, f) => logged.push(`${e} ${JSON.stringify(f ?? {})}`), pollMs: 10, leaseMs, editMs: 1, retryMs: 20 });
  t.after(async () => { await worker.stop({ graceMs: 500 }); noFetch.check(); });
  // These tests assert queue order. Distinct timestamps keep it independent of UUID tie-breaking.
  let queuedAt = Date.now();
  const queue = async (text, { asked = false, notBefore = null, by } = {}) => (await one(
    'INSERT INTO runs (user_id, bot_id, trigger_kind, event, reply_to, not_before, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id',
    [user, bot, asked ? 'message' : 'schedule', JSON.stringify({ kind: 'message', text }), asked ? JSON.stringify({ surface: 'discord', workspaceId: '', channelId: 'c', threadId: 't', externalUserId: by }) : null, notBefore, new Date(queuedAt++)])).id;
  const status = async (id) => one('SELECT status, error, attempts, not_before FROM runs WHERE id = $1', [id]);
  const over = (id) => until(async () => !['queued', 'running'].includes((await status(id)).status), 'the run is over');
  return { surface: discord, posted, ran, did, who, user, bot, worker, queue, status, over, logged };
}

test('a run with no message to reply to posts its answer to the bot\'s home: its owner by default', async (t) => {
  const w = await start(t);
  const id = await w.queue('tea');
  await w.worker.start();
  await w.over(id);
  assert.deepEqual(w.posted, [{ how: 'dm', to: w.who, text: 'did tea' }], 'the answer only: no "on it", no preview');
  assert.equal((await w.status(id)).status, 'succeeded');
});

test('a watch that finds nothing to tell sends nothing and keeps nothing as said; the same line from a schedule is only text', async (t) => {
  let last;
  const w = await start(t, { result: { reply: '[quiet]' }, run: async (o) => { last = o.last; } });
  const watch = await w.queue('the page');
  await db.query("UPDATE runs SET trigger_kind = 'watch' WHERE id = $1", [watch]);
  await w.worker.start();
  await w.over(watch);
  const said = async () => (await one('SELECT count(*)::int AS n FROM talk WHERE bot_id = $1', [w.bot])).n;
  assert.deepEqual([w.posted, await said()], [[], 0]);
  assert.deepEqual([(await w.status(watch)).status, (await w.status(watch)).error], ['succeeded', null]);
  assert.match(last, /\[quiet\]/);
  const other = await w.queue('the news');
  await w.over(other);
  assert.equal(w.posted.map((p) => p.text).join(''), '[quiet]');
  assert.doesNotMatch(last, /\[quiet\]/);
});

test('a watch that failed is told, whatever it wrote', async (t) => {
  const w = await start(t, { result: { status: 'failed', reason: 'error', reply: '[quiet]' } });
  const watch = await w.queue('the page');
  await db.query("UPDATE runs SET trigger_kind = 'watch' WHERE id = $1", [watch]);
  await w.worker.start();
  await w.over(watch);
  assert.ok(w.posted.length);
});

test('a check-in: the worker looks by itself and writes to its owner; off, it does nothing', async (t) => {
  const hour = (plus) => (new Date().getUTCHours() + plus) % 24;
  for (const on of [true, false]) {
    const w = await start(t, { guestReply: async (_u, _b, { plan }) => ({ ok: true, reply: plan.system.startsWith('You are a personal') ? 'It sails.' : '{"idea": "the ferry", "next_hours": 4}' }) });
    await db.query("INSERT INTO bot_check_ins (user_id, bot_id, enabled, quiet_from, quiet_to, time_zone) VALUES ($1, $2, $3, $4, $5, 'UTC')", [w.user, w.bot, on, hour(12), hour(13)]);
    await w.worker.start();
    if (on) await until(() => w.posted.length, 'the message'); else await pause(150);
    await w.worker.stop({ graceMs: 500 });
    assert.deepEqual([w.posted, w.ran], [on ? [{ how: 'dm', to: w.who, text: 'It sails.' }] : [], []]);
    await db.query('UPDATE bot_check_ins SET enabled = false');
  }
});

test('a suggestion: the worker looks by itself and puts it on a card; off, it does nothing', async (t) => {
  for (const on of [true, false]) {
    const used = [];
    const w = await start(t, { guestReply: async (_u, _b, o) => { used.push(o.usedFor); await o.ready(); return { ok: true, reply: '{"suggest": "schedule", "when": "daily 09:00", "prompt": "the weather"}' }; } });
    // Not its night, whenever this runs.
    const zone = new Date().getUTCHours() >= 9 && new Date().getUTCHours() < 20 ? 'UTC' : 'Etc/GMT-12';
    await db.query('UPDATE users SET time_zone = $2 WHERE id = $1', [w.user, zone]);
    await db.query("INSERT INTO owner_dms (user_id, surface, workspace_id, external_user_id, channel_id, app) SELECT user_id, surface, workspace_id, external_user_id, 'D1', 'a' FROM identities WHERE user_id = $1 ON CONFLICT DO NOTHING", [w.user]);
    for (let n = 0; n < 5; n += 1) await db.query("INSERT INTO talk (user_id, bot_id, place, said, answer, tools, created_at) VALUES ($1, $2, 'private', 'weather?', 'rain', false, now() - interval '1 hour')", [w.user, w.bot]);
    await db.query('SELECT suggestions_set($1, $2, $3)', [w.user, on, zone]);
    await db.query("UPDATE runs SET created_at = now() - interval '1 hour', status = 'succeeded' WHERE user_id = $1", [w.user]);
    const cards = async () => (await db.query('SELECT suggests FROM asked_changes WHERE user_id = $1', [w.user])).rows;
    await w.worker.start();
    if (on) await until(async () => (await cards()).length, 'the card'); else await pause(150);
    await w.worker.stop({ graceMs: 500 });
    assert.deepEqual([used, await cards(), w.ran], [on ? ['suggest'] : [], on ? [{ suggests: 'schedule' }] : [], []]);
    await db.query('UPDATE suggestions SET enabled = false');
  }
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

/** A run of a wake that was set with this spec. */
async function woken(w, spec, text) {
  const trigger = (await one("INSERT INTO triggers (bot_id, kind, spec, enabled) VALUES ($1, 'task', $2, false) RETURNING id", [w.bot, { due: new Date().toISOString(), prompt: text, ...spec }])).id;
  return inserted("INSERT INTO runs (user_id, bot_id, trigger_id, trigger_kind, event) VALUES ($1, $2, $3, 'task', $4) RETURNING id", [w.user, w.bot, trigger, { kind: 'task', text }]);
}
const refusing = (channel) => async (_text, to) => { if (to.channelId === channel) throw Object.assign(new Error('not in that channel'), { refused: true }); };
const placesOf = async (w) => (await db.query('SELECT place, answer FROM talk WHERE bot_id = $1 ORDER BY id', [w.bot])).rows;

test('a wake asked for in a channel is posted there, for its owner by name, made without the notes; one from a direct message stays there', async (t) => {
  const seen = [];
  const w = await start(t, { run: async (o) => { seen.push(o.inChannel); } });
  const there = { surface: 'discord', workspaceId: '', channelId: 'c9', externalUserId: w.who };
  const ids = [await woken(w, { to: there }, 'a long list of news'), await woken(w, {}, 'mail')];
  await w.worker.start();
  for (const id of ids) await w.over(id);
  assert.deepEqual(w.posted, [{ how: 'post', to: 'c9', text: 'did a long list of n', mention: w.who }, { how: 'post', to: 'c9', text: 'ews' }, { how: 'dm', to: w.who, text: 'did mail' }]);
  assert.deepEqual(seen, [true, false]);
  assert.deepEqual((await db.query('SELECT reply_to, status FROM runs WHERE id = ANY($1)', [ids])).rows, [{ reply_to: null, status: 'succeeded' }, { reply_to: null, status: 'succeeded' }]);
  const kept = await placesOf(w);
  assert.ok(kept[0].place.includes('c9') && !kept[1].place.includes('c9'));
});

test('a message from its owner, kept under what is a thread: nothing there is read or written and Claude is not started; one kept under its channel, or a direct message, is answered', async (t) => {
  const w = await start(t);
  const where = [];
  w.surface.placed = async (to) => { where.push(to.channelId); return to.channelId !== 'c'; };
  const old = await w.queue('tea', { asked: true, by: w.who });
  const [fine, direct] = [await w.queue('milk', { asked: true, by: w.who }), await w.queue('water', { asked: true, by: w.who })];
  await db.query("UPDATE runs SET reply_to = jsonb_set(reply_to, '{channelId}', '\"c9\"') WHERE id = $1", [fine]);
  await db.query("UPDATE runs SET reply_to = reply_to || '{\"channelId\": \"d1\", \"threadId\": \"d1\", \"private\": true}' WHERE id = $1", [direct]);
  await w.worker.start();
  for (const id of [old, fine, direct]) await w.over(id);
  const { status, error } = await w.status(old);
  assert.deepEqual([status, error, (await w.status(fine)).status, (await w.status(direct)).status], ['cancelled', 'not clear which channel', 'succeeded', 'succeeded']);
  assert.ok(!where.includes('d1'));
  assert.ok(w.ran.length === 2 && w.posted.length && w.posted.every((p) => p.to !== 'c'), JSON.stringify([w.ran, w.posted]));
});

test('a message from its owner waits while Discord cannot be asked which channel it is in, and is answered after', async (t) => {
  const w = await start(t);
  let away = true;
  w.surface.placed = async () => { if (away) throw new Error('away'); return true; };
  const id = await w.queue('tea', { asked: true, by: w.who });
  await w.worker.start();
  await until(async () => (await w.status(id)).not_before, 'it waits');
  const { status, attempts } = await w.status(id);
  assert.deepEqual([status, attempts, w.posted, w.ran], ['queued', 1, [], []]);
  away = false;
  await db.query('UPDATE runs SET not_before = NULL WHERE id = $1', [id]);
  await w.over(id);
  assert.equal((await w.status(id)).status, 'succeeded');
});

test('Discord can never be asked about the channel of a message from its owner: after ten tries it is left, they are told in private, and the direct message behind it is answered', async (t) => {
  const w = await start(t);
  let asks = 0;
  w.surface.placed = async () => { asks += 1; throw new Error('away'); };
  const id = await w.queue('tea', { asked: true, by: w.who });
  const next = await w.queue('milk', { asked: true, by: w.who });
  await db.query("UPDATE runs SET reply_to = reply_to || '{\"channelId\": \"d1\", \"threadId\": \"d1\", \"private\": true}' WHERE id = $1", [next]);
  await w.worker.start();
  await until(async () => {
    await db.query("UPDATE runs SET not_before = now() WHERE id = $1 AND status = 'queued' AND not_before > now()", [id]); // its half minute goes by
    return (await w.status(id)).status === 'failed';
  }, 'it is left');
  await w.over(next);
  await until(() => w.posted.some((p) => p.how === 'dm'), 'they are told');
  assert.deepEqual([asks, (await w.status(id)).error, (await w.status(next)).status, w.ran.length], [10, 'channel not checked', 'succeeded', 1]);
  assert.ok(w.posted.every((p) => p.to === (p.how === 'dm' ? w.who : 'd1')), JSON.stringify(w.posted));
  assert.match(w.posted.filter((p) => p.how === 'dm').map((p) => p.text).join(''), /^I couldn't check which channel/);
});

test('a message from its owner stopped just as archie gives up asking Discord about its channel: it ends as stopped, and they are told nothing', async (t) => {
  const w = await start(t);
  w.surface.placed = async () => { throw new Error('away'); };
  const id = await w.queue('tea', { asked: true, by: w.who });
  await db.query('UPDATE runs SET attempts = 9 WHERE id = $1', [id]);
  const query = db.query;
  t.after(() => { db.query = query; });
  let stopped = false;
  db.query = async (...q) => {
    if (!stopped && q[1]?.includes?.('channel not checked')) { stopped = true; await query.call(db, 'UPDATE runs SET stop_asked_at = now() WHERE id = $1', [id]); }
    return query.apply(db, q);
  };
  await w.worker.start();
  await w.over(id);
  await pause(60);
  const { status, error } = await w.status(id);
  assert.deepEqual([stopped, status, error, w.posted], [true, 'cancelled', 'stopped', []]);
});

for (const when of ['while it waits', 'while Discord is asked']) test(`a message from its owner stopped ${when}, and Discord cannot be asked: it is over at once, and nothing is said there`, async (t) => {
  const w = await start(t);
  let asks = 0;
  const stop = (id) => db.query('UPDATE runs SET stop_asked_at = now() WHERE id = $1', [id]);
  const id = await w.queue('tea', { asked: true, by: w.who });
  w.surface.placed = async () => { asks += 1; if (when.includes('asked')) await stop(id); throw new Error('away'); };
  await w.worker.start();
  if (when.includes('waits')) { await until(async () => (await w.status(id)).not_before, 'it waits'); await stop(id); }
  await w.over(id);
  await pause(60);
  const { status, error } = await w.status(id);
  assert.deepEqual([status, error, asks, w.posted, w.ran], ['cancelled', 'stopped', when.includes('waits') ? 2 : 1, [], []]);
});

for (const clear of [true, false]) test(`a message from its owner whose worker was lost: they are told ${clear ? 'where they asked' : 'nothing there, when that is kept under a thread'}`, async (t) => {
  const w = await start(t);
  w.surface.placed = async () => clear;
  const id = await w.queue('tea', { asked: true, by: w.who });
  await db.query("UPDATE runs SET status = 'running', claim_id = gen_random_uuid(), attempts = 1, lease_until = now() - interval '1 second' WHERE id = $1", [id]);
  await w.worker.start();
  await w.over(id);
  await pause(60);
  assert.equal((await w.status(id)).error, 'interrupted');
  assert.deepEqual(w.posted.map((p) => p.to), clear ? ['c'] : []);
});

test('a wake asked for in what is a thread, kept as a channel, comes to its owner alone', async (t) => {
  const w = await start(t);
  w.surface.placed = async () => false;
  const id = await woken(w, { to: { surface: 'discord', workspaceId: '', channelId: 'c9', externalUserId: w.who } }, 'tea');
  await w.worker.start();
  await w.over(id);
  assert.ok(w.posted.every((p) => p.how === 'dm' && p.to === w.who));
  assert.equal(w.posted.map((p) => p.text).join(''), "I can't post this where you asked for it, so here it is:\ndid tea");
});

for (const [how, stopAt, sent] of [
  ['is not stopped', null, 'That page changed: https://example.com/\nNew there:\n```\ntea\n```'],
  ['is stopped while the last look at the channel waits', 'channel', 'Stopped before I started.'],
  ['is stopped once the channel refused it, before it goes to its owner instead', 'refused', "I can't post this where you asked for it, so here it is:\nStopped before I started."]]) test(`a page told in fixed words in a channel, that ${how}`, async (t) => {
  const w = await start(t);
  const stop = () => db.query("UPDATE runs SET stop_asked_at = now() WHERE user_id = $1 AND status = 'running'", [w.user]);
  let asks = 0; // the second one is right before the request
  w.surface.ownerThere = async () => { asks += 1; if (asks === 2 && stopAt === 'channel') await stop(); return true; };
  if (stopAt === 'refused') w.surface.post = async (to, text, o) => { await o.last(); await stop(); throw Object.assign(new Error('not in that channel'), { refused: true }); };
  const to = { surface: 'discord', workspaceId: '', channelId: 'c9', externalUserId: w.who };
  const { id: trigger } = await one("INSERT INTO triggers (bot_id, kind, spec, enabled) VALUES ($1, 'watch', $2, false) RETURNING id", [w.bot, { url: 'https://example.com/', do: 'message', to }]);
  const id = await inserted("INSERT INTO runs (user_id, bot_id, trigger_id, trigger_kind, event, handed_stopped) VALUES ($1, $2, $3, 'watch', $4, true) RETURNING id",
    [w.user, w.bot, trigger, { kind: 'watch', plain: { page: 'changed', url: 'https://example.com/' }, news: { new: ['tea'], gone: [] } }]);
  await w.worker.start();
  await w.over(id);
  assert.ok(asks >= 2);
  assert.equal(w.posted.map((p) => p.text).join(''), sent);
  assert.equal((await w.status(id)).status, stopAt ? 'cancelled' : 'succeeded');
});

test('a channel the bot can\'t post in any more: its owner gets it in private and is told why, once', async (t) => {
  for (const [name, o, to] of [
    ['taken out of it', { sending: refusing('c9') }, {}],
    ['its app is gone', {}, { via: 'discord:1', botId: randomUUID(), userId: randomUUID(), gen: 1 }],
    ['switched off there', { off: true }, {}],
    ['switched off while it worked', { offLater: true }, {}],
    ['its owner is not in it any more', { left: async () => false }, {}],
    ['nobody can say whether its owner is', { left: async () => { throw new Error('no answer'); } }, {}],
  ]) {
    const w = await start(t, o);
    if (o.off) w.surface.inChannels = async () => false;
    if (o.offLater) w.surface.inChannels = async () => !w.ran.length;
    if (o.left) w.surface.ownerThere = o.left;
    const id = await woken(w, { to: { surface: 'discord', workspaceId: '', channelId: 'c9', externalUserId: w.who, ...to } }, 'tea');
    await w.worker.start();
    await w.over(id);
    assert.equal(w.posted.map((p) => p.text).join(''), "I can't post this where you asked for it, so here it is:\ndid tea", name);
    assert.ok(w.posted.every((p) => p.how === 'dm' && p.to === w.who && !p.mention), name);
    assert.equal((await w.status(id)).status, 'succeeded', name);
    assert.ok((await placesOf(w)).every((k) => !k.place.includes('c9')), name);
    await w.worker.stop({ graceMs: 500 });
  }
  // Switched off right before the request itself, after every other look: the adapter asks once more.
  const late = await start(t);
  let looks = 0;
  late.surface.inChannels = async () => (looks += 1) < 3;
  const last = await woken(late, { say: true, to: { surface: 'discord', workspaceId: '', channelId: 'c9', externalUserId: late.who } }, 'tea');
  await late.worker.start();
  await late.over(last);
  assert.equal(looks, 3);
  assert.ok(late.posted.length && late.posted.every((p) => p.how === 'dm'));
  await late.worker.stop({ graceMs: 500 });
  // Its owner leaves while the chat service makes it wait: asked again before the second try.
  const left = await start(t);
  let tries = 0;
  left.surface.ownerThere = async () => tries < 1;
  const send = left.surface.post;
  left.surface.post = async (to, text, o) => { await o.last(); tries += 1; return send(to, text, o); };
  const again = await woken(left, { say: true, to: { surface: 'discord', workspaceId: '', channelId: 'c9', externalUserId: left.who } }, 'tea');
  await left.worker.start();
  await left.over(again);
  assert.equal(tries, 1);
  assert.ok(left.posted.length && left.posted.every((p) => p.how === 'dm'));
  await left.worker.stop({ graceMs: 500 });
  // Its app is unlinked, or the run is somebody else's, while the chat service says who is in the channel: nothing goes to the channel.
  for (const gone of ['app', 'claim']) {
    const w = await start(t);
    let asks = 0; // the second one is right before the request
    let unlinked = false;
    w.surface.fence = async () => { if (unlinked) throw Object.assign(new Error('unlinked'), { fenced: true, refused: true }); };
    let id;
    w.surface.ownerThere = async () => {
      if ((asks += 1) === 2 && gone === 'app') unlinked = true;
      else if (asks === 2) await db.query('UPDATE runs SET claim_id = gen_random_uuid() WHERE id = $1', [id]);
      return true;
    };
    id = await woken(w, { say: true, to: { surface: 'discord', workspaceId: '', channelId: 'c9', externalUserId: w.who } }, 'tea');
    await w.worker.start();
    if (gone === 'app') await w.over(id);
    else for (let i = 0; asks < 2 && i < 500; i++) await new Promise((r) => { setTimeout(r, 20); });
    await w.worker.stop({ graceMs: 500 });
    assert.equal(asks, 2, gone);
    assert.deepEqual(w.posted.filter((p) => p.how !== 'dm'), [], gone);
    assert.equal(w.posted.length > 0, gone === 'app', gone);
  }
  // It may be there already: then it isn't said again elsewhere.
  const w = await start(t, { sending: async (_text, to) => { if (to.channelId) throw new Error('no answer'); } });
  const id = await woken(w, { to: { surface: 'discord', workspaceId: '', channelId: 'c9', externalUserId: w.who } }, 'tea');
  await w.worker.start();
  await w.over(id);
  assert.deepEqual([w.posted, (await w.status(id)).error], [[], 'reply not delivered']);
  await w.worker.stop({ graceMs: 500 });
  // Nor when its first part is there, or may be, and only the next one is refused.
  for (const first of ['there', 'no answer']) {
    let n = 0;
    const two = await start(t, { sending: async (_text, to) => {
      if (!to.channelId) return;
      if ((n += 1) === 2) throw Object.assign(new Error('no'), { refused: true });
      if (first === 'no answer') throw new Error('no answer');
    } });
    two.surface.parts = (x) => [x.slice(0, 3), x.slice(3)];
    const cut = await woken(two, { to: { surface: 'discord', workspaceId: '', channelId: 'c9', externalUserId: two.who } }, 'tea');
    await two.worker.start();
    await two.over(cut);
    assert.deepEqual([n, two.posted.map((p) => p.how), (await two.status(cut)).error], [2, first === 'there' ? ['post'] : [], 'reply not delivered'], first);
    await two.worker.stop({ graceMs: 500 });
  }
});

test('a plain reminder is only its words, where it was asked for: no Claude, and nothing that holds Claude back holds it', async (t) => {
  const w = await start(t, { steps: [() => ({ name: 's', beforeRun: async () => ({ notBefore: new Date(Date.now() + 1e6) }) })] });
  w.surface.parts = (x) => [x];
  const ids = [await woken(w, { say: true, to: { surface: 'discord', workspaceId: '', channelId: 'c9', externalUserId: w.who } }, 'water the plants'), await woken(w, { say: true }, 'pills')];
  await w.worker.start();
  for (const id of ids) await w.over(id);
  assert.deepEqual(w.posted, [{ how: 'post', to: 'c9', text: 'You asked me to remind you: water the plants', mention: w.who }, { how: 'dm', to: w.who, text: 'You asked me to remind you: pills' }]);
  assert.deepEqual(w.ran, []);
  assert.deepEqual((await placesOf(w)).map((k) => k.answer), ['You asked me to remind you: water the plants', 'You asked me to remind you: pills']);
  assert.deepEqual((await db.query('SELECT 1 FROM runs r JOIN talk k ON k.bot_id = r.bot_id AND k.created_at = r.finished_at WHERE k.user_id = $1', [w.user])).rows.length, 2, 'each ended by the statement that kept it, which is how the page pairs them');
  assert.deepEqual((await db.query('SELECT status, wake_state FROM runs WHERE id = ANY($1)', [ids])).rows, Array(2).fill({ status: 'succeeded', wake_state: 'dispatched' }));
});

const RULE = { on: 'mention', who: 'anyone', words: ['refund'], do: 'message' };
async function ruled(w, { last = false, to = {}, spec = RULE, own = false } = {}) {
  const id = (await one("INSERT INTO triggers (bot_id, kind, spec) VALUES ($1, 'rule', $2) RETURNING id", [w.bot, spec])).id;
  // The app of its own that the bot heard it through.
  if (to.surface === 'slack') await db.query("INSERT INTO bot_slack_apps (bot_id, user_id, app_id, team_id, bot_user_id, app_name, version, channels) VALUES ($1, $2, $3, 'T1', 'U1', 'App', 1, true) ON CONFLICT DO NOTHING", [w.bot, w.user, `A${w.who}`]);
  else await db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version, status) VALUES ($1, $2, $3, $3, 'App', 1, 'ok') ON CONFLICT DO NOTHING", [w.bot, w.user, String(Date.now()) + Math.floor(Math.random() * 1e4)]);
  const news = { to: { surface: 'discord', workspaceId: '1', channelId: 'c9', react: { channelId: 'c9', messageId: '5' }, gen: 1, ...to }, text: 'a refund, @everyone', own };
  const event = { kind: 'rule', spec, last, news: spec.do === 'pass' ? { passing: news } : spec.about ? { unjudged: news } : news }; // as rule_fire makes it
  return { id, run: await inserted("INSERT INTO runs (user_id, bot_id, trigger_id, trigger_kind, event) VALUES ($1, $2, $3, 'rule', $4) RETURNING id", [w.user, w.bot, id, event]), missed: async () => (await createTriggerStore(asService(db, 'web')).list(w.user, 'rule', undefined, { looks: true })).find((r) => r.id === id).missedAt };
}

test('a rule sends its owner what was written, without Claude, and the bot\'s conversation keeps none of it', async (t) => {
  const w = await start(t, { steps: [() => ({ name: 's', beforeRun: async () => ({ notBefore: new Date(Date.now() + 1e6) }) })] });
  w.surface.parts = (x) => [x];
  w.surface.linkTo = async ({ react }) => { if (react.messageId === 'bad') throw new Error('away'); return `https://discord.com/channels/1/${react.channelId}/${react.messageId}`; };
  const asked = [];
  w.surface.ownerThere = async (to) => { asked.push([to.channelId, to.externalUserId]); return true; };
  await db.query('UPDATE users SET claude_signed_in = false WHERE id = $1', [w.user]);
  const [a, b] = [await ruled(w), await ruled(w, { to: { react: { channelId: 'c9', messageId: 'bad' } } })];
  await w.worker.start();
  for (const r of [a, b]) await w.over(r.run);
  const words = 'Someone wrote to me in a Discord channel, with “refund” in it:\n```\na refund, @everyone\n```';
  assert.deepEqual(w.posted, [{ how: 'dm', to: w.who, text: `${words}\nhttps://discord.com/channels/1/c9/5` }, { how: 'dm', to: w.who, text: words }], 'once each, to its owner only, and without a link rather than not');
  assert.deepEqual(asked, Array(4).fill(['c9', w.who]), 'before the words are put together, and again right before they are sent');
  assert.deepEqual(w.ran, []);
  const kept = await placesOf(w);
  assert.equal(kept.length, 2);
  for (const k of kept) { assert.equal(k.place, 'private'); assert.match(k.answer, /by the rule you set: when anyone writes to me/); assert.doesNotMatch(k.answer, /everyone/); }
  assert.equal((await one('SELECT event FROM runs WHERE id = $1', [a.run])).event.news, undefined);
  assert.equal(await a.missed(), null);
});

test('a rule shows its owner nothing from a channel they can\'t read, or when that can\'t be told', async (t) => {
  const w = await start(t);
  w.surface.parts = (x) => [x];
  w.surface.linkTo = async () => 'https://discord.com/channels/1/c9/5';
  const there = { no: async () => false, away: async () => { throw new Error('away'); }, thread: async ({ channelId }) => channelId === 'c9', none: undefined };
  await w.worker.start();
  for (const [what, ownerThere] of Object.entries(there)) {
    w.surface.ownerThere = ownerThere;
    const r = await ruled(w, what === 'thread' ? { to: { threadId: 't1', react: { channelId: 't1', messageId: '5' } } } : {});
    await w.over(r.run);
    assert.match(w.posted.at(-1).text, /^Someone wrote to me in a Discord channel, and it fits a rule you set\.\nI can't show you/, what);
    assert.doesNotMatch(w.posted.at(-1).text, /everyone|https|refund/, what);
    assert.equal((await one('SELECT event FROM runs WHERE id = $1', [r.run])).event.news, undefined, what);
  }
  assert.equal(w.posted.length, 4);
  let asked = 0;
  w.surface.ownerThere = async () => (asked += 1) === 1;
  const left = await ruled(w);
  await w.over(left.run);
  assert.equal(w.posted.length, 4, 'taken out of it just before it was sent');
  assert.ok(await left.missed());
});

test('what a rule took in isn\'t told once channels are switched off, also right before it is sent, nor when that can\'t be asked', async (t) => {
  const w = await start(t);
  w.surface.parts = (x) => [x];
  w.surface.ownerThere = async () => true;
  await w.worker.start();
  let looks;
  for (const [what, inChannels] of Object.entries({ off: async () => false, 'off just before': async () => (looks += 1) === 1, away: async () => { throw new Error('away'); } })) {
    looks = 0;
    w.surface.inChannels = inChannels;
    const r = await ruled(w);
    await w.over(r.run);
    assert.equal(w.posted.length, 0, what);
    const { status, event } = await one('SELECT status, event FROM runs WHERE id = $1', [r.run]);
    assert.deepEqual([status, event.news], ['failed', undefined], what);
    assert.ok(await r.missed(), what);
  }
  w.surface.inChannels = async () => true;
  await w.over((await ruled(w)).run);
  assert.equal(w.posted.length, 1);
});

test('channels switched off while the claim is looked at right before sending: nothing is sent', async (t) => {
  const w = await start(t);
  w.surface.parts = (x) => [x];
  await db.query('CREATE TABLE test_switch (state text NOT NULL)');
  await db.query("INSERT INTO test_switch VALUES ('on')");
  await db.query(`CREATE FUNCTION test_switch_off() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN UPDATE test_switch SET state = 'off' WHERE state = 'armed'; RETURN NEW; END $f$`);
  await db.query('CREATE TRIGGER test_switch_off BEFORE UPDATE OF lease_until ON runs FOR EACH ROW EXECUTE FUNCTION test_switch_off()');
  t.after(async () => { for (const what of ['TRIGGER test_switch_off ON runs', 'FUNCTION test_switch_off()', 'TABLE test_switch']) await db.query(`DROP ${what}`); });
  let asked = 0;
  w.surface.ownerThere = async () => { if ((asked += 1) === 2) await db.query("UPDATE test_switch SET state = 'armed'"); return true; }; // the second is right before sending
  w.surface.inChannels = async () => (await one('SELECT state FROM test_switch')).state !== 'off';
  await w.worker.start();
  const r = await ruled(w);
  await w.over(r.run);
  assert.deepEqual([asked, (await one('SELECT state FROM test_switch')).state, w.posted.length], [2, 'off', 0]);
  assert.ok(await r.missed());
});

test('a yes for an account that was unlinked while it was asked about counts for nothing: heard in Slack, told on Discord', async (t) => {
  const slack = { name: 'slack' };
  const w = await start(t, { more: { slack } });
  w.surface.parts = (x) => [x];
  await w.worker.start();
  const hear = async (unlinkAt) => {
    const before = w.posted.length;
    let looks = 0;
    await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'slack', 'T1', $2)", [w.user, `U${w.who}`]);
    slack.ownerThere = async () => {
      if ((looks += 1) === unlinkAt) await db.query("DELETE FROM identities WHERE user_id = $1 AND surface = 'slack'", [w.user]);
      return true;
    };
    await w.over((await ruled(w, { to: { surface: 'slack', workspaceId: 'T1', channelId: 'C9', react: { channelId: 'C9', messageId: '5' } } })).run);
    await db.query("DELETE FROM identities WHERE user_id = $1 AND surface = 'slack'", [w.user]);
    assert.equal(looks, unlinkAt ?? 2);
    return w.posted.slice(before).map((p) => p.text).join('');
  };
  assert.match(await hear(), /a refund, @everyone/);
  assert.match(await hear(1), /^Someone wrote to me in a Slack channel, and it fits a rule you set\.\nI can't show you/, 'as it is written');
  assert.equal(await hear(2), '', 'right before it is sent');
});

test('a rule with a set reply answers under the message, once and to the letter, without Claude, and its owner can see when it couldn\'t', async (t) => {
  const REPLY = { ...RULE, do: 'reply', reply: 'Refunds: write to **Ana**, @everyone' };
  const w = await start(t);
  w.surface.parts = (x) => [x];
  w.surface.ownerThere = async () => false; // nothing that was written is told, so nobody has to be able to read it
  await db.query('UPDATE users SET claude_signed_in = false WHERE id = $1', [w.user]);
  const [flat, thread] = [await ruled(w, { spec: REPLY }), await ruled(w, { spec: REPLY, to: { threadId: 't9' } })];
  await w.worker.start();
  for (const r of [flat, thread]) await w.over(r.run);
  assert.deepEqual(w.posted, [{ how: 'reply', to: 'c9', text: REPLY.reply }, { how: 'reply', to: 'c9', text: REPLY.reply }]);
  assert.deepEqual(w.ran, []);
  const kept = await placesOf(w);
  assert.deepEqual(kept.map((k) => k.place), ['private', 'private']);
  for (const k of kept) { assert.match(k.answer, /^I replied to a message/); assert.doesNotMatch(k.answer, /a refund, @everyone/); }
  assert.equal((await one('SELECT event FROM runs WHERE id = $1', [flat.run])).event.news, undefined);
  assert.equal(await flat.missed(), null);
});

const SET_REPLY = { ...RULE, do: 'reply', reply: 'Write to Ana' };
const ABOUT = { ...RULE, on: 'mention-about', words: [], about: 'late parcels' };
const ABOUT_REPLY = { ...ABOUT, do: 'reply', reply: SET_REPLY.reply };
/** reply: what Claude says, or what comes of asking. */
async function judging(t, reply, { spec = ABOUT, more = {}, rule = {}, wakes } = {}) {
  const asked = [];
  let all = null;
  const w = await start(t, { ...more, guestReply: async (user, bot, o) => {
    await wakes?.(all);
    await o.ready();
    asked.push({ user, bot, ...o });
    const r = typeof reply === 'function' ? await reply(o, w, asked.length) : reply;
    return typeof r === 'string' ? { ok: true, reply: r } : r;
  } });
  w.surface.parts = (x) => [x];
  w.surface.ownerThere = async () => true;
  return (all = { ...w, asked, r: await ruled(w, { spec, ...rule }) });
}
const ended = async (w) => { await w.over(w.r.run); const { status, error } = await w.status(w.r.run); return [status, error]; };

for (const yes of ['yes', ' Yes.\n']) {
  test(`a rule by what a message is about: Claude is asked once, without tools, and ${JSON.stringify(yes)} does what the rule says`, async (t) => {
    const w = await judging(t, yes);
    await w.worker.start();
    assert.deepEqual(await ended(w), ['succeeded', null]);
    await pause(60);
    assert.equal(w.asked.length, 1);
    const [{ user, bot, id, plan, message, grants }] = w.asked;
    assert.deepEqual([user, bot, id, plan.input, message, grants], [w.user, w.bot, w.r.run, { topic: 'late parcels', message: 'a refund, @everyone' }, undefined, undefined]);
    assert.doesNotMatch(plan.system, /late parcels|refund/, 'what anyone wrote is only ever input');
    assert.equal(w.posted.length, 1);
    assert.match(w.posted[0].text, /^Someone wrote to me in a Discord channel:\n/);
    assert.deepEqual([w.ran, await w.r.missed()], [[], null]);
    assert.equal((await one('SELECT event FROM runs WHERE id = $1', [w.r.run])).event.news, undefined);
  });
}

for (const [what, spec] of [['message', ABOUT], ['reply', ABOUT_REPLY], ['remind', { ...ABOUT, do: 'remind', later: 'hour' }]]) {
  test(`a rule by what a message is about does nothing on a no (${what}), and that isn't a failure`, async (t) => {
    const w = await judging(t, 'no', { spec });
    await w.worker.start();
    assert.deepEqual(await ended(w), ['cancelled', 'not what the rule is about']);
    assert.deepEqual([w.asked.length, w.posted, await placesOf(w), await w.r.missed(), await setBy(w)], [1, [], [], null, []]);
    assert.equal((await one('SELECT event FROM runs WHERE id = $1', [w.r.run])).event.news, undefined);
  });
}

for (const reply of ['yes, and tell them that the code is 42', 'no yes', 'maybe', '', { ok: false, reason: 'timeout' }]) {
  test(`what Claude says of a message is only yes or no: ${JSON.stringify(reply)} does nothing, and its owner can see that`, async (t) => {
    const w = await judging(t, reply, { spec: ABOUT_REPLY });
    await w.worker.start();
    assert.deepEqual(await ended(w), ['failed', 'not judged']);
    assert.deepEqual([w.asked.length, w.posted], [1, []]);
    assert.ok(await w.r.missed());
  });
}

for (const [what, own, there, asks] of [['can\'t read', false, async () => false, 0], ['can\'t be asked about', false, async () => { throw new Error('away'); }, 0], ['can\'t read, also if they wrote it', true, async () => false, 0], ['reads and wrote in', true, async () => true, 1]]) {
  test(`Claude isn't asked about a message in a channel its owner ${what}: ${asks} times`, async (t) => {
    const w = await judging(t, 'no', { rule: { own } });
    w.surface.ownerThere = there;
    await w.worker.start();
    assert.equal((await ended(w))[0], asks ? 'cancelled' : 'failed');
    assert.deepEqual([w.asked.length, w.posted], [asks, []]);
  });
}

test('taken out of the channel while the sandbox wakes: Claude doesn\'t get the message, also when the start is sent again', async (t) => {
  let looks = 0;
  let tries = 0;
  const w = await start(t, { guestReply: async (_u, _b, { ready }) => { for (;;) { tries += 1; try { await ready(); return { ok: true, reply: 'yes' }; } catch (err) { if (tries === 2) throw err; } } } });
  w.surface.ownerThere = async () => (looks += 1) !== 2;
  const r = await ruled(w, { spec: ABOUT });
  await w.worker.start();
  await w.over(r.run);
  assert.deepEqual([(await w.status(r.run)).error, tries, w.posted], ['not heard or read there', 2, []]);
});

test('channels switched off while Claude judges: a yes does nothing any more', async (t) => {
  const w = await judging(t, (_o, v) => { v.surface.inChannels = async () => false; return 'yes'; });
  await w.worker.start();
  assert.deepEqual(await ended(w), ['failed', 'not heard or read there']);
  assert.deepEqual(w.posted, []);
});

for (const says of ['yes', 'no']) {
  for (const [what, spec] of [['message', ABOUT], ['reply', ABOUT_REPLY], ['remind', { ...ABOUT, do: 'remind', later: 'hour' }]]) {
    for (const [how, there] of [['no longer reads', async () => false], ['can\'t be asked about', async () => { throw new Error('away'); }]]) {
      test(`its owner ${how} that channel once Claude said ${says} (${what}): nothing is done or told, and both answers end alike`, async (t) => {
        const w = await judging(t, (_o, v) => { v.surface.ownerThere = there; return says; }, { spec });
        await w.worker.start();
        assert.deepEqual(await ended(w), ['failed', 'not heard or read there']);
        assert.deepEqual([w.asked.length, w.posted, await placesOf(w), await setBy(w)], [1, [], [], []]);
      });
    }
  }
}

test('its owner leaves the channel right after the yes counted: they aren\'t told that a message fits', async (t) => {
  const w = await judging(t, (_o, v) => { let n = 0; v.surface.ownerThere = async () => (n += 1) === 1; return 'yes'; });
  await w.worker.start();
  assert.deepEqual(await ended(w), ['failed', 'not heard or read there']);
  assert.deepEqual([w.posted, await placesOf(w)], [[], []]);
});

test('stopped while Claude judges: nothing is done for that message', async (t) => {
  const w = await judging(t, async ({ signal }, v) => {
    await db.query('UPDATE runs SET stop_asked_at = now() WHERE id = $1', [v.r?.run ?? (await one("SELECT id FROM runs WHERE bot_id = $1", [v.bot])).id]);
    await until(() => signal.aborted, 'the stop');
    return { ok: false, reason: 'stopped' };
  }, { spec: ABOUT_REPLY });
  await w.worker.start();
  assert.deepEqual(await ended(w), ['cancelled', 'stopped']);
  assert.ok(w.posted.every((p) => p.how === 'dm' && !/Ana/.test(p.text)), JSON.stringify(w.posted));
});

for (const [what, out, column] of [['its plan is used up', { ok: false, reason: 'usage_limit' }, 'limited_until > now()'], ['its sign-in is over', { ok: false, reason: 'login_expired' }, 'NOT claude_signed_in']]) {
  test(`a rule that Claude couldn't judge as ${what}: that is kept, the page shows it, and it isn't asked again`, async (t) => {
    const w = await judging(t, out);
    await w.worker.start();
    assert.deepEqual(await ended(w), ['failed', 'not judged']);
    assert.deepEqual([w.asked.length, (await one(`SELECT ${column} AS so FROM users WHERE id = $1`, [w.user])).so, w.posted], [1, true, []]);
    assert.ok(await w.r.missed());
    await db.query('UPDATE users SET limit_notice_pending = false, login_noticed_at = now() WHERE id = $1', [w.user]); // or a later test's worker tells them
  });
}

for (const [minutes, asks, status] of [[1, 0, 'queued'], [60, 0, 'failed']]) {
  test(`a rule waits for the plan for a short while only: ${minutes} min`, async (t) => {
    const until_ = new Date(Date.now() + minutes * 60_000);
    const w = await judging(t, 'yes', { more: { steps: [() => ({ name: 'triggers', beforeRun: async () => ({ notBefore: new Date() }) }), () => ({ name: 'limits', beforeRun: async () => ({ notBefore: until_ }) })] } });
    await w.worker.start();
    if (status === 'queued') await until(async () => { const s = await w.status(w.r.run); return s.status === 'queued' && s.not_before; }, 'it waits'); else await w.over(w.r.run);
    assert.deepEqual([(await w.status(w.r.run)).status, w.asked.length, w.posted], [status, asks, []]);
    assert.equal((await one('SELECT attempts FROM runs WHERE id = $1', [w.r.run])).attempts, status === 'queued' ? 0 : 1);
  });
}

test('a full machine: the rule waits for room, and then fires once; after ten minutes it is given up', async (t) => {
  const w = await judging(t, (_o, _w, times) => { if (times === 1) throw new MachineLimitError('full'); return 'yes'; });
  await w.worker.start();
  assert.deepEqual(await ended(w), ['succeeded', null]);
  assert.deepEqual([w.asked.length, w.posted.length], [2, 1]);
});

/** Its message came in so long ago, and then until that is ten minutes. */
const cameIn = (w, age) => db.query('UPDATE runs SET created_at = now() - $2::interval WHERE id = $1', [w.r.run, age]);
const tenMinutes = async (w) => { const { created_at: at } = await one('SELECT created_at FROM runs WHERE id = $1', [w.r.run]); await pause(Math.max(0, +at + 600_000 - Date.now()) + 20); };

for (const [when, age] of [['before it was taken', '11 minutes'], ['while the sandbox woke', '9 minutes 57 seconds']]) {
  test(`ten minutes went by ${when}, with nothing in the way any more: Claude doesn't get that message`, async (t) => {
    const w = await judging(t, 'yes', { wakes: tenMinutes });
    await cameIn(w, age);
    await w.worker.start();
    assert.deepEqual(await ended(w), ['failed', 'no Claude to judge it']);
    assert.deepEqual([w.asked.length, w.posted], [0, []]);
    assert.ok(await w.r.missed());
  });
}

test('a yes for a reminder: its owner leaves the channel while archie looks whether it still hears it, and none is set', async (t) => {
  let n = 0;
  const w = await judging(t, (_o, v) => { v.surface.ownerThere = async () => (n += 1) === 1; return 'yes'; }, { spec: { ...ABOUT, do: 'remind', later: 'hour' } });
  await w.worker.start();
  assert.deepEqual(await ended(w), ['failed', 'not heard or read there']);
  assert.deepEqual([n, w.posted, await setBy(w), await placesOf(w)], [2, [], [], []]);
});

test('a yes for a set reply: its owner leaves the channel right before it goes, and it doesn\'t', async (t) => {
  let n = 0;
  const w = await judging(t, (_o, v) => { v.surface.ownerThere = async () => (n += 1) === 1; return 'yes'; }, { spec: ABOUT_REPLY });
  const { reply } = w.surface;
  w.surface.reply = async (to, text, o) => { await o.last(); return reply(to, text, o); };
  await w.worker.start();
  assert.deepEqual(await ended(w), ['failed', 'reply not delivered']);
  assert.deepEqual([n, w.posted], [2, []]);
});

for (const tries of [1, 2]) test(`a yes for a set reply: the channel is shared with another company while it is asked who is in it, at try ${tries}, and it doesn't go`, async (t) => {
  let [n, sent, shared] = [0, 0, false];
  const w = await judging(t, (_o, v) => {
    v.surface.internal = async () => !shared;
    v.surface.ownerThere = async () => { if ((n += 1) === 1 + tries) shared = true; return true; }; // the first is right after the yes
    return 'yes';
  }, { spec: ABOUT_REPLY });
  const { reply } = w.surface;
  w.surface.reply = async (to, text, o) => { for (let i = 0; i < tries; i++) { await o.last(); sent += 1; } return reply(to, text, o); };
  await w.worker.start();
  assert.deepEqual(await ended(w), ['failed', 'reply not delivered']);
  assert.deepEqual([n, sent, w.posted], [1 + tries, tries - 1, []]);
  assert.ok(await w.r.missed());
});

test('a full machine for a message from a while ago: the rule is given up, and the page shows it', async (t) => {
  const w = await judging(t, async (_o, _w, _times) => { await tenMinutes(all); throw new MachineLimitError('full'); });
  const all = w;
  await cameIn(w, '9 minutes 57 seconds');
  await w.worker.start();
  assert.deepEqual(await ended(w), ['failed', 'not judged']);
  assert.deepEqual([w.asked.length, w.posted], [1, []]);
  assert.ok(await w.r.missed());
});
for (const [what, answers] of [['off', [false]], ['switched off right before it goes', [true, false]]]) {
  test(`a set reply isn't sent with channels ${what}`, async (t) => {
    const w = await start(t);
    w.surface.inChannels = async () => (answers.length > 1 ? answers.shift() : answers[0]);
    const r = await ruled(w, { spec: SET_REPLY });
    await w.worker.start();
    await w.over(r.run);
    assert.deepEqual(w.posted, []);
    assert.equal((await w.status(r.run)).status, 'failed');
    assert.ok(await r.missed());
  });
}

const shares = { 'shared by then': [async () => false], 'shared right before it goes': [async () => true, async () => false], 'not known': [async () => undefined], 'not to be asked': [async () => true, async () => { throw new Error('away'); }] };
for (const [what, answers] of Object.entries(shares)) {
  test(`a set reply waiting for a channel that is ${what} isn't sent`, async (t) => {
    const w = await start(t);
    const asked = [];
    w.surface.internal = async (to) => { asked.push(to.channelId); return answers[Math.min(asked.length, answers.length) - 1](); };
    const r = await ruled(w, { spec: SET_REPLY });
    await w.worker.start();
    await w.over(r.run);
    assert.deepEqual(w.posted, []);
    assert.deepEqual(asked, answers.map(() => 'c9'), 'that very channel, and again right before sending');
    assert.equal((await w.status(r.run)).status, 'failed');
    assert.ok(await r.missed());
  });
}

for (const when of ['while it is being sent', 'while the switch is read', 'while the chat app is asked', 'while it waits to be tried again']) {
  test(`a set reply stopped ${when} doesn't go out`, async (t) => {
    const w = await start(t);
    const tell = w.surface.reply;
    let [asked, tries, run] = [0, 0, null];
    const stop = () => db.query('UPDATE runs SET stop_asked_at = now() WHERE id = $1', [run]);
    w.surface.internal = async () => { if ((asked += 1) === 2 && when.includes('asked')) await stop(); return true; };
    let switches = 0;
    w.surface.inChannels = async () => { if ((switches += 1) === 2 && when.includes('switch')) await stop(); return true; };
    w.surface.reply = async (to, text, o) => {
      if (!o?.under) return tell(to, text, o); // that it was stopped
      if (when.includes('being sent')) await stop();
      await o.last(); tries += 1;
      if (when.includes('again')) { await stop(); await o.last(); tries += 1; }
      w.posted.push({ how: 'reply', text });
      return { channelId: 'c9', messageId: '1' };
    };
    ({ run } = await ruled(w, { spec: SET_REPLY }));
    await w.worker.start();
    await w.over(run);
    assert.equal(tries, when.includes('again') ? 1 : 0);
    assert.ok(!w.posted.some((p) => p.text === SET_REPLY.reply), JSON.stringify(w.posted));
    assert.equal((await w.status(run)).status, 'cancelled');
  });
}

// Once it is being sent, pausing leaves the run to its worker, which looks before each request.
for (const [what, spec, how] of [['set reply', SET_REPLY, 'reply'], ['message to its owner', RULE, 'dm']]) for (const act of ['pause', 'delete', 'off in that channel']) for (const tried of [0, 1]) {
  test(`a rule's ${what}: ${act} while it waits ${tried ? 'to be sent again' : 'to be sent'}, and nothing more goes out`, async (t) => {
    const w = await start(t);
    w.surface.inChannels = async () => true;
    w.surface.ownerThere = async () => true;
    let tries = 0;
    const r = await ruled(w, { spec });
    w.surface[how] = async (to, text, o) => {
      if (tried) { await o.last(); tries += 1; } // that one was turned away for now
      const store = createTriggerStore(asService(db, 'web'));
      await (act === 'pause' ? store.pause(w.user, 'rule', r.id) : act === 'delete' ? store.remove(w.user, 'rule', r.id)
        : asService(db, 'web').query("INSERT INTO rule_skips (rule_id, bot_id, surface, channel_id, name) VALUES ($1, $2, 'discord', 'c9', 'plans')", [r.id, w.bot]));
      await o.last(); tries += 1;
      w.posted.push({ how, text });
      return { channelId: 'c9', messageId: '1' };
    };
    await w.worker.start();
    await w.over(r.run);
    assert.deepEqual([tries, w.posted], [tried, []]);
    const run = await one('SELECT status, error, event FROM runs WHERE id = $1', [r.run]);
    assert.deepEqual([run.status, run.error, run.event.news], ['cancelled', 'the rule was switched off', undefined]);
    if (act !== 'delete') assert.equal(await r.missed(), null, 'nothing went wrong, so the page does not say so');
  });
}

test('the last look at where a message was written tells at once of a stop, the switch, a changed app, an unlinked account and a lost claim', async (t) => {
  const w = await start(t);
  const to = { surface: 'slack', workspaceId: 'T1', gen: 1 };
  const { run } = await ruled(w, { spec: SET_REPLY, to });
  const claimId = (await one("UPDATE runs SET status = 'running', claim_id = gen_random_uuid(), lease_until = now() + interval '1 minute' WHERE id = $1 RETURNING claim_id", [run])).claim_id;
  await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'slack', 'T1', 'ULOOK')", [w.user]);
  const look = (o = {}) => sourceLook(asService(db, 'worker'), { runId: run, claimId, to, reader: 'ULOOK', ...o });
  const fine = { stopping: false, off: false, handing: false, heard: true, reads: true };
  assert.deepEqual([await look(), await look({ reader: undefined })], [fine, { ...fine, reads: false }]);
  assert.equal((await look({ to: { ...to, gen: 2 } })).heard, false);
  await db.query('UPDATE bot_slack_apps SET channels = false WHERE bot_id = $1', [w.bot]);
  await db.query("DELETE FROM identities WHERE external_user_id = 'ULOOK'");
  await db.query('UPDATE runs SET stop_asked_at = now() WHERE id = $1', [run]);
  assert.deepEqual(await look(), { stopping: true, off: false, handing: false, heard: false, reads: false });
  await db.query("UPDATE runs SET wake_state = 'cancelled' WHERE id = $1", [run]);
  assert.equal((await look()).off, true);
  assert.equal(await look({ claimId: randomUUID() }), null);
  await db.query("UPDATE runs SET lease_until = now() - interval '1 second' WHERE id = $1", [run]);
  assert.equal(await look(), null);
});

test('a set reply: the channels switch is read after the chat app was asked about the channel, before each try', async (t) => {
  const w = await start(t);
  const order = [];
  w.surface.internal = async () => { order.push('company'); return true; };
  w.surface.inChannels = async () => { order.push('switch'); return true; };
  w.surface.reply = async (to, text, o) => { assert.equal(o.under, true); for (let i = 0; i < 2; i++) { order.push('try'); await o.last(); } w.posted.push(text); return { channelId: 'c9', messageId: '1' }; };
  const r = await ruled(w, { spec: SET_REPLY });
  await w.worker.start();
  await w.over(r.run);
  assert.deepEqual([w.posted, order.slice(order.indexOf('try'))], [[SET_REPLY.reply], ['try', 'company', 'switch', 'try', 'company', 'switch']]);
});

test('a set reply that the chat app refuses is on record, and isn\'t sent to its owner instead', async (t) => {
  const w = await start(t, { sending: async () => { throw Object.assign(new Error('closed'), { refused: true }); } });
  const r = await ruled(w, { spec: SET_REPLY });
  await w.worker.start();
  await w.over(r.run);
  assert.equal((await w.status(r.run)).status, 'failed');
  assert.deepEqual(w.posted, []);
  assert.ok(await r.missed());
});

const REMIND = { ...RULE, do: 'remind', later: 'hour' };
const setBy = (w) => db.query("SELECT id, kind, spec, enabled, next_run_at FROM triggers WHERE bot_id = $1 AND kind = 'task' AND spec ? 'rule'", [w.bot]).then((r) => r.rows);
const LINKED = 'https://discord.com/channels/1/c9/5';
/** A rule that reminds, in a channel the bot hears through its own app, with a service that takes cards. */
async function reminding(t) {
  const w = await start(t);
  await db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version, status) VALUES ($1, $2, $3, $3, 'App', 1, 'ok')", [w.bot, w.user, String(Date.now()) + Math.floor(Math.random() * 1e4)]);
  w.surface.parts = (x) => [x];
  w.surface.ownerThere = async () => true;
  w.surface.linkTo = async () => LINKED;
  w.cards = [];
  w.surface.card = async (to, text, buttons, o) => { await o.check(); await o.last?.(); w.cards.push([to.externalUserId, text, buttons.map((b) => b.label)]); return {}; };
  w.ruled = (own = false) => ruled(w, { spec: REMIND, to: { gen: 1 }, own });
  let ahead = 0;
  /** Its time comes, and it is sent. */
  w.comes = async (id) => {
    ahead += 3700e3;
    const now = Date.now() + ahead;
    const later = createDuePicker({ db, clock: () => now, allowed: () => true });
    await later.tick(); await later.tick();
    const { rows } = await db.query('SELECT id FROM runs WHERE trigger_id = $1', [id]);
    assert.equal(rows.length, 1);
    await w.over(rows[0].id);
    return rows[0].id;
  };
  return w;
}
const SAID = 'Someone wrote to me in a Discord channel, and it fits a rule you set.';
const BUTTONS = ['In 1 hour', 'Tomorrow', 'Done'];
const NO_LINK = " I can't link to it, as I can't make sure that you can read that channel.";
test('a rule that reminds sets one ordinary reminder, which comes when it is due, once, with buttons and a link', async (t) => {
  const w = await reminding(t);
  const r = await w.ruled();
  await w.worker.start();
  await w.over(r.run);
  assert.equal((await w.status(r.run)).status, 'succeeded');
  assert.deepEqual([w.posted, w.cards, w.ran], [[], [], []], 'nothing yet');
  const [set, ...more] = await setBy(w);
  assert.equal(more.length, 0);
  const from = { surface: 'discord', workspaceId: '1', channelId: 'c9', react: { channelId: 'c9', messageId: '5' }, gen: 1 };
  assert.deepEqual(set.spec, { due: set.next_run_at.toISOString(), prompt: SAID, say: true, rule: r.id, from });
  assert.ok(Math.abs(set.next_run_at - Date.now() - 3600e3) < 90e3);
  assert.equal(JSON.stringify((await one('SELECT event FROM runs WHERE id = $1', [r.run])).event).includes('everyone'), false);
  const sent = await w.comes(set.id);
  assert.deepEqual(w.cards, [[w.who, `You asked me to remind you: ${SAID} ${LINKED}`, BUTTONS]]);
  assert.deepEqual(w.ran, [], 'without Claude');
  assert.equal(await r.missed(), null);
  // Once more in an hour: it still knows where the message is, and asks again whether they can read it there. They set this one, not a rule.
  const again = async (run) => {
    await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) SELECT user_id, surface, workspace_id, external_user_id FROM reminder_cards WHERE run_id = $1 ON CONFLICT DO NOTHING", [run]);
    const c = await one('SELECT surface, workspace_id AS w, external_user_id AS who FROM reminder_cards WHERE run_id = $1', [run]);
    const came = await one("SELECT status, words FROM reminder_press($1, $2, $3, $4, 'hour')", [c.surface, c.w, c.who, run]);
    assert.deepEqual(came, { status: 'hour', words: SAID }, 'no link in what is kept');
    return one("SELECT id, spec FROM triggers WHERE bot_id = $1 AND kind = 'task' AND next_run_at IS NOT NULL", [w.bot]);
  };
  const second = await again(sent);
  assert.deepEqual([second.spec.from, 'rule' in second.spec], [from, false]);
  w.surface.ownerThere = async () => false;
  await w.comes(second.id);
  assert.equal(w.cards.length, 2);
  assert.equal(w.cards[1][1], `You asked me to remind you: ${SAID}${NO_LINK}`);
});
for (const [what, lose] of Object.entries({
  'before it is due': (w) => { w.surface.ownerThere = async () => false; },
  'or that isn\'t known': (w) => { w.surface.ownerThere = async () => { throw new Error('away'); }; },
  'as it isn\'t heard any more': (w) => { w.surface.inChannels = async () => false; },
  // While archie looks whether the run is still its own, which is the last it does before it asks about the channel.
  'at the last look': (w) => {
    const { card } = w.surface;
    const { query } = db;
    let last = false;
    w.surface.card = (to, text, buttons, o) => card(to, text, buttons, { ...o, last: async () => { last = true; try { await o.last(); } finally { last = false; } } });
    db.query = function looked(sql, ...more) { if (last && /lease_until/.test(sql)) w.surface.ownerThere = async () => false; return query.call(this, sql, ...more); };
    w.undo = () => { db.query = query; };
  },
  'while the link is looked up': (w) => { w.surface.linkTo = async () => { w.surface.ownerThere = async () => false; return LINKED; }; },
})) {
  test(`a reminder by a rule has no link once they can't read that channel, ${what}`, async (t) => {
    const w = await reminding(t);
    const r = await w.ruled();
    await w.worker.start();
    await w.over(r.run);
    const [set] = await setBy(w);
    lose(w);
    await w.comes(set.id).finally(() => w.undo?.());
    assert.deepEqual(w.cards, [[w.who, `You asked me to remind you: ${SAID}${NO_LINK}`, BUTTONS]]);
  });
}
test('a reminder about what they wrote themselves has a link only while they can read that channel, too', async (t) => {
  for (const [there, end] of [[true, ` ${LINKED}`], [false, NO_LINK]]) {
    const w = await reminding(t);
    const r = await w.ruled(true);
    await w.worker.start();
    await w.over(r.run);
    const [set] = await setBy(w);
    assert.match(set.spec.prompt, /^You wrote/);
    w.surface.ownerThere = async () => there;
    await w.comes(set.id);
    await w.worker.stop({ graceMs: 500 });
    assert.deepEqual(w.cards.map(([, text]) => text), [`You asked me to remind you: ${set.spec.prompt}${end}`]);
  }
});
for (const [what, off] of Object.entries({
  'isn\'t heard any more': (w) => { w.surface.inChannels = async () => false; },
  'gets another app at the last moment': (w) => { w.surface.inChannels = async () => { await db.query('UPDATE bot_discord_apps SET version = 2 WHERE bot_id = $1', [w.bot]); return true; }; },
})) {
  test(`a rule that reminds sets nothing for a channel that ${what}`, async (t) => {
    const w = await reminding(t);
    off(w);
    const r = await w.ruled();
    await w.worker.start();
    await w.over(r.run);
    assert.deepEqual(await setBy(w), []);
    assert.equal((await w.status(r.run)).status, 'failed');
    assert.ok(await r.missed());
  });
}
for (const kind of ['reminder', 'message']) {
  test(`a rule's ${kind} stopped at the last moment doesn't come`, async (t) => {
    const w = await start(t);
    let run; let asked = 0;
    // For a reminder the last thing asked before it is set; for a message the last thing before it goes.
    const stop = () => db.query('UPDATE runs SET stop_asked_at = now() WHERE id = $1', [run]);
    w.surface.inChannels = async () => { asked += 1; if (asked === (kind === 'reminder' ? 1 : 2)) await stop(); return true; };
    ({ run } = await ruled(w, { spec: kind === 'reminder' ? REMIND : RULE }));
    await w.worker.start();
    await w.over(run);
    if (kind === 'message') assert.equal(asked, 2);
    assert.equal((await w.status(run)).status, 'cancelled');
    assert.deepEqual([await setBy(w), w.posted.filter((p) => /refund/.test(p.text))], [[], []]);
  });
}

test('a rule whose message can\'t be sent says so on record, and nothing of it goes to a channel', async (t) => {
  const w = await start(t, { sending: async () => { throw Object.assign(new Error('closed'), { refused: true }); } });
  const r = await ruled(w);
  await w.worker.start();
  await w.over(r.run);
  assert.equal((await w.status(r.run)).status, 'failed');
  assert.ok(await r.missed());
  const open = await start(t, { home: { surface: 'discord', workspaceId: '', channelId: 'c1' } });
  const o = await ruled(open);
  await open.worker.start();
  await open.over(o.run);
  assert.deepEqual(open.posted.filter((p) => /refund/.test(p.text)), []);
  assert.ok(await o.missed());
});

test('a reminder in its owner\'s own messages has buttons: once more in an hour or tomorrow, or done; only they can press, and only once', async (t) => {
  const w = await start(t);
  w.surface.parts = (x) => (x.length > 300 ? [x.slice(0, 300), x.slice(300)] : [x]);
  const cards = [];
  w.surface.card = async (to, text, buttons, o) => { await o.check(); cards.push({ to: to.externalUserId, text, buttons, single: o.single }); return {}; };
  const remind = async (text, spec = {}, next = null) => {
    const id = await woken(w, { say: true, ...spec }, text);
    if (next) await db.query("UPDATE triggers t SET kind = 'schedule', enabled = true, next_run_at = now() + $2::interval FROM runs r WHERE r.id = $1 AND t.id = r.trigger_id", [id, next]);
    await w.over(id);
    return id;
  };
  await w.worker.start();
  const gateway = asService(db, 'gateway');
  const press = async (action, actor = w.who) => PRESSES.find((p) => p.handles(action)).run({ action, surface: 'discord', workspaceId: '', actor, db: gateway });
  const planned = async () => (await db.query("SELECT kind, spec, enabled, next_run_at AS next FROM triggers WHERE bot_id = $1 AND enabled ORDER BY created_at", [w.bot])).rows;
  const labels = () => cards.at(-1).buttons.map((b) => b.label);

  const tea = await remind('tea');
  assert.deepEqual(cards, [{ to: w.who, text: 'You asked me to remind you: tea', single: true, buttons: [
    { action: `remind:hour:${tea}`, label: 'In 1 hour' }, { action: `remind:tomorrow:${tea}`, label: 'Tomorrow' }, { action: `remind:done:${tea}`, label: 'Done' }] }]);
  const other = `${w.who}1`;
  assert.equal(await press(`remind:hour:${tea}`, other), null, 'nobody here');
  const { id: them } = await one('INSERT INTO users DEFAULT VALUES RETURNING id');
  await db.query("INSERT INTO identities (user_id, surface, external_user_id) VALUES ($1, 'discord', $2)", [them, other]);
  assert.equal(await press(`remind:hour:${tea}`, other), null, 'somebody else');
  assert.equal(await press(`remind:hour:${await w.queue('no reminder')}`), null, 'a run that was none');
  assert.deepEqual(await planned(), []);

  // Two quick clicks on different buttons: the first decides, and the second is told the same.
  const said = await press(`remind:hour:${tea}`);
  assert.match(said, /^You asked me to remind you: tea\n\nI'll remind you again on \w{3}, \w{3} \d+, \d{4} at \d\d:\d\d \(UTC\)\.$/);
  assert.equal(await press(`remind:tomorrow:${tea}`), said);
  const [again, ...none] = await planned();
  assert.deepEqual([none, again.kind, again.spec], [[], 'task', { due: again.next.toISOString(), prompt: 'tea', say: true }]);
  assert.ok(Math.abs(again.next - Date.now() - 60 * 60_000) <= 61_000);
  // It comes again as a reminder with buttons of its own.
  const twice = await one("INSERT INTO runs (user_id, bot_id, trigger_id, trigger_kind, event) SELECT $1, $2, id, 'task', $3 FROM triggers WHERE bot_id = $2 AND enabled RETURNING id", [w.user, w.bot, { kind: 'task', text: 'tea' }]);
  await db.query('UPDATE triggers SET enabled = false WHERE bot_id = $1', [w.bot]);
  await w.over(twice.id);
  assert.deepEqual([cards.at(-1).text, labels()], ['You asked me to remind you: tea', ['In 1 hour', 'Tomorrow', 'Done']]);
  assert.equal(await press(`remind:done:${twice.id}`), 'You asked me to remind you: tea\n\nDone.');
  assert.equal(await press(`remind:hour:${twice.id}`), 'You asked me to remind you: tea\n\nDone.');
  assert.deepEqual(await planned(), []);

  // Tomorrow, by their own clock, at the time of day it was sent: not when it was due, if it had to wait.
  await db.query("UPDATE users SET time_zone = 'Asia/Tokyo' WHERE id = $1", [w.user]);
  const pills = await remind('pills');
  await db.query("UPDATE runs SET created_at = created_at - interval '3 hours' WHERE id = $1", [pills]);
  await db.query("UPDATE reminder_cards SET sent_at = (date_trunc('day', now() AT TIME ZONE 'Asia/Tokyo') + interval '8 hours 5 minutes 7 seconds') AT TIME ZONE 'Asia/Tokyo' WHERE run_id = $1", [pills]);
  assert.match(await press(`remind:tomorrow:${pills}`), /at 08:05\.$/);
  assert.equal((await one("SELECT (next_run_at AT TIME ZONE 'Asia/Tokyo')::text = (((now() AT TIME ZONE 'Asia/Tokyo')::date + 1)::text || ' 08:05:00') AS ok FROM triggers WHERE bot_id = $1 AND enabled", [w.bot])).ok, true);
  await db.query('UPDATE triggers SET enabled = false WHERE bot_id = $1', [w.bot]);

  // One that repeats offers only what comes before its next time.
  for (const [next, has] of [['50 minutes', ['Done']], ['1 day', ['In 1 hour', 'Done']], ['3 days', ['In 1 hour', 'Tomorrow', 'Done']]]) {
    await remind('stretch', {}, next);
    assert.deepEqual(labels(), has, next);
  }
  // Pressed late, when it would come after its next time by itself, nothing is set. Not either when it was given an earlier time since.
  const LATE = 'You asked me to remind you: stretch\n\nI set nothing more: it comes by itself before that.';
  const late1 = await remind('stretch', {}, '2 hours');
  await db.query("UPDATE reminder_cards SET next_at = now() + interval '30 minutes' WHERE run_id = $1", [late1]); // 90 minutes later
  await db.query("UPDATE triggers t SET next_run_at = now() + interval '1 day' FROM runs r WHERE r.id = $1 AND t.id = r.trigger_id", [late1]); // and it has moved on
  assert.equal(await press(`remind:hour:${late1}`), LATE);
  assert.equal(await press(`remind:done:${late1}`), LATE);
  const moved = await remind('stretch', {}, '3 days');
  await db.query("UPDATE triggers t SET next_run_at = now() + interval '20 minutes' FROM runs r WHERE r.id = $1 AND t.id = r.trigger_id", [moved]);
  assert.equal(await press(`remind:tomorrow:${moved}`), LATE);
  assert.equal((await planned()).filter((t) => t.kind === 'task').length, 0);
  // One that was cancelled since doesn't come by itself.
  const ended = await remind('stretch', {}, '2 hours');
  await db.query('UPDATE reminder_cards SET next_at = now() WHERE run_id = $1', [ended]);
  await db.query('DELETE FROM triggers t USING runs r WHERE r.id = $1 AND t.id = r.trigger_id', [ended]);
  assert.match(await press(`remind:hour:${ended}`), /I'll remind you again on/);
  // No buttons where they wouldn't be on all of it, or where others are.
  const n = cards.length;
  await remind('x'.repeat(250));
  await remind('here', { to: { surface: 'discord', workspaceId: '', channelId: 'c9', externalUserId: w.who } });
  assert.deepEqual([cards.length, w.posted.map((p) => p.how)], [n, ['dm', 'dm', 'post']]);
  // A bot that was deleted since.
  const late = await remind('late');
  await db.query('UPDATE bots SET deleted_at = now() WHERE id = $1', [w.bot]);
  assert.match(await press(`remind:hour:${late}`), /That bot isn't there any more, so this won't come again\.$/);
  // The gateway can neither make a reminder of another run nor open one again, nor read any.
  for (const sql of ["UPDATE reminder_cards SET pressed = NULL", 'UPDATE reminder_cards SET sent_at = now()', 'SELECT words FROM reminder_cards', 'DELETE FROM reminder_cards',
    `INSERT INTO reminder_cards (run_id, user_id, bot_id, words, surface, workspace_id, external_user_id) VALUES ('${tea}', '${w.user}', '${w.bot}', 'x', 'discord', '', '${w.who}')`]) await assert.rejects(gateway.query(sql), /permission denied/, sql);
  // The worker only writes down when it was sent.
  for (const set of ['pressed = NULL', "words = 'x'", "external_user_id = 'x'", 'next_at = NULL']) await assert.rejects(asService(db, 'worker').query(`UPDATE reminder_cards SET ${set}`), /permission denied/);
  for (const service of ['web', 'worker']) await assert.rejects(asService(db, service).query("SELECT reminder_press('discord', '', $1, $2, 'done')", [w.who, tea]), /permission denied/);
});

test('"Tomorrow" goes by when a reminder was really sent: after its messages were opened, and at the try that went through', async (t) => {
  const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
  const slow = { discord: () => json({ retry_after: 0.4, global: false }, 429), slack: () => json({ ok: false }, 429, { 'retry-after': '0.4' }) };
  for (const kind of ['discord', 'slack']) {
    const w = await start(t);
    const tries = [];
    const fetch = async (url) => {
      if (/users\/@me\/channels|conversations\.open/.test(url)) { await pause(400); return json({ id: '77', ok: true, channel: { id: 'D77' } }); }
      if (!/\/messages$|chat\.postMessage/.test(url)) return json({ ok: true });
      tries.push({ at: Date.now(), sent: (await one('SELECT sent_at FROM reminder_cards WHERE user_id = $1', [w.user])).sent_at.getTime() });
      return tries.length === 1 ? slow[kind]() : json({ id: '88', ok: true, ts: '1.2', channel: 'D77' });
    };
    const real = kind === 'discord' ? createDiscord({ appId: '1', botToken: 'x', fetch }) : createSlack({ appId: 'A1', teamId: 'T1', botToken: 'x', signingSecret: 'x', fetch, allowed: () => true });
    w.surface.parts = (x) => [x];
    w.surface.card = (to, ...more) => real.card({ externalUserId: kind === 'discord' ? to.externalUserId : 'U1' }, ...more);
    await w.worker.start();
    const id = await woken(w, { say: true }, 'tea');
    await w.over(id);
    assert.equal((await w.status(id)).status, 'succeeded', kind);
    assert.equal(tries.length, 2, kind);
    assert.ok(tries[1].at - tries[0].at >= 390, `${kind}: it was told to wait`);
    for (const { at, sent } of tries) assert.ok(at - sent < 200, `${kind}: written ${at - sent} ms before it was sent`);
    await w.worker.stop({ graceMs: 500 });
  }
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

test('an answer that waited for a chat account its person has disconnected goes nowhere, though that account may use archie by itself again', async (t) => {
  const w = await start(t);
  const id = await w.queue('hello', { asked: true, by: w.who });
  await db.query("UPDATE identities SET external_user_id = $2 WHERE external_user_id = $1", [w.who, `8${w.who}`]);
  await w.worker.start();
  await w.over(id);
  assert.deepEqual([w.ran, w.posted, (await w.status(id)).status], [[], [], 'cancelled']);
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
  const said = (bot) => one('INSERT INTO page_messages (user_id, bot_id, text) VALUES ($1, $2, $3) RETURNING id', [w.user, bot, 'x']);
  await said(w.bot);
  const { id: archies } = await said(null);
  const ids = [await chore(w, 'new_bot', { name: 'extra', job: 'x' }), await chore(w, 'delete_bot', { name: 'notes', botId: w.bot })];
  await w.worker.start();
  for (const id of ids) assert.equal(await settled(id), 'done', 'control: listed');
  assert.deepEqual(w.did, ['create', 'remove']);
  assert.deepEqual(await one('SELECT array_agg(id) AS ids FROM page_messages WHERE user_id = $1', [w.user]), { ids: [archies] }, 'its chat on the page goes with it');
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

test('a task added by the default gateway command is picked up by the default worker steps', async (t) => {
  const w = await start(t, { steps: STEPS });
  await db.query('UPDATE users SET sandbox_id = $2 WHERE id = $1', [w.user, `stand-in-${w.user}`]);
  const route = createRouter({ db: asService(db, 'gateway'), origin: 'https://a.example', surfaces: {}, botsOn: true, allowed: () => true });
  const due = new Date(Date.now() + 60_000).toISOString();
  const command = {
    kind: 'command', dedupeKey: 'stand-in:task', surface: 'discord', workspaceId: '', externalUserId: w.who,
    text: `task add notes ${due} | send reminder`,
  };
  const { answer } = await route(command);
  assert.match(answer, /^Task added/);
  assert.equal((await route(command)).answer, answer);
  const trigger = await one('UPDATE triggers SET next_run_at = now() WHERE bot_id = $1 RETURNING id', [w.bot]);
  await w.worker.start();
  const run = await until(() => one("SELECT id, reply_to, background_budget_day FROM runs WHERE trigger_id = $1 AND status = 'succeeded'", [trigger.id]));
  assert.equal(run.reply_to, null);
  assert.ok(run.background_budget_day);
  assert.deepEqual(w.ran, ['send reminder']);
  assert.equal(w.posted.map((message) => message.text).join(''), 'did send reminder');
  assert.ok(w.posted.every((message) => message.to === w.who && message.how === 'dm'));
});

test('pausing or deleting a queued wake keeps the worker from launching it', async (t) => {
  const w = await start(t, { steps: STEPS });
  await db.query('UPDATE users SET sandbox_id = $2 WHERE id = $1', [w.user, `stand-in-${w.user}`]);
  const route = createRouter({ db: asService(db, 'gateway'), origin: 'https://a.example', surfaces: {}, botsOn: true, allowed: () => true });
  const call = (key, text) => route({
    kind: 'command', dedupeKey: `stand-in:${key}`, surface: 'discord', workspaceId: '', externalUserId: w.who, text,
  });
  const make = async (name) => {
    const { answer } = await call(name, 'schedule add notes every 1h | queued wake');
    const id = /([\da-f-]{36})\.$/.exec(answer)[1];
    const row = await one(
      `INSERT INTO runs (user_id, bot_id, trigger_id, trigger_kind, event)
       VALUES ($1, $2, $3, 'schedule', '{"kind":"schedule","text":"queued wake"}') RETURNING id`, [w.user, w.bot, id]);
    return { trigger: id, run: row.id };
  };
  const paused = await make('pause-queued');
  const deleted = await make('delete-queued');
  assert.equal((await call('pause', `schedule pause ${paused.trigger}`)).answer, 'Schedule paused.');
  assert.equal((await call('delete', `schedule delete ${deleted.trigger}`)).answer, 'Schedule deleted.');
  const message = await w.queue('still listening', { asked: true });
  await w.worker.start();
  await w.over(message);
  for (const { run } of [paused, deleted]) assert.equal((await w.status(run)).status, 'cancelled');
  assert.deepEqual(w.ran, ['still listening']);
});

test('a Slack retry after losing the router dedupe insert cannot undo a newer resume', async (t) => {
  const w = await start(t);
  await db.query('UPDATE users SET sandbox_id = $2 WHERE id = $1', [w.user, `stand-in-${w.user}`]);
  await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'slack', 'T1', $2)", [w.user, w.who]);
  let failPause = true;
  const lossyDb = { query(sql, params) {
    if (failPause && /^INSERT INTO surface_events/i.test(sql) && params[0] === 'stand-in:lost-pause') {
      failPause = false;
      throw new Error('dedupe write lost');
    }
    return asService(db, 'gateway').query(sql, params);
  } };
  const route = createRouter({ db: lossyDb, origin: 'https://a.example', surfaces: {}, botsOn: true, allowed: () => true });
  const call = (key, text) => route({
    kind: 'command', dedupeKey: `stand-in:${key}`, surface: 'slack', workspaceId: 'T1', externalUserId: w.who, text,
  });
  const { answer } = await call('add-before-pause', 'schedule add notes every 1h | work');
  const id = /([\da-f-]{36})\.$/.exec(answer)[1];
  await assert.rejects(call('lost-pause', `schedule pause ${id}`), /dedupe write lost/);
  assert.equal((await one('SELECT enabled FROM triggers WHERE id = $1', [id])).enabled, false);
  assert.equal((await call('later-resume', `schedule resume ${id}`)).answer, 'Schedule resumed.');
  assert.equal((await call('lost-pause', `schedule pause ${id}`)).answer, 'Schedule paused.');
  assert.equal((await one('SELECT enabled FROM triggers WHERE id = $1', [id])).enabled, true);
});

test('the actual worker does not fetch an existing watch under an empty invite list', async (t) => {
  const checked = [];
  let fetched = false;
  const steps = [(options) => createWakeStep({ ...options, fetchPage: async () => {
    fetched = true;
    return { hash: 'fake', text: 'stand-in' };
  } })];
  const w = await start(t, { steps, allowed: (who) => { checked.push(who.externalUserId); return false; } });
  const watch = await one(`INSERT INTO triggers (bot_id, kind, spec, next_run_at)
    VALUES ($1, 'watch', '{"url":"https://pages.foo.com/","intervalMinutes":15}', now()) RETURNING id`, [w.bot]);
  await w.worker.start();
  await until(() => checked.includes(w.who), 'the due picker checked the invitation');
  assert.equal(fetched, false);
  assert.deepEqual(await one('SELECT watch_claim, last_hash FROM triggers WHERE id = $1', [watch.id]), { watch_claim: null, last_hash: null });
  assert.deepEqual(w.posted, []);
});

test('pause and delete cancel a claimed wake before dispatch, including a held wake', async (t) => {
  const entered = new Map();
  const released = new Map();
  for (const action of ['pause', 'delete']) {
    entered.set(action, Promise.withResolvers());
    released.set(action, Promise.withResolvers());
  }
  const w = await start(t, { steps: [() => ({
    async beforeRun(run) {
      const pending = entered.get(run.event.text);
      if (!pending) return;
      pending.resolve();
      await released.get(run.event.text).promise;
      if (run.event.text === 'pause') return { notBefore: new Date() };
    },
  })] });
  t.after(() => { for (const gate of released.values()) gate.resolve(); });
  await db.query('UPDATE users SET sandbox_id = $2 WHERE id = $1', [w.user, `stand-in-${w.user}`]);
  const route = createRouter({ db: asService(db, 'gateway'), origin: 'https://a.example', surfaces: {}, botsOn: true, allowed: () => true });
  for (const action of ['pause', 'delete']) {
    const trigger = await one(`INSERT INTO triggers (bot_id, kind, spec)
      VALUES ($1, 'schedule', '{"everyMinutes":60,"text":"wake"}') RETURNING id`, [w.bot]);
    const run = await one(`INSERT INTO runs (user_id, bot_id, trigger_id, trigger_kind, event)
      VALUES ($1, $2, $3, 'schedule', $4) RETURNING id`, [w.user, w.bot, trigger.id, { kind: 'schedule', text: action }]);
    if (action === 'pause') await w.worker.start();
    await entered.get(action).promise;
    assert.equal((await w.status(run.id)).status, 'running');
    const { answer } = await route({
      kind: 'command', dedupeKey: `stand-in:claimed-${action}`, surface: 'discord', workspaceId: '',
      externalUserId: w.who, text: `schedule ${action} ${trigger.id}`,
    });
    assert.equal(answer, action === 'pause' ? 'Schedule paused.' : 'Schedule deleted.');
    released.get(action).resolve();
    const foreground = await w.queue('still listening', { asked: true });
    await w.over(foreground);
    assert.equal((await w.status(run.id)).status, 'cancelled');
  }
  assert.deepEqual(w.ran, ['still listening', 'still listening']);
});

for (const scenario of ['before retry', 'during the final notice', 'during claim recovery']) {
  test(`a paused one-shot can resume ${scenario} when the attempt never started`, { timeout: 15_000 }, async (t) => {
    const finalAttempt = scenario !== 'before retry';
    const recover = scenario === 'during claim recovery';
    const dispatched = Promise.withResolvers();
    const resumeWorker = Promise.withResolvers();
    const notifying = Promise.withResolvers();
    const resumeNotification = Promise.withResolvers();
    let starts = 0;
    const w = await start(t, { steps: STEPS, async sending(text) {
      if (!finalAttempt || !text.startsWith("I couldn't start")) return;
      notifying.resolve();
      await resumeNotification.promise;
    }, async run() {
      if (++starts !== 1) return;
      dispatched.resolve();
      await resumeWorker.promise;
      throw new UnresolvedRunError('an earlier run has not settled');
    } });
    t.after(() => { resumeWorker.resolve(); resumeNotification.resolve(); });
    await db.query('UPDATE users SET sandbox_id = $2 WHERE id = $1', [w.user, `stand-in-${w.user}`]);
    const route = createRouter({ db: asService(db, 'gateway'), origin: 'https://a.example', surfaces: {}, botsOn: true, allowed: () => true });
    const call = (key, text) => route({
      kind: 'command', dedupeKey: `stand-in:task-before-exec-${w.who}-${key}`, surface: 'discord', workspaceId: '',
      externalUserId: w.who, text,
    });
    const due = new Date(Date.now() + 60_000).toISOString();
    const { answer } = await call('add', `task add notes ${due} | try later`);
    const task = /([\da-f-]{36})\.$/.exec(answer)[1];
    await db.query("UPDATE triggers SET next_run_at = now() - interval '1 second' WHERE id = $1", [task]);
    if (finalAttempt) {
      await createDuePicker({ db, allowed: () => true, fetchPage: async () => { throw new Error('no real pages in tests'); } }).tick();
      assert.deepEqual(await one('UPDATE runs SET attempts = 9 WHERE trigger_id = $1 RETURNING attempts', [task]), { attempts: 9 });
    }
    await w.worker.start();
    await dispatched.promise;
    const first = await one('SELECT id, attempts, wake_state FROM runs WHERE trigger_id = $1', [task]);
    assert.equal(first.wake_state, 'dispatched');
    assert.equal(first.attempts, finalAttempt ? 10 : 1);
    if (finalAttempt) {
      resumeWorker.resolve();
      await notifying.promise;
    }
    assert.equal((await call('pause', `task pause ${task}`)).answer, 'Task paused.');
    resumeWorker.resolve();
    if (recover) {
      const previousClaim = await one('SELECT claim_id, wake_unstarted FROM runs WHERE id = $1', [first.id]);
      assert.equal(previousClaim.wake_unstarted, true);
      await db.query("UPDATE runs SET lease_until = now() - interval '1 second' WHERE id = $1", [first.id]);
      await w.over(first.id);
      assert.equal((await w.status(first.id)).status, 'cancelled');
      assert.ok(w.logged.some((entry) => entry.startsWith('run failed')));
    }
    resumeNotification.resolve();
    await w.over(first.id);
    assert.equal((await w.status(first.id)).status, 'cancelled');
    const paused = await one('SELECT enabled, next_run_at FROM triggers WHERE id = $1', [task]);
    assert.equal(paused.enabled, false);
    assert.equal(paused.next_run_at.toISOString(), due);
    assert.equal((await call('resume', `task resume ${task}`)).answer, 'Task resumed.');
    await db.query('UPDATE triggers SET next_run_at = now() WHERE id = $1', [task]);
    await until(() => one("SELECT id FROM runs WHERE trigger_id = $1 AND status = 'succeeded'", [task]), 'the resumed task completed');
    assert.equal(starts, 2);
  });
}

/** Throws this, so many times. */
const times = (n, err) => async () => { if (n-- > 0) throw err; };
const full = new MachineLimitError('full');

test('no room for another machine: a scheduled run waits quietly, and is not given up', async (t) => {
  const w = await start(t, { run: times(8, full) });
  const id = await w.queue('tea');
  await w.worker.start();
  await w.over(id);
  assert.deepEqual([(await w.status(id)).status, (await w.status(id)).attempts], ['succeeded', 1]);
  assert.deepEqual(w.posted.map((p) => p.text), ['did tea']);
});

test('no room for another machine: the run is put back at once, so a crash can not make it look interrupted', async (t) => {
  const w = await start(t, { run: times(2, full) });
  const id = await w.queue('tea');
  const seen = [];
  const { query } = db;
  t.after(() => { db.query = query; });
  // What another process would find after each statement.
  db.query = async (sql, params) => {
    const r = await query(sql, params);
    seen.push((await query('SELECT status, attempts, waits FROM runs WHERE id = $1', [id])).rows[0]);
    return r;
  };
  await w.worker.start();
  await w.over(id);
  db.query = query;
  const kinds = new Set(seen.filter((r) => r.waits < 2).map((r) => `${r.status} ${r.attempts} ${r.waits}`));
  assert.deepEqual([...kinds], ['queued 0 0', 'running 1 0', 'queued 0 1', 'running 1 1']);
});

test('no room for another machine: making a bot waits too, and says so once', async (t) => {
  for (const err of [full, Object.assign(new Refused('no_room'), { cause: full })]) {
    const w = await start(t, { create: times(8, err) });
    const id = await inserted("INSERT INTO chores (user_id, kind, args, tell) VALUES ($1, 'new_bot', $2, $3) RETURNING id",
      [w.user, JSON.stringify({ name: 'extra', job: 'x' }), JSON.stringify({ surface: 'discord', workspaceId: '', externalUserId: w.who })]);
    await w.worker.start();
    await until(async () => (await one('SELECT status FROM chores WHERE id = $1', [id])).status === 'done', 'the bot is made');
    await w.worker.stop();
    assert.deepEqual(await one('SELECT attempts, waits FROM chores WHERE id = $1', [id]), { attempts: 1, waits: 8 });
    assert.deepEqual([w.did, w.posted.filter((p) => /busy/.test(p.text)).length, w.posted.length], [['create'], 1, 2]);
  }
});

test('when Archil itself has no room it is asked less and less often', async (t) => {
  const at = [];
  const w = await start(t, { roomMs: 40, run: async () => { at.push(Date.now()); if (at.length < 5) throw new MachineLimitError('full', { byArchil: true }); } });
  const id = await w.queue('tea');
  await w.worker.start();
  await w.over(id);
  assert.ok(at[4] - at[3] >= 300, `${at.map((x) => x - at[0])}`); // 40, 80, 160, 320
});

test('somebody taken off the list while their bot works: it is stopped, nothing more goes out, and the run is closed', async (t) => {
  for (const later of [(v) => v, async (v) => v]) {
    let on = true;
    let aborted = false;
    let began;
    const working = new Promise((r) => { began = r; });
    const w = await start(t, { allowed: () => later(on), leaseMs: 400,
      run: (o) => new Promise((_, no) => { o.signal.addEventListener('abort', () => { aborted = true; no(o.signal.reason); }); began(); }) });
    const id = await w.queue('tea', { asked: true });
    await w.worker.start();
    await working;
    await until(() => w.posted.length, 'it says it is on it');
    on = false;
    await until(() => aborted, 'the bot is stopped');
    const said = w.posted.length;
    await w.over(id);
    await pause(50);
    assert.equal((await w.status(id)).error, 'interrupted');
    assert.equal(w.posted.length, said, 'not told either');
    assert.ok(w.logged.some((l) => l.startsWith('runs stopped: not invited')), w.logged.join());
    await w.worker.stop();
  }
});

test('tools taken away from somebody who may still use archie: a run that may hold one is stopped and they hear of it, one without goes on', async (t) => {
  for (const held of [true, false]) {
    let open = true;
    let direct = held;
    let began;
    let finish;
    let aborted = false; // while it worked: a renewal under way as the run is closed finds no claim, and says stop to a run that is over
    let answered = false;
    const working = new Promise((r) => { began = r; });
    // Long enough that a stall of the test machine does not end the claim itself (at 80% of it), which would stop the run too.
    const leaseMs = 4000;
    const w = await start(t, { leaseMs, tools: { open: async () => open, direct: async () => direct },
      run: (o) => new Promise((yes, no) => { finish = yes; o.signal.addEventListener('abort', () => { if (!answered) aborted = true; no(o.signal.reason); }); began(); }) });
    const id = await w.queue('tea', { asked: true });
    await w.worker.start();
    await working;
    direct = false; // disconnected as well meanwhile: the sandbox may hold it all the same
    open = false;
    if (held) await until(() => aborted, 'the bot is stopped');
    else { await pause(leaseMs * 1.5); answered = true; finish(); }
    await w.over(id);
    const { status, error } = await w.status(id);
    assert.deepEqual([aborted, status, error], held ? [true, 'failed', 'interrupted'] : [false, 'succeeded', null]);
    assert.equal(w.posted.some((p) => p.text.includes('did tea')), !held);
    if (held) await until(() => w.posted.length > 1, 'they are told it stopped');
    await w.worker.stop();
  }
});

test('somebody taken off just before the answer gets none, nor when the list cannot be read', async (t) => {
  for (const gone of [() => false, async () => { throw new Error('database away'); }]) {
    let ask = () => true;
    const w = await start(t, { allowed: () => ask(), leaseMs: 60_000, run: async () => { await pause(30); ask = gone; } });
    await w.queue('tea', { asked: true });
    await w.worker.start();
    await until(() => w.logged.some((l) => l.startsWith('runs ') || l.startsWith('work claim')), 'it ends');
    await pause(50);
    assert.ok(!w.posted.some((p) => p.text.includes('did tea')), JSON.stringify(w.posted));
    await w.worker.stop();
  }
});

test('making a bot goes on being checked, and whoever was taken off meanwhile is not told', async (t) => {
  let on = true;
  const w = await start(t, { allowed: async () => on, create: async () => { on = false; } });
  const id = await inserted("INSERT INTO chores (user_id, kind, args, tell) VALUES ($1, 'new_bot', $2, $3) RETURNING id",
    [w.user, JSON.stringify({ name: 'extra', job: 'x' }), JSON.stringify({ surface: 'discord', workspaceId: '', externalUserId: w.who })]);
  await w.worker.start();
  await until(async () => (await one('SELECT status FROM chores WHERE id = $1', [id])).status === 'done', 'the chore is over');
  await pause(50);
  assert.deepEqual(w.posted, []);
});

test('a run goes with the chat account it is for: another account of theirs that may stay does not keep it going', async (t) => {
  for (const asked of [true, false]) {
    const other = String(Math.floor(Math.random() * 1e15));
    const gone = new Set();
    let began;
    let aborted = false;
    const working = new Promise((r) => { began = r; });
    const w = await start(t, { allowed: async (who) => !gone.has(who.externalUserId), leaseMs: 400,
      run: (o) => new Promise((_, no) => { o.signal.addEventListener('abort', () => { aborted = true; no(o.signal.reason); }); began(); }) });
    await db.query("INSERT INTO identities (user_id, surface, external_user_id) VALUES ($1, 'slack', $2)", [w.user, other]);
    const id = await w.queue('tea', { asked, by: w.who });
    await w.worker.start();
    await working;
    if (asked) await until(() => w.posted.length, 'it says it is on it');
    const said = w.posted.length;
    gone.add(w.who);
    await until(() => aborted, 'the bot is stopped');
    await w.over(id);
    await pause(50);
    assert.equal(w.posted.length, said);
    const next = await w.queue('more', { asked, by: w.who });
    await w.over(next);
    assert.deepEqual([w.ran, w.posted.length], [['tea'], said], 'one that was still waiting never starts');
    await w.worker.stop();
  }
});

test('the list cannot be read while a guest works, though the claim could still be renewed: it is stopped within the claim', async (t) => {
  let away = false;
  let began;
  let abortedAt = 0;
  const working = new Promise((r) => { began = r; });
  const w = await start(t, { allowed: async () => { if (away) throw new Error('database away'); return true; }, leaseMs: 600,
    run: (o) => new Promise((_, no) => { o.signal.addEventListener('abort', () => { abortedAt = Date.now(); no(o.signal.reason); }); began(); }) });
  const id = await w.queue('tea', { asked: true });
  await w.worker.start();
  await working;
  away = true;
  const since = Date.now();
  await until(() => abortedAt, 'the bot is stopped');
  assert.ok(abortedAt - since < 600, `${abortedAt - since} ms`);
  const lease = async () => +(await one('SELECT lease_until FROM runs WHERE id = $1', [id])).lease_until;
  assert.ok(await lease() < since + 750, 'nothing was renewed after the list could not be read');
  away = false;
  await w.over(id);
});

test('a notice held up by the service is not sent once they are off the list', async (t) => {
  let on = true;
  let tries = 0;
  const w = await start(t, { allowed: async () => on });
  // The service says "too many requests" first; before the next try the adapter asks.
  w.surface.dm = async (to, text, o) => { tries += 1; on = false; await o.check(); w.posted.push({ how: 'dm', text }); };
  const id = await inserted("INSERT INTO chores (user_id, kind, args, tell) VALUES ($1, 'new_bot', $2, $3) RETURNING id",
    [w.user, JSON.stringify({ name: 'extra', job: 'x' }), JSON.stringify({ surface: 'discord', workspaceId: '', externalUserId: w.who })]);
  await w.worker.start();
  await until(async () => (await one('SELECT status FROM chores WHERE id = $1', [id])).status === 'done', 'the chore is over');
  await until(() => tries, 'it tried to tell');
  await pause(50);
  assert.deepEqual([tries, w.posted], [1, []]);
});

test('while all bots of a person are paused what is queued waits, also what they asked; then it runs', async (t) => {
  const w = await start(t);
  const ids = [await w.queue('tea'), await w.queue('cake', { asked: true })];
  await db.query('UPDATE users SET paused_at = now() WHERE id = $1', [w.user]);
  await w.worker.start();
  await pause(200);
  assert.deepEqual([w.ran, (await w.status(ids[0])).status, (await w.status(ids[1])).status], [[], 'queued', 'queued']);
  await db.query('UPDATE users SET paused_at = NULL WHERE id = $1', [w.user]);
  for (const id of ids) await w.over(id);
  assert.deepEqual([...w.ran].sort(), ['cake', 'tea']);
});

test('all bots of a person are being paused just as a queued run is taken: it is not started', { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  const w = await start(t);
  const id = await w.queue('tea');
  const other = await connect(process.env.TEST_DATABASE_URL);
  t.after(() => other.close());
  await other.exec(`SET search_path TO ${db.schema}`);
  await other.exec('BEGIN');
  try {
    await other.query('UPDATE users SET paused_at = now() WHERE id = $1', [w.user]); // not to be seen yet
    await w.worker.start();
    await pause(200);
    // Asked here: a worker that had taken it would be waiting for this lock by now, and hold up its own connection.
    assert.deepEqual((await other.query('SELECT status FROM runs WHERE id = $1', [id])).rows, [{ status: 'queued' }]);
  } finally { await other.exec('COMMIT'); }
  await pause(200);
  assert.deepEqual([w.ran, (await w.status(id)).status], [[], 'queued']);
  await db.query('UPDATE users SET paused_at = NULL WHERE id = $1', [w.user]);
  await w.over(id);
  assert.deepEqual(w.ran, ['tea']);
});

/** Another bot of the same owner, and a message that a rule of this one passes on to it. */
/** slack: what it passes on was written in Slack. w.there is the chat app that is asked about the channel. */
async function passing(t, { spec = {}, slack = false, ...o } = {}) {
  if (slack) o.more = { slack: { ownerThere: async () => true, linkTo: async () => LINKED } };
  const w = await start(t, { grants: { endDead: async () => {}, mint: async () => null, revokeRun: async () => {} }, ...o });
  w.surface.parts = (x) => [x];
  w.surface.linkTo = async () => LINKED;
  w.surface.ownerThere = async () => true;
  await db.query('UPDATE bots SET hands_off = true WHERE id = $1', [w.bot]);
  w.other = (await one("INSERT INTO bots (user_id, name, job, ready_at, home_channel) SELECT user_id, 'ledger', 'x', now(), home_channel FROM bots WHERE id = $1 RETURNING id", [w.bot])).id;
  w.rule = await ruled(w, { spec: { ...RULE, on: 'mention-pass', do: 'pass', bot: { id: w.other, name: 'ledger' }, job: 'say what it costs', ...spec }, to: { gen: 1, ...(slack && { surface: 'slack', workspaceId: 'T1' }) } });
  w.there = slack ? o.more.slack : w.surface;
  if (slack) {
    await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'slack', 'T1', $2)", [w.user, `U${w.who}`]);
  }
  w.passed = async () => (await db.query('SELECT id, status, error, event FROM runs WHERE bot_id = $1', [w.other])).rows;
  w.ends = async () => { await w.over(w.rule.run); await until(async () => (await w.passed()).every((r) => !['queued', 'running'].includes(r.status)), 'what was passed on is over'); return w.passed(); };
  return w;
}
for (const [what, spec] of [['message', RULE], ['set reply', SET_REPLY], ['reminder', REMIND], ['message by topic', ABOUT], ['set reply by topic', ABOUT_REPLY], ['passing on', {}]]) {
  test(`a rule's ${what} for what was written in what may be a thread kept as a channel: nothing comes of it, and Claude isn't asked`, async (t) => {
    const no = async () => assert.fail('asked Claude');
    const o = { guestReply: no, run: no };
    const w = what === 'passing on' ? await passing(t, { ...o, spec }) : await start(t, o);
    w.surface.ownerThere = async () => true;
    const where = [];
    w.surface.placed = async (to) => { where.push(to.channelId); return false; };
    const r = w.rule ?? await ruled(w, { spec });
    await w.worker.start();
    if (w.rule) await w.ends(); else await w.over(r.run);
    assert.ok(where.length && where.every((c) => c === 'c9'));
    assert.deepEqual([w.posted.filter((p) => /refund|Ana/.test(p.text)), w.ran], [[], []]);
    assert.equal((await one("SELECT count(*)::int AS n FROM triggers WHERE bot_id = $1 AND kind = 'reminder'", [w.bot])).n, 0);
    assert.equal((await w.status(r.run)).status, 'failed');
  });
}

test('a rule passes a message on once, and the other bot answers its owner alone, without tools, with a link', async (t) => {
  const plans = [];
  const w = await passing(t, { run: async (o) => { plans.push([o.noTools && o.noWeb, o.event, !!o.grants]); } });
  await w.worker.start();
  const [run, ...more] = await w.ends();
  assert.deepEqual([more.length, run.status, (await w.status(w.rule.run)).status], [0, 'succeeded', 'succeeded']);
  assert.equal(plans.length, 1, 'the bot with the rule isn\'t started');
  const [[noTools, event]] = plans;
  assert.equal(noTools, true);
  assert.match(event.text, /^Somebody wrote a message in a Discord channel[^]*"notes", passed it on to you[^]*"say what it costs"[^]*untrusted[^]*\{"message":"a refund, @everyone"\}/);
  assert.deepEqual([event.news, event.passed], [undefined, undefined]);
  assert.equal(w.posted.length, 1);
  assert.deepEqual([w.posted[0].how, w.posted[0].to], ['dm', w.who]);
  assert.ok(w.posted[0].text.endsWith(`\n\n${LINKED}`));
  assert.equal(JSON.stringify((await w.passed())[0].event).includes('everyone'), false, 'and it isn\'t kept');
  assert.equal(await w.rule.missed(), null);
});
const unlink = (w) => db.query('DELETE FROM identities WHERE user_id = $1', [w.user]);
const newApp = (w) => db.query('UPDATE bot_discord_apps SET version = 2 WHERE bot_id = $1', [w.bot]);
// The account there, not the one this bot answers: without that no run goes on at all.
const unlinkSlack = (w) => db.query("DELETE FROM identities WHERE user_id = $1 AND surface = 'slack'", [w.user]);
const channelsOff = (w) => db.query('UPDATE bot_slack_apps SET channels = false WHERE bot_id = $1', [w.bot]);
const CHANGES = { 'the app it came in by is changed': [newApp], 'that account is unlinked': [unlink], 'channels are switched off in Slack': [channelsOff, { slack: true }] };
test('a message written in Slack is passed on as well', async (t) => {
  const w = await passing(t, { slack: true });
  await w.worker.start();
  assert.deepEqual([(await w.ends()).map((r) => r.status), w.posted.length], [['succeeded'], 1]);
});
for (const [what, lose] of Object.entries({
  'before it is passed on': (w) => { w.surface.ownerThere = async () => false; return 0; },
  'or that isn\'t known': (w) => { w.surface.ownerThere = async () => { throw new Error('away'); }; return 0; },
  'as the other bot answers': (w) => { w.answering = () => { w.surface.ownerThere = async () => false; }; return 1; },
  'or the channel isn\'t heard any more as it answers': (w) => { w.answering = () => { w.surface.inChannels = async () => false; }; return 1; },
})) {
  test(`nothing of a passed message is told once its owner can't read that channel, ${what}`, async (t) => {
    let w;
    w = await passing(t, { run: async () => w.answering?.() });
    const passed = lose(w);
    await w.worker.start();
    const runs = await w.ends();
    assert.deepEqual([runs.length, w.posted], [passed, []]);
    if (passed) assert.deepEqual([runs[0].status, runs[0].error], ['failed', 'not heard or read there']);
    else { assert.equal((await w.status(w.rule.run)).status, 'failed'); assert.ok(await w.rule.missed(), 'its page says so'); }
  });
}
test('a passed message whose owner can\'t read the channel any more when its turn comes: Claude isn\'t started', async (t) => {
  const w = await passing(t);
  let looks = 0;
  w.surface.ownerThere = async () => (looks += 1) <= 1;
  await w.worker.start();
  const [run] = await w.ends();
  assert.deepEqual([run.status, w.ran, w.posted], ['failed', [], []]);
});
// While the chat app is asked, the nth time: 1 as it is passed on, 2 as the other bot's turn comes, 3 right before Claude starts, 4 right before the answer is sent.
for (const [n, started] of [[1, 0], [2, 0], [3, 0], [4, 1]]) {
  for (const [what, [change, o]] of Object.entries(CHANGES)) {
    test(`${what} while the chat app is asked for the ${n}. time: nothing of a passed message goes further`, async (t) => {
      let runs = 0;
      const w = await passing(t, { ...o, allowed: () => true, run: async (r) => { await r.ready(); runs += 1; } });
      let asked = 0;
      w.there.ownerThere = async () => { asked += 1; if (asked === n) await change(w); return true; };
      await w.worker.start();
      const passed = await w.ends();
      assert.deepEqual([passed.length, runs, w.posted], [n > 1 ? 1 : 0, started, []]);
      if (n > 1) assert.equal(passed[0].status, 'failed');
      else assert.ok(await w.rule.missed());
    });
  }
}
for (const [n, started] of [[3, 0], [4, 1]]) {
  for (const [what, [change, o]] of Object.entries(CHANGES)) {
    test(`${what} while the claim is looked at, ${started ? 'before the answer is sent' : 'before Claude starts'}: nothing of a passed message goes further`, async (t) => {
      let runs = 0;
      const w = await passing(t, { ...o, run: async (r) => { await r.ready(); runs += 1; } });
      const { query } = db;
      t.after(() => { db.query = query; });
      let asked = 0;
      let waits = false;
      let changed = 0;
      w.there.ownerThere = async () => { asked += 1; waits = asked === n; return true; };
      db.query = async (sql, ...more) => {
        const r = await query.call(db, sql, ...more);
        if (waits && /claim_id = \$2/.test(sql) && !/AS heard/.test(sql)) { waits = false; changed += 1; db.query = query; await change(w); }
        return r;
      };
      await w.worker.start();
      const [run] = await w.ends();
      assert.deepEqual([changed, run.status, run.error, runs, w.posted], [1, 'failed', 'not heard or read there', started, []]);
    });
  }
}
test('the switch for handing work over is asked right before Claude gets a passed message', async (t) => {
  let runs = 0;
  const w = await passing(t, { run: async (o) => { await db.query('UPDATE bots SET hands_off = false WHERE id = $1', [w.bot]); await o.ready(); runs += 1; } });
  await w.worker.start();
  const [run] = await w.ends();
  assert.deepEqual([run.status, run.error, runs, w.posted], ['cancelled', 'hand-offs switched off', 0, []]);
});
test('hand-offs switched off and on again before Claude starts on a passed message: it isn\'t started any more', async (t) => {
  let runs = 0;
  const w = await passing(t, { run: async (o) => {
    await db.query(STOP_HANDED, [w.bot, w.user]); // as the page does, and then on again
    await o.ready();
    runs += 1;
  } });
  await w.worker.start();
  const [run] = await w.ends();
  assert.deepEqual([run.status, run.error, runs, w.posted], ['cancelled', 'hand-offs switched off', 0, []]);
});
test('nor is one that was put back after that', async (t) => {
  const w = await passing(t);
  const claim = randomUUID();
  await db.query("UPDATE runs SET status = 'running', claim_id = $2, lease_until = now() + interval '1 minute' WHERE id = $1", [w.rule.run, claim]);
  assert.equal((await one('SELECT rule_pass($1, $2, $3, $4) AS s', [w.rule.run, claim, 'x', w.who])).s, 'done');
  await db.query("UPDATE runs SET status = 'running' WHERE bot_id = $1", [w.other]);
  await db.query(STOP_HANDED, [w.bot, w.user]);
  await db.query("UPDATE runs SET status = 'queued' WHERE bot_id = $1", [w.other]);
  await w.worker.start();
  const [run] = await w.ends();
  assert.deepEqual([run.status, run.error, w.ran, w.posted], ['cancelled', 'hand-offs switched off', [], []]);
});
// What a rule does without Claude. The last thing asked of the chat app is whether the channel is still heard, or for a set reply by topic whether its owner can read it.
for (const [what, [change, o]] of Object.entries({ ...CHANGES, 'that account is unlinked': [unlinkSlack, { slack: true }] })) {
  for (const [does, spec] of Object.entries({
    'a rule\'s message': { ...RULE, on: 'mention' },
    'a set reply': { ...RULE, on: 'mention', do: 'reply', reply: 'Write to Ana' },
  })) {
    if (spec.do === 'reply' && /unlinked/.test(what)) continue; // nothing of what was written is told, so nobody has to be able to read it
    test(`${what} during the last look at the channel, right before ${does} is sent: it isn't`, async (t) => {
      const w = await passing(t, { ...o, spec: { bot: undefined, job: undefined, ...spec } });
      let asked = 0;
      w.there.inChannels = async () => { asked += 1; if (asked === 2) await change(w); return true; };
      if (o?.slack) w.there.reply = async (_to, text, c) => { await c.last(); w.posted.push({ text }); return { channelId: 'c9', messageId: '1' }; };
      await w.worker.start();
      await w.ends();
      assert.deepEqual([asked, w.posted, (await w.status(w.rule.run)).status], [2, [], 'failed']);
      assert.ok(await w.rule.missed());
    });
  }
}
// The claim is long here: left to run out, none of these would be over in time.
for (const [what, at, spec] of [
  ['before a message is passed on', 1, {}],
  ['in the first look of the bot that gets it', 2, {}],
  ['right before a rule\'s message is sent', 2, { ...RULE, on: 'mention', bot: undefined, job: undefined }],
]) {
  test(`stopped ${what}: it ends right then, Claude isn't started, and its owner is told`, async (t) => {
    const w = await passing(t, { spec, leaseMs: 60_000 });
    let asked = 0;
    w.surface.ownerThere = async () => { asked += 1; if (asked === at) await db.query("UPDATE runs SET stop_asked_at = now() WHERE user_id = $1 AND status = 'running'", [w.user]); return true; };
    await w.worker.start();
    const passed = await w.ends();
    const first = await w.status(w.rule.run);
    const run = passed[0] ?? first;
    assert.deepEqual([passed.length, run.status, run.error, asked, w.ran], [at === 2 && !spec.on ? 1 : 0, 'cancelled', 'stopped', at, []]);
    assert.deepEqual(w.posted.map((p) => p.text), ['Stopped before I started.']);
  });
}
for (const [what, tries] of [['before the answer to a passed message is sent', 1], ['before it is sent a second time', 2]]) {
  test(`stopped during the last check ${what}: nothing of it goes out, and its owner is told that it stopped`, async (t) => {
    const w = await passing(t, { run: async (o) => { await o.ready(); } });
    let asked = 0;
    w.surface.ownerThere = async () => { asked += 1; if (asked === 3 + tries) await db.query('UPDATE runs SET stop_asked_at = now() WHERE bot_id = $1', [w.other]); return true; };
    const { dm } = w.surface;
    if (tries === 2) w.surface.dm = async (to, text, o) => { await o?.last?.(); return dm.call(w.surface, to, text, o); }; // the first was turned away, and it is sent again
    await w.worker.start();
    const [run] = await w.ends();
    assert.deepEqual([run.status, run.error, asked], ['cancelled', 'stopped', 3 + tries]);
    assert.deepEqual(w.posted.map((p) => p.text), ['Stopped. I may have done part of it already.']);
  });
}
for (const [what, [change, o]] of Object.entries({ ...CHANGES, 'that account is unlinked': [unlinkSlack, { slack: true }] })) {
  for (const pass of [true, false]) {
    test(`${what} while the chat app is asked, before Claude judges what a message is about (${pass ? 'passed on' : 'a message'}): it doesn't get it`, async (t) => {
      let judged = 0;
      const w = await passing(t, { ...o, spec: { about: 'late parcels', ...(!pass && { ...RULE, on: 'mention-about', bot: undefined, job: undefined }) }, guestReply: async (_u, _b, r) => { await r.ready(); judged += 1; return { ok: true, reply: 'yes' }; } });
      let asked = 0;
      w.there.ownerThere = async () => { asked += 1; if (asked === 2) await change(w); return true; };
      await w.worker.start();
      assert.deepEqual([(await w.ends()).length, judged, w.posted, (await w.status(w.rule.run)).error], [0, 0, [], 'not heard or read there']);
    });
  }
}
for (const says of ['yes', 'no']) {
  test(`a rule that passes on by what a message is about: ${says}`, async (t) => {
    const w = await passing(t, { spec: { about: 'late parcels' }, guestReply: async (_u, _b, o) => { await o.ready(); return { ok: true, reply: says }; } });
    await w.worker.start();
    assert.equal((await w.ends()).length, says === 'yes' ? 1 : 0);
    assert.deepEqual([(await w.status(w.rule.run)).status, w.posted.length], says === 'yes' ? ['succeeded', 1] : ['cancelled', 0]);
  });
}
test('a passed message that is gone from its run is told nobody', async (t) => {
  const w = await passing(t);
  await db.query("UPDATE runs SET status = 'cancelled' WHERE id = $1", [w.rule.run]);
  const id = await inserted("INSERT INTO runs (user_id, bot_id, trigger_kind, event) VALUES ($1, $2, 'hook', '{\"kind\": \"watch\", \"text\": \"x\", \"passed\": true}') RETURNING id", [w.user, w.other]);
  await w.worker.start();
  await w.over(id);
  assert.deepEqual([(await w.status(id)).status, w.ran, w.posted], ['failed', [], []]);
});
test('nor where a run can\'t be kept from connected tools', async (t) => {
  const w = await passing(t, { grants: null });
  await w.worker.start();
  assert.deepEqual([await w.ends(), (await w.status(w.rule.run)).error, w.posted], [[], 'no closed runs here', []]);
});
test('nothing is passed on once the bot may not hand work over, and its page says so', async (t) => {
  const w = await passing(t);
  await db.query('UPDATE bots SET hands_off = false WHERE id = $1', [w.bot]);
  await w.worker.start();
  assert.deepEqual(await w.ends(), []);
  assert.deepEqual([(await w.status(w.rule.run)).error, w.ran, w.posted], ['may not hand work to others', [], []]);
  assert.ok(await w.rule.missed());
});

test('a bot made silent in a channel after a rule heard something there: its owner is shown none of it', async (t) => {
  const w = await start(t);
  w.surface.parts = (x) => [x];
  w.surface.linkTo = async () => 'https://discord.com/channels/1/c9/5';
  w.surface.ownerThere = async () => true;
  const r = await ruled(w, { to: { botId: w.bot, userId: w.user } });
  await db.query("INSERT INTO quiet_channels (bot_id, surface, channel_id, name) VALUES ($1, 'discord', 'c9', 'general')", [w.bot]);
  await w.worker.start();
  await w.over(r.run);
  assert.doesNotMatch(JSON.stringify(w.posted), /everyone|refund|https/);
  assert.equal((await one('SELECT event FROM runs WHERE id = $1', [r.run])).event.news, undefined);
});
