import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDiscord } from '../src/index.js';
import { createFakeDiscord } from '../src/fake-discord.js';

const pause = (ms) => new Promise((r) => { setTimeout(r, ms); });
const until = async (ok, what) => { for (let i = 0; i < 500; i++) { if (await ok()) return; await pause(10); } assert.fail(`never happened: ${what}`); };

async function start(t, { fakeOptions, live, onIncoming, store, on, ...o } = {}) {
  const fake = on ?? await createFakeDiscord(fakeOptions).start();
  const heard = [];
  const logged = [];
  const discord = createDiscord({ ...fake, log: (e) => logged.push(e), live: { waitMs: 5, tickMs: 20, resumeMs: 400, ...live }, ...o });
  const stop = discord.listen(onIncoming ?? (async (m) => { heard.push(m); }), store);
  t.after(async () => { await stop(); if (!on) await fake.stop(); });
  return { fake, heard, logged, stop, texts: () => heard.map((m) => m.text) };
}
const sessionsMade = (fake) => fake.seen.filter(([op]) => op === 2).length;

test('live: direct messages, mentions and threads are normalized; the rest is ignored, our own words too', async (t) => {
  const { fake, heard, texts } = await start(t);
  await until(fake.connected, 'connected');
  fake.chat('1', 'not to us');
  fake.dmFrom('1', 'a bot', { author: { id: '1', bot: true } });
  fake.dmFrom('1', 'a hook', { webhook_id: '4' });
  fake.mention('1', 'joined', { type: 7 });
  const dm = fake.dmFrom('1', ' hello ');
  const m = fake.mention('2', 'research: whales');
  fake.channels.set(m.id, { id: m.id, type: 11, parent_id: '300' });
  fake.mention('2', 'and dolphins', { channel_id: m.id });
  await until(() => heard.length === 3, 'three');
  assert.deepEqual(texts(), ['hello', 'research: whales', 'and dolphins']);
  assert.deepEqual(heard[0], { kind: 'message', dedupeKey: `discord:message:${dm.id}`, surface: 'discord', workspaceId: '', externalUserId: '1', private: true, react: { channelId: fake.dmOf('1'), messageId: dm.id }, channelId: fake.dmOf('1'), threadId: fake.dmOf('1'), text: 'hello' });
  assert.deepEqual(heard.slice(1).map((x) => [x.channelId, x.threadId, x.private]), [['300', m.id, false], ['300', m.id, false]]);
  assert.deepEqual(fake.commands.get('archie').options[0].name, 'text');
});

test('live: a reply to a message is marked as one; a reply to our answer with the ping turned off is not a mention, so it is not heard', async (t) => {
  const { fake, heard } = await start(t);
  await until(fake.connected, 'connected');
  const answer = { id: 'A1', author: { id: fake.self ?? 'x' }, message_reference: { message_id: 'R0' } };
  fake.chat('2', 'no ping, a reply to our answer', { message_reference: { message_id: 'A1' }, referenced_message: answer });
  const plain = fake.mention('2', 'a fresh one');
  const reply = fake.mention('2', 'a reply', { message_reference: { message_id: 'Z9' }, referenced_message: { id: 'Z9', author: { id: '7' } } });
  await until(() => heard.length === 2, 'two');
  assert.deepEqual(heard.map((x) => [x.text, x.inReply]), [['a fresh one', undefined], ['a reply', true]]);
  assert.equal(heard[0].dedupeKey, `discord:message:${plain.id}`);
  assert.ok(reply.id);
});

test('live: a dropped connection neither loses nor doubles a message', async (t) => {
  const { fake, texts, logged } = await start(t);
  await until(fake.connected, 'connected');
  const want = [];
  for (let i = 0; i < 6; i++) {
    const say = (x) => { want.push(x); fake.dmFrom('1', x); };
    say(`${i} before`);
    if (i % 2) fake.cut(); else if (i === 2) fake.tell({ op: 7 }); else fake.close(4000);
    say(`${i} while away`);
    await until(() => !fake.connected() || logged.filter((x) => x === 'discord connected again').length > i, 'noticed');
    say(`${i} after`);
    await until(() => texts().length === want.length, `all of round ${i}`);
  }
  await pause(50);
  assert.deepEqual(texts(), want);
  assert.equal(sessionsMade(fake), 1, 'always the same session');
});

test('live: a connection that went quiet, or a session Discord forgot, is replaced', async (t) => {
  const { fake, texts, logged } = await start(t, { fakeOptions: { beatMs: 40 } });
  await until(fake.connected, 'connected');
  fake.silence();
  fake.dmFrom('1', 'unheard');
  await until(() => logged.includes('discord went quiet, reconnecting'), 'noticed');
  fake.silence(false);
  await until(() => texts().length === 1, 'sent again');
  fake.forget();
  fake.cut();
  await until(() => sessionsMade(fake) === 2 && fake.connected(), 'a new session');
  fake.dmFrom('1', 'fresh');
  await until(() => texts().includes('fresh'), 'heard');
  assert.deepEqual(texts(), ['unheard', 'fresh']);
});

test('live: a message is kept while it can\'t be handled, in order', async (t) => {
  let away = 3;
  const got = [];
  const { fake } = await start(t, { onIncoming: async (m) => { if (away-- > 0) throw new Error('database away'); got.push(m.text); } });
  await until(fake.connected, 'connected');
  fake.dmFrom('1', 'one');
  fake.dmFrom('1', 'two');
  await until(() => got.length === 2, 'both');
  assert.deepEqual(got, ['one', 'two']);
});

test('live: stopping doesn\'t wait for a message that can\'t be handled', async (t) => {
  let tried = 0;
  const { fake, stop } = await start(t, { live: { waitMs: 10_000 }, onIncoming: async () => { tried++; throw new Error('database away'); } });
  await until(fake.connected, 'connected');
  fake.dmFrom('1', 'three');
  await until(() => tried, 'tried');
  const from = Date.now();
  await stop();
  assert.ok(Date.now() - from < 1000);
});

test('live: a wrong token is said once and not tried again', async (t) => {
  const { fake, logged } = await start(t, { live: {} });
  await until(fake.connected, 'connected');
  fake.close(4004);
  await until(() => logged.some((x) => x.startsWith('discord refused')), 'said');
  await pause(100);
  assert.equal(fake.connected(), false);
});

test('live: a program that was frozen reconnects at once and hears what it missed', async (t) => {
  const fake = await createFakeDiscord().start();
  t.after(() => fake.stop());
  // The program's web calls don't matter here, only its connection: it gets the address from us.
  const code = `
    import { openLive } from ${JSON.stringify(new URL('../src/live.js', import.meta.url).href)};
    openLive({ address: async () => process.env.URL_, token: process.env.TOKEN_, intents: 4609, tickMs: 20, waitMs: 5,
      log: (e) => console.log('log ' + e), handle: async (type, d) => console.log('heard ' + d.content) });`;
  const p = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, URL_: fake.url, TOKEN_: fake.botToken }, stdio: ['ignore', 'pipe', 'inherit'] });
  const gone = once(p, 'exit');
  t.after(async () => { p.kill('SIGKILL'); await gone; });
  const lines = [];
  createInterface({ input: p.stdout }).on('line', (l) => lines.push(l));
  await until(() => lines.includes('log discord connected'), 'connected');
  p.kill('SIGSTOP');
  fake.silence(); // what is sent meanwhile goes nowhere, and nobody says the line is dead
  fake.dmFrom('1', 'while frozen');
  await pause(600);
  fake.silence(false);
  p.kill('SIGCONT');
  await until(() => lines.includes('heard while frozen'), 'heard');
  assert.ok(lines.includes('log paused for a while, reconnecting to discord'));
  assert.equal(lines.filter((l) => l.startsWith('heard')).length, 1);
  assert.equal(sessionsMade(fake), 1);
});

test('live: a connection that answers heartbeats but never lets us in is replaced, and the session is kept for a while', async (t) => {
  const { fake, texts, logged } = await start(t, { fakeOptions: { beatMs: 50 } });
  const tries = (op) => fake.seen.filter(([x]) => x === op).length;
  fake.hold(1);
  await until(() => tries(2) === 2 && fake.connected(), 'a second try');
  fake.hold(2);
  fake.cut();
  fake.dmFrom('1', 'meanwhile');
  await until(() => texts().length === 1, 'heard');
  assert.deepEqual([tries(6), tries(2)], [3, 2], 'the same session');
  fake.hold(3);
  fake.cut();
  await until(() => tries(2) === 3 && fake.connected(), 'a new session after three');
  assert.ok(logged.includes('discord did not let us in, reconnecting'));
});

test('live: a message that fails while we are stopping is not tried again', async (t) => {
  let fail;
  let tried = 0;
  const { fake, stop } = await start(t, { live: { waitMs: 10_000 }, onIncoming: () => { tried++; return new Promise((_, no) => { fail = no; }); } });
  await until(fake.connected, 'connected');
  fake.dmFrom('1', 'one');
  await until(() => fail, 'tried');
  const from = Date.now();
  const stopping = stop();
  fail(new Error('database away'));
  await stopping;
  assert.ok(Date.now() - from < 1000 && tried === 1);
});

/** Like the gateway's, for several processes one after the other. */
function shared() {
  const kept = { session: null, owner: null, fail: false, slow: 0, resuming: 0 };
  kept.open = () => {
    const me = {};
    return {
      async load() { kept.owner = me; return { session: kept.session, wait: kept.resuming }; },
      async save(s, ms) {
        if (kept.fail) throw new Error('database away');
        await pause(kept.slow);
        if (kept.owner !== me) return false;
        kept.session = structuredClone(s);
        kept.resuming = ms;
        return true;
      },
    };
  };
  return kept;
}

test('live: after a restart the next process goes on with the same session and hears what came in between', async (t) => {
  const kept = shared();
  const one = await start(t, { store: kept.open() });
  const { fake } = one;
  await until(fake.connected, 'connected');
  fake.dmFrom('1', 'before');
  await until(() => one.heard.length === 1, 'the first');
  kept.slow = 50;
  fake.dmFrom('1', 'just before');
  await until(() => one.heard.length === 2, 'the second');
  await one.stop(); // waits until it is written down
  kept.slow = 0;
  fake.dmFrom('1', 'while away');
  const two = await start(t, { on: fake, store: kept.open(), live: { resumeMs: 60_000 } });
  await until(() => two.heard.length, 'what came in between');
  fake.dmFrom('1', 'after');
  await until(() => two.heard.length === 2, 'the next');
  await until(() => kept.resuming === 0, 'once it is back nobody has to wait for it');
  assert.deepEqual([one.texts(), two.texts()], [['before', 'just before'], ['while away', 'after']]);
  assert.equal(sessionsMade(fake), 1);
});

test('live: what a process had received but not handled when it ended comes again', async (t) => {
  for (const how of ['stopped', 'died']) {
    const kept = shared();
    let tried = 0;
    const one = await start(t, { store: kept.open(), live: { waitMs: 10_000 },
      onIncoming: async ({ text }) => { if (text !== 'done') { tried++; throw new Error('database away'); } } });
    const { fake } = one;
    await until(fake.connected, 'connected');
    for (const x of ['done', 'stuck', 'behind it']) fake.dmFrom('1', x);
    await until(() => tried, 'tried');
    if (how === 'stopped') await one.stop();
    const two = await start(t, { on: fake, store: kept.open() });
    await until(() => two.heard.length >= 2, 'both');
    assert.deepEqual(two.texts(), ['stuck', 'behind it'], how);
    assert.equal(sessionsMade(fake), 1);
  }
});

test('live: a process that was replaced but still runs leaves the session alone', async (t) => {
  const kept = shared();
  const old = await start(t, { store: kept.open() });
  const { fake } = old;
  await until(fake.connected, 'connected');
  await until(() => kept.session, 'kept');
  const { id } = kept.session;
  const next = await start(t, { on: fake, store: kept.open() });
  await until(() => next.logged.includes('discord connected again'), 'taken over');
  await next.stop();
  fake.cut();
  await until(() => sessionsMade(fake) === 2, 'a session of its own');
  assert.ok(old.logged.includes('a newer process has the discord session'));
  fake.dmFrom('1', 'still here');
  await until(() => old.heard.length, 'it goes on');
  assert.equal(kept.session.id, id);
});

test('live: a session that is too old makes a new one, and a store that fails is only said', async (t) => {
  const kept = shared();
  kept.session = { id: 'long-gone', url: null, self: '1', seq: 7 };
  const fake = await createFakeDiscord().start();
  t.after(() => fake.stop());
  kept.session.url = fake.url;
  const a = await start(t, { on: fake, store: kept.open() });
  await until(fake.connected, 'connected');
  await until(() => kept.session.id !== 'long-gone', 'the new one is kept');
  kept.fail = true;
  fake.dmFrom('1', 'hello');
  await until(() => a.logged.includes('could not save the discord session'), 'said');
  kept.fail = false;
  fake.dmFrom('1', 'again');
  await until(() => a.heard.length === 2, 'both');
  await a.stop();
  const b = await start(t, { on: fake, store: kept.open() });
  await until(() => b.logged.includes('discord connected again'), 'connected again');
  await pause(30);
  assert.deepEqual([a.texts(), b.texts()], [['hello', 'again'], []]);
});

test('live: an old process that ends before the new one is back leaves it the session', async (t) => {
  const kept = shared();
  const old = await start(t, { store: kept.open() });
  const { fake } = old;
  await until(() => kept.session, 'kept');
  const store = kept.open();
  let go;
  let claimed = false;
  const held = new Promise((r) => { go = r; });
  const next = await start(t, { on: fake, store: { ...store, load: async () => { const s = await store.load(); claimed = true; await held; return s; } } });
  await until(() => claimed, 'claimed');
  fake.dmFrom('1', 'to the old one');
  await until(() => old.logged.includes('a newer process has the discord session'), 'told');
  await old.stop();
  fake.dmFrom('1', 'to nobody');
  go();
  await until(() => next.heard.length === 2, 'both');
  assert.deepEqual(next.texts(), ['to the old one', 'to nobody']);
});

test('live: an old process that can\'t tell whether the session is still its own doesn\'t go back to it', async (t) => {
  const kept = shared();
  const mine = kept.open();
  let away = false;
  const old = await start(t, { store: { ...mine, save: async (s, ms) => { if (away) throw new Error('database away'); return mine.save(s, ms); } } });
  const { fake } = old;
  await until(() => kept.session, 'kept');
  const line = [...fake.sessions.values()][0].ws;
  const next = await start(t, { on: fake, store: kept.open() });
  await until(() => next.logged.includes('discord connected again'), 'taken over');
  away = true;
  line.terminate();
  await until(() => old.logged.filter((x) => x === 'discord not reachable').length > 1, 'held back');
  fake.dmFrom('1', 'for the new one');
  await until(() => next.heard.length, 'heard');
  assert.equal(fake.seen.filter(([op]) => op === 6).length, 1, 'only the new one came back to it');
  away = false;
  await until(() => old.logged.includes('a newer process has the discord session'), 'told');
});

test('live: an old process that came back just as the new one started hands the session over', async (t) => {
  const kept = shared();
  const mine = kept.open();
  let next = false;
  const old = await start(t, { store: { ...mine, save: async (s, ms) => {
    const ok = await mine.save(s, ms);
    if (next) kept.owner = {}; // claimed right after the old one looked
    return ok;
  } } });
  const { fake } = old;
  await until(() => kept.session, 'kept');
  next = true;
  fake.cut();
  await until(() => old.logged.includes('a newer process has the discord session'), 'told');
  await until(() => sessionsMade(fake) === 2, 'its own');
  assert.equal(fake.seen.filter(([op]) => op === 6).length, 1);
});

test('live: one that was given up is there for the next process, whatever was handled after it', async (t) => {
  const kept = shared();
  const one = await start(t, { store: kept.open(), live: { waitMs: 1 },
    onIncoming: async ({ text }) => { if (text === 'bad') throw new Error('no'); one.heard.push({ text }); } });
  const { fake } = one;
  await until(fake.connected, 'connected');
  for (const x of ['first', 'bad', 'later']) fake.dmFrom('1', x);
  await until(() => one.heard.length === 2, 'the others');
  assert.ok(one.logged.includes('discord event given up'));
  await one.stop();
  const two = await start(t, { on: fake, store: kept.open() });
  await until(() => two.heard.length === 2, 'again');
  assert.deepEqual(two.texts(), ['bad', 'later']);
});

test('live: a new process lets an old one that is just coming back finish first, and then has the session', async (t) => {
  for (const how of ['in time', 'late', 'late, and its clock was set back', 'late, after a pause its steady clock did not see']) {
    const late = how !== 'in time';
    let back = 0;
    const clocks = { now: () => Date.now() - back, ...(how.includes('pause') && { steady: () => 0 }) };
    const kept = shared();
    const mine = kept.open();
    let go;
    const gate = new Promise((r) => { go = r; });
    let looked = false;
    const old = await start(t, { live: clocks, store: { ...mine, save: async (s, ms) => {
      const ok = await mine.save(s, ms);
      if (ms && !looked) { looked = true; await gate; } // it may go on, but is slow to
      return ok;
    } } });
    const { fake } = old;
    const resumes = () => fake.seen.filter(([op]) => op === 6).length;
    await until(() => kept.session && fake.connected(), 'kept');
    fake.cut();
    await until(() => looked, 'on its way back');
    const next = await start(t, { on: fake, store: kept.open() });
    await pause(late ? 250 : 50);
    assert.equal(resumes(), 0, 'the new one waits');
    if (how.includes('back')) back = 3_600_000;
    go();
    await until(() => old.logged.includes('a newer process has the discord session'), 'told');
    assert.equal(resumes(), late ? 0 : 1, how);
    await until(() => next.logged.includes('discord connected again'), 'taken over');
    fake.dmFrom('1', 'hello');
    await until(() => next.heard.length, 'the new one hears it');
    assert.equal(resumes(), late ? 1 : 2);
  }
});

test('live: one that is stopped while it waits leaves everything as it was', async (t) => {
  const kept = shared();
  kept.session = { id: 'x', url: 'ws://127.0.0.1:1', self: '1', seq: 3 };
  kept.resuming = 60_000;
  const before = structuredClone([kept.session, kept.resuming]);
  let claimed = false;
  const store = kept.open();
  const { stop, fake } = await start(t, { store: { ...store, load: async () => { const r = await store.load(); claimed = true; return r; } } });
  await until(() => claimed, 'claimed');
  await pause(20);
  await stop();
  await pause(20);
  assert.deepEqual([kept.session, kept.resuming], before);
  assert.equal(fake.seen.length, 0);
});
