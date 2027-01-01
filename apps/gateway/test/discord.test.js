// What Discord's three seconds mean for the gateway: it says "we have it" first, and then does it.
import { once } from 'node:events';
import http from 'node:http';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDiscord } from '@archie/discord';
import { createFakeDiscord } from '@archie/discord/fake';
import { createGateway } from '../src/server.js';

const until = async (ok) => { for (let i = 0; i < 500; i++) { if (await ok()) return; await new Promise((r) => { setTimeout(r, 10); }); } assert.fail('never happened'); };

async function start(t, route, more) {
  const fake = createFakeDiscord();
  const logged = [];
  const gateway = createGateway({ missing: [] }, { surfaces: { discord: { ...createDiscord(fake), ...more } }, route, log: (e) => logged.push(e) });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => { gateway.close(); gateway.closeAllConnections(); });
  const url = `http://127.0.0.1:${gateway.address().port}/discord/interactions`;
  return { fake, logged, url, send: async (r) => (await fetch(url, { ...r, signal: AbortSignal.timeout(2000) })).json() };
}

test('a command and a press are answered before anything is done, and what came of it follows', async (t) => {
  const order = [];
  let go;
  const w = await start(t, async (m) => { order.push(`start ${m.kind}`); await new Promise((r) => { go = r; }); order.push('done'); return { answer: 'Making two', later: async () => order.push('later') }; });
  const r = w.fake.command('1', 'new two "x"');
  assert.deepEqual(await w.send(r), { type: 5, data: { flags: 64 } });
  await until(() => go);
  assert.deepEqual([order, w.fake.answerTo(r)], [['start command'], null]);
  go();
  await until(() => order.includes('later'));
  assert.equal(w.fake.answerTo(r), 'Making two');
  go = null;
  assert.deepEqual(await w.send(w.fake.press('1', 'a', { id: '1', channel: '300' })), { type: 6 });
  await until(() => go);
  go();
  await until(() => order.filter((x) => x === 'later').length === 2);
  assert.equal(w.fake.calls.length, 1, 'a press that worked says nothing more');
});

test('when it fails after that, the person is told, after a press too, and the card stays as it is', async (t) => {
  const w = await start(t, async () => { throw new Error('database away'); });
  const r = w.fake.command('1', 'list');
  assert.equal((await w.send(r)).type, 5);
  await until(() => w.fake.answerTo(r));
  assert.match(w.fake.answerTo(r), /didn't work/);
  const p = w.fake.press('1', 'a', { id: '1', channel: '300' });
  assert.deepEqual(await w.send(p), { type: 6 });
  await until(() => w.fake.answerTo(p));
  assert.match(w.fake.answerTo(p), /didn't work/);
  const [method, path, body] = w.fake.calls.at(-1);
  assert.deepEqual([method, path.includes('@original'), body.flags & 64], ['POST', false, 64], 'a message only they see');
  assert.deepEqual(w.logged, ['request failed', 'request failed']);
});

test('nothing is done for a request Discord has given up on', async (t) => {
  let routed = 0;
  let held;
  let go;
  const incoming = { kind: 'command' };
  const w = await start(t, async () => { routed++; return {}; }, { receive: () => new Promise((r) => { held = true; go = () => r(incoming); }) });
  const req = http.request(w.url, { method: 'POST' });
  req.on('error', () => {});
  req.end('{}');
  await until(() => held);
  req.destroy();
  await new Promise((r) => { setTimeout(r, 100); });
  go();
  await until(() => w.logged.length);
  assert.deepEqual([routed, w.logged], [0, ['gone before it was answered']]);
});

test('a validly signed but malformed command is ignored: no crash and nothing reaches the router', async (t) => {
  const calls = [];
  const w = await start(t, async (m) => { calls.push(m); return { answer: 'x' }; });
  const base = JSON.parse(w.fake.command('1', 'hi').body);
  const command = (options) => ({ ...base, type: 2, data: { type: 1, name: 'archie', options } });
  for (const what of [command([null]), command({}), command('x'), command([{ name: 'text', value: true }]), command([{ name: 'text', value: { a: 1 } }]), command(null), command([{ name: 'text' }]), command([{ name: 'text', value: 'a' }, { name: 'text', value: 7 }]), { ...base, type: 3, data: null }]) {
    const r = w.fake.sign(JSON.stringify(what));
    const res = await fetch(w.url, { ...r, signal: AbortSignal.timeout(2000) });
    assert.notEqual(res.status, 500, JSON.stringify(what));
  }
  await new Promise((r) => { setTimeout(r, 50); });
  assert.deepEqual(calls, [], 'the router was never called');
});

test('a press that only who pressed is shown something for is answered at once, with that; everything else as before', async (t) => {
  const routed = [];
  let did = 0;
  const route = Object.assign(async (m) => { routed.push(m.action); return {}; }, { aside: async (m) => ({ see: { now: async () => ({ text: 'The card', buttons: [{ action: 'yes', label: 'Allow once', style: 'primary' }] }) }, yes: { later: async () => { did += 1; return { text: 'Done' }; } } })[m.action] ?? null });
  const w = await start(t, route);
  const on = { id: '1', channel: '300' };
  const card = await w.send(w.fake.press('1', 'see', on));
  assert.deepEqual([card.type, card.data.flags & 64, card.data.content, card.data.components[0].components.map((b) => b.custom_id)], [4, 64, 'The card', ['yes']]);
  const yes = w.fake.press('1', 'yes', on);
  const back = await fetch(w.url, { ...yes, signal: AbortSignal.timeout(2000) });
  assert.deepEqual([back.status, await back.text()], [202, ''], 'the answer went as a request of its own');
  await until(() => w.fake.answerTo(yes));
  assert.deepEqual([w.fake.answerTo(yes), w.fake.buttonsOf(yes), did, routed], ['Done', [], 1, []]);
  assert.deepEqual(await w.send(w.fake.press('1', 'another', on)), { type: 6 });
  await until(() => routed.length);
  assert.deepEqual(routed, ['another']);
});

test('a private answer is acted on only once Discord took ours: not when it is late, too busy or unclear, though the request is still open', async (t) => {
  let did = 0;
  const route = Object.assign(async () => ({}), { aside: async () => ({ later: async () => { did += 1; return { text: 'x' }; } }) });
  const w = await start(t, route);
  const ends = { late: (r) => w.fake.tooLate(r), busy: () => w.fake.slowDown(1) };
  for (const [what, end] of Object.entries(ends)) {
    const r = w.fake.press('1', 'yes', { id: '1', channel: '300' });
    end(r);
    w.logged.length = 0;
    const before = w.fake.calls.length;
    assert.equal((await fetch(w.url, { ...r, signal: AbortSignal.timeout(2000) })).status, 202, what);
    await new Promise((x) => { setTimeout(x, 50); });
    assert.deepEqual([did, w.logged, w.fake.answerTo(r)], [0, ['gone before it was answered'], null], what);
    assert.ok(w.fake.calls.length - before <= 1, `${what}: tried once`);
  }
});
