// The way in for other services: POST /hook/<secret>, without a session.
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { createWeb } from '../src/index.js';
import { createHookIn } from '../src/hook-in.js';

const SECRET = 'A'.repeat(43);
async function serve(t, hooks) {
  const logs = [];
  const web = createWeb({ db: { query: async () => ({ rows: [] }) }, origin: 'https://archie.test', oauth: {}, onboarding: {}, hooks, log: (...a) => logs.push(a) });
  await new Promise((r) => web.listen(0, '127.0.0.1', r));
  t.after(() => web.close());
  const port = web.address().port;
  return { port, logs, post: async (path = SECRET, o = {}) => { const r = await fetch(`http://127.0.0.1:${port}/hook/${path}`, { method: 'POST', body: 'hello', ...o }); return [r.status, await r.text(), r.headers.get('set-cookie')]; } };
}

test('a link that works takes text of any type from anywhere, and says no more than that', async (t) => {
  const seen = [];
  const { post, logs } = await serve(t, { admit: async (s) => s === SECRET, take: async (s, body) => { seen.push(body); return 'taken'; } });
  for (const [type, body] of [['application/json', '{"a":1}'], ['application/x-www-form-urlencoded', 'a=1'], ['text/plain', '']]) {
    assert.deepEqual(await post(SECRET, { headers: { 'content-type': type, origin: 'https://evil.example', cookie: 'x=1' }, body }), [202, '{"ok":true}', null]);
  }
  assert.deepEqual(seen, ['{"a":1}', 'a=1', '']);
  assert.deepEqual(logs, []);
});

test('whatever isn\'t a link that works now is the same 404', async (t) => {
  let answer = false;
  const { post } = await serve(t, { admit: async () => answer, take: async () => 'gone' });
  const off = await serve(t, null);
  const no = await post();
  assert.equal(no[0], 404);
  answer = true;
  const all = [await post(), await post('short'), await post(`${SECRET}/x`), await post(''), await post(SECRET, { method: 'GET', body: undefined }), await post(SECRET, { method: 'PUT' }), await off.post()];
  for (const one of all) assert.deepEqual(one, no);
});

test('too much, what is not text, and too many are refused', async (t) => {
  let answer = 'taken';
  const taken = [];
  const { post, logs } = await serve(t, { admit: async () => true, take: async (_, body) => { taken.push(body.length); if (answer === 'broken') throw new Error(`no ${SECRET}`); return answer; } });
  assert.equal((await post(SECRET, { body: 'a'.repeat(64 * 1024) }))[0], 202);
  assert.equal((await post(SECRET, { body: 'a'.repeat(64 * 1024 + 1) }))[0], 413);
  assert.equal((await post(SECRET, { body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array(70_000).fill(97)); c.close(); } }), duplex: 'half' }))[0], 413, 'without a length too');
  assert.equal((await post(SECRET, { body: Buffer.from([0x61, 0xff]) }))[0], 415);
  assert.equal((await post(SECRET, { headers: { 'content-encoding': 'gzip' } }))[0], 415);
  answer = 'full';
  assert.equal((await post())[0], 429);
  answer = 'broken';
  assert.equal((await post())[0], 500);
  assert.deepEqual(taken, [64 * 1024, 5, 5]);
  assert.ok(!JSON.stringify(logs).includes(SECRET), 'and the address is in no log');
});

test('a body that never ends is given up, and only so many are read at once', async (t) => {
  const hookIn = createHookIn({ hooks: { admit: async () => true, take: async () => 'taken' }, bodyMs: 150 });
  const answers = [];
  const web = http.createServer(async (req, res) => {
    const a = await hookIn(req, req.url);
    answers.push(a);
    if (a) res.writeHead(a[0]).end(); else res.destroy();
  });
  await new Promise((r) => web.listen(0, '127.0.0.1', r));
  t.after(() => { web.closeAllConnections(); web.close(); });
  const slow = () => new Promise((done) => {
    const req = http.request({ port: web.address().port, method: 'POST', path: `/hook/${SECRET}`, agent: false }, (res) => { res.resume(); done(res.statusCode); });
    req.on('error', () => done('cut'));
    req.write('a');
  });
  const got = await Promise.all(Array.from({ length: 33 }, slow));
  assert.deepEqual([got.filter((x) => x === 429).length, got.filter((x) => x === 'cut').length], [1, 32]);
  assert.equal((await fetch(`http://127.0.0.1:${web.address().port}/hook/${SECRET}`, { method: 'POST', body: 'x' })).status, 202, 'and there is room again');
});
