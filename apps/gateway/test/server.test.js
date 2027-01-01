import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import { loadConfig } from '@archie/core';
import { createGateway } from '@archie/gateway';
import { createSlack } from '@archie/slack';
import { createFakeSlack } from '@archie/slack/fake';

test('gateway: /healthz answers, other paths 404', async () => {
  const server = createGateway(loadConfig({ PORT: '0' }));
  server.listen(0);
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200);
    const body = await health.json();
    assert.equal(body.ok, true);
    assert.ok(body.missingConfig.includes('SLACK_APP_ID'));
    assert.equal((await fetch(`${base}/slack/events`, { method: 'POST' })).status, 404);
  } finally {
    server.close();
  }
});

test('gateway: a malformed request target gets 400 and the gateway keeps serving', async () => {
  const server = createGateway(loadConfig({ PORT: '0' }));
  server.listen(0);
  await once(server, 'listening');
  const { port } = server.address();
  try {
    // fetch() normalizes paths, so send the raw request line ourselves.
    const raw = await new Promise((resolve, reject) => {
      const sock = net.connect(port, '127.0.0.1', () => sock.end('GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
      let data = '';
      sock.on('data', (d) => { data += d; });
      sock.on('end', () => resolve(data));
      sock.on('error', reject);
    });
    assert.match(raw, /^HTTP\/1\.1 400 /);
    assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
  } finally {
    server.close();
  }
});

for (const kind of ['command', 'press']) {
  test(`Slack acknowledges a ${kind} before routing completes and follows up privately`, async (t) => {
    const fake = createFakeSlack();
    const path = kind === 'press' ? 'actions' : 'commands';
    const callback = `https://hooks.slack.com/${path}/T1/1/stand-in`;
    const release = Promise.withResolvers();
    const received = [];
    const followUp = Promise.withResolvers();
    const slack = createSlack({ ...fake, async fetch(url, init) {
      followUp.resolve({ url, init });
      return new Response(null, { status: 200 });
    } });
    const config = loadConfig({});
    const server = createGateway(config, { surfaces: { slack }, async route(incoming) {
      received.push(incoming);
      await release.promise;
      if (kind === 'press') throw new Error('stand-in handler failure');
      return { answer: 'A private <answer>' };
    } });
    server.listen(0, '127.0.0.1');
    t.after(() => { release.resolve(); server.close(); });
    await once(server, 'listening');
    const form = new URLSearchParams(fake.command('U1', 'list').body);
    form.set('response_url', callback);
    const interaction = kind === 'press'
      ? fake.press('U1', 'keep:1', { channel: 'C1', ts: '1.1' }, { response_url: callback })
      : fake.sign(form.toString(), 'application/x-www-form-urlencoded');
    const base = `http://127.0.0.1:${server.address().port}`;

    const endpoint = kind === 'press' ? 'interactions' : 'commands';
    const response = await fetch(`${base}/slack/${endpoint}`, { ...interaction, signal: AbortSignal.timeout(2500) });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {});
    release.resolve();

    const { url, init } = await Promise.race([
      followUp.promise, new Promise((_, reject) => { setTimeout(() => reject(new Error('missing follow-up')), 2500).unref(); }),
    ]);
    assert.equal(received.length, 1);
    assert.equal(received[0].kind, kind);
    assert.ok(!Object.values(received[0]).includes(callback));
    assert.equal(url, callback);
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.authorization, undefined);
    const expected = kind === 'press'
      ? { response_type: 'ephemeral', replace_original: false, text: 'Archie could not finish that. Try again in a moment.' }
      : { response_type: 'ephemeral', text: 'A private &lt;answer&gt;' };
    assert.deepEqual(JSON.parse(init.body), expected);
  });
}

test('Slack: a press on a card one person sees alone decides only once Slack took its buttons away, and what it came to goes in their place', async (t) => {
  const fake = createFakeSlack();
  let hold = null;
  const slack = createSlack({ ...fake, openMs: 400, fetch: async (...a) => { await hold; return fake.fetch(...a); } });
  const logged = [];
  let did = 0;
  let slow = 0;
  let during;
  let m;
  const route = Object.assign(async () => assert.fail('not routed'), { aside: async (p) => { await new Promise((r) => { setTimeout(r, slow); }); return ({ yes: { later: async () => { did += 1; during = m.text; return { text: 'Allowed.' }; } }, see: { now: async () => ({ text: 'x' }) } })[p.action] ?? null; } });
  const server = createGateway(loadConfig({}), { surfaces: { slack }, route, log: (...a) => logged.push(a) });
  server.listen(0);
  await once(server, 'listening');
  t.after(() => server.close());
  const send = async (action, more) => { const r = fake.press('U1', action, m, more); const res = await fetch(`http://127.0.0.1:${server.address().port}/slack/interactions`, { method: 'POST', signal: AbortSignal.timeout(5000), ...r }); return [res.status, await res.text()]; };
  const card = async () => { await slack.cardAlone({ channelId: 'C1', externalUserId: 'U1' }, 'Do it?', [{ action: 'yes', label: 'Allow once' }]); return fake.messages.at(-1); };
  const until = async (ok) => { for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => { setTimeout(r, 10); }); assert.ok(ok()); };
  m = await card();
  let go;
  hold = new Promise((r) => { go = r; });
  assert.deepEqual(await send('yes'), [200, '{}'], 'answered before anything is asked of Slack');
  assert.equal(did, 0);
  hold = go();
  await until(() => m.text === 'Allowed.');
  assert.match(during, /One moment/);
  assert.ok(!m.blocks.some((b) => b.type === 'actions'));
  m = await card();
  fake.gone = true;
  assert.deepEqual(await send('yes'), [200, '{}']);
  await new Promise((r) => { setTimeout(r, 50); });
  assert.deepEqual([did, m.text], [1, 'Do it?'], 'Slack took nothing, so nothing is decided');
  assert.equal(logged[0][0], 'gone before it was answered');
  // Slack has shown by then that the press failed, and would still take what follows: it took us too long, or it was old when it came.
  fake.gone = false;
  const pressedAt = (ms) => ({ actions: [{ type: 'button', action_id: 'yes', ...(ms !== null && { action_ts: ((Date.now() - ms) / 1000).toFixed(6) }) }] });
  for (const [wait, more] of [[500], [0, pressedAt(1000)], [200, pressedAt(300)]]) {
    slow = wait;
    await send('yes', more);
    await new Promise((r) => { setTimeout(r, 50); });
    assert.deepEqual([did, m.text], [1, 'Do it?'], 'too late, so nothing is decided and its buttons stay');
  }
  slow = 0;
  assert.ok(!JSON.stringify(logged).includes('hooks.slack.com'));
  assert.deepEqual(await send('see'), [200, '{}'], 'a button Slack never gets from us is not an error');
});
