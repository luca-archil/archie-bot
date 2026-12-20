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
  const post = await serve(t, { handle: async (r) => { seen.push(r); return { status: 200, json: { ok: 1 } }; } });
  assert.equal((await post({ headers: { authorization: `Bearer ${TOKEN}` } })).status, 200);
  assert.deepEqual(seen[0], { token: TOKEN, body: '{}' });
  await post({ headers: { authorization: 'Bearer short' } });
  assert.equal(seen[1].token, undefined, 'a token of the wrong shape is no token');
  await post({ headers: { cookie: 'x=1', authorization: `bearer ${TOKEN}` } });
  assert.equal(seen[2].token, undefined);
  assert.equal((await post({ headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'text/plain' } })).status, 415);
  assert.equal(seen.length, 3);
});

test('without a relay the route is not there', async (t) => {
  const post = await serve(t, null);
  assert.equal((await post({ headers: { authorization: `Bearer ${TOKEN}` } })).status, 404);
});
