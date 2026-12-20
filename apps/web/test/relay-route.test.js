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
