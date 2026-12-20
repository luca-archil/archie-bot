import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWeb } from '../src/index.js';

async function serve(t, relay) {
  const web = createWeb({ db: { query: async () => ({ rows: [] }) }, origin: 'https://archie.test', oauth: {}, onboarding: {}, relay });
  await new Promise((r) => web.listen(0, '127.0.0.1', r));
  t.after(() => web.close());
  const base = `http://127.0.0.1:${web.address().port}`;
  return (o = {}) => fetch(`${base}/relay/v1`, { method: 'POST', headers: { 'content-type': 'application/json', ...o.headers }, body: o.body ?? '{}' });
}
const TOKEN = 'A'.repeat(43);

test('the relay route takes a bearer grant and a JSON body, from anywhere (no cookie, no origin), and nothing else', async (t) => {
  const seen = [];
  const post = await serve(t, { admit: async (t) => t === TOKEN, handle: async (r) => { seen.push(r); return { status: 200, json: { ok: 1 } }; } });
  assert.equal((await post({ headers: { authorization: `Bearer ${TOKEN}` } })).status, 200);
  assert.deepEqual({ token: seen[0].token, body: seen[0].body, gone: typeof seen[0].gone }, { token: TOKEN, body: '{}', gone: 'function' });
  for (const authorization of ['Bearer short', `bearer ${TOKEN}`, `Bearer ${'B'.repeat(43)}`, undefined]) {
    const r = await post({ headers: { cookie: 'x=1', ...(authorization ? { authorization } : {}) } });
    assert.equal(r.status, 401, 'no live grant: turned away before anything is read, whatever the body or type');
  }
  assert.equal((await post({ headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await post({ headers: { authorization: `Bearer ${TOKEN}` }, body: Buffer.from([0x7b, 0xff, 0x7d]) })).status, 400, 'invalid UTF-8 is not quietly repaired');
  assert.equal(seen.length, 1);
});

test('without a relay the route is not there', async (t) => {
  const post = await serve(t, null);
  assert.equal((await post({ headers: { authorization: `Bearer ${TOKEN}` } })).status, 404);
});

test('a request that is being answered is not gone, and one whose client hung up is', async (t) => {
  const states = [];
  let hold;
  const web = createWeb({ db: { query: async () => ({ rows: [] }) }, origin: 'https://archie.test', oauth: {}, onboarding: {},
    relay: { admit: async () => true, handle: async ({ body, gone }) => {
      const before = gone();
      if (body === '{"wait":1}') await new Promise((r) => { hold = r; });
      await new Promise((r) => setTimeout(r, 30));
      states.push({ body, before, after: gone() });
      return { status: 200, json: { jsonrpc: '2.0', id: 1, result: {} } };
    } } });
  await new Promise((r) => web.listen(0, '127.0.0.1', r));
  t.after(() => web.close());
  const url = `http://127.0.0.1:${web.address().port}/relay/v1`;
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` };
  assert.equal((await fetch(url, { method: 'POST', headers, body: '{"normal":1}' })).status, 200);
  assert.deepEqual(states[0], { body: '{"normal":1}', before: false, after: false }, 'the body was read and nobody left');
  const ctl = new AbortController();
  const hung = fetch(url, { method: 'POST', headers, body: '{"wait":1}', signal: ctl.signal }).catch(() => {});
  await new Promise((r) => setTimeout(r, 100));
  ctl.abort();
  await hung;
  await new Promise((r) => setTimeout(r, 100));
  hold();
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(states[1], { body: '{"wait":1}', before: false, after: true }, 'the client hung up while it waited');
});

test('a slow answer is an event stream with a line every so often, and an ended grant in it is told as an error', async (t) => {
  let release;
  const slow = new Promise((r) => { release = r; });
  const web = createWeb({ db: { query: async () => ({ rows: [] }) }, origin: 'https://archie.test', oauth: {}, onboarding: {}, relayStream: { afterMs: 40, everyMs: 30 },
    relay: { admit: async () => true, handle: async ({ body }) => (body === '{"quick":1}' ? { status: 200, json: { jsonrpc: '2.0', id: 1, result: {} } } : (await slow, body === '{"ended":1}' ? { status: 401, json: { error: 'no' } } : { status: 200, json: { jsonrpc: '2.0', id: 7, result: { ok: 1 } } })) } });
  await new Promise((r) => web.listen(0, '127.0.0.1', r));
  t.after(() => web.close());
  const go = (body) => fetch(`http://127.0.0.1:${web.address().port}/relay/v1`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` }, body });
  const quick = await go('{"quick":1}');
  assert.match(quick.headers.get('content-type'), /json/, 'a quick answer is plain JSON, as before');
  const a = go('{"slow":1}');
  const b = go('{"ended":1}');
  await new Promise((r) => setTimeout(r, 200));
  release();
  const [ra, rb] = await Promise.all([a, b]);
  assert.match(ra.headers.get('content-type'), /event-stream/);
  const ta = await ra.text();
  assert.ok((ta.match(/: keepalive/g) ?? []).length >= 2, 'a line came while it waited');
  assert.match(ta, /event: message\ndata: {"jsonrpc":"2.0","id":7,"result":{"ok":1}}\n\n$/);
  assert.match(await rb.text(), /"error":{"code":-32001,"message":"ended"}/);
});
