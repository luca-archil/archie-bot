// The tool routes and the way back from a tool's own sign-in, through the real server, with a fake tool.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { migrateUp } from '@archie/db';
import { createConnections } from '@archie/connectors';
import { MachineLimitError } from '@archie/provision';
import { openTestDb } from '../../../packages/db/test/helpers.js';
import { fakeTool } from '../../../packages/connectors/test/fake-tool.js';
import { openSession } from '../src/access.js';
import { createWeb } from '../src/server.js';

const origin = 'https://archie.example';
async function start(t, { withTools = true } = {}) {
  const db = await openTestDb();
  t.after(() => db.close());
  await migrateUp(db);
  const person = async (externalId) => {
    const { rows: [{ id }] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
    await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'slack', 'T1', $2)", [id, externalId]);
    await db.query("INSERT INTO bots (user_id, name) VALUES ($1, 'scout')", [id]);
    return `__Host-archie_session=${await openSession(db, id)}`;
  };
  const w = { tool: fakeTool(), sealed: new Map(), logged: [], said: '', applied: 0, me: await person('U1'), other: await person('U2') };
  const vault = { get: async (k) => w.sealed.get(k) ?? null, set: async (k, v, { allowed }) => { if (!await allowed()) return false; w.sealed.set(k, v); return true; }, delete: async (k) => { w.sealed.delete(k); } };
  const connections = withTools ? createConnections({ db, vault, open: async () => true, fetch: w.tool.fetch, apply: async () => { if (w.full) throw new MachineLimitError('full'); w.applied += 1; } }) : undefined;
  const server = createWeb({ db, origin, oauth: {}, onboarding: {}, connections, allowed: () => true, log: (...a) => w.logged.push(a) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((r) => { server.close(r); server.closeAllConnections(); }));
  const at = `http://127.0.0.1:${server.address().port}`;
  w.call = async (action, body, cookie = w.me, from = origin) => {
    const res = await fetch(`${at}/api/connections${action}`, { method: 'POST', body: JSON.stringify(body), headers: { origin: from, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) } });
    const text = await res.text();
    w.said += text;
    return { status: res.status, ...JSON.parse(text) };
  };
  w.back = async ({ redirectUri = `${origin}/tools/callback/${'a'.repeat(22)}`, ...q }, cookie = w.me) => {
    const res = await fetch(`${at}${new URL(redirectUri).pathname}?${new URLSearchParams(q)}`, { redirect: 'manual', headers: cookie ? { cookie } : {} });
    assert.equal(res.status, 303);
    return res.headers.get('location');
  };
  return w;
}

test('a person connects a tool with a key and one with a sign-in, and no answer or log has a key in it', async (t) => {
  const w = await start(t);
  assert.equal((await w.call('', { name: 'keyed', url: 'https://keyed.docs.dev/mcp', key: 'key-of-sam' })).tool.name, 'keyed');
  const { signIn } = await w.call('', { name: 'notes', url: 'https://mcp.notes.dev/mcp' });
  assert.match(new URL(signIn).searchParams.get('redirect_uri'), /^https?:\/\/[^/]+\/tools\/callback\/[\w-]{22}$/);
  assert.ok(new URL(signIn).searchParams.get('redirect_uri').startsWith(origin));
  assert.equal(await w.back(w.tool.signIn(signIn)), '/#tools');
  assert.equal((await w.call('/enable', { name: 'keyed', bot: 'scout' })).ok, true);
  const { tools, presets } = await w.call('/list', {});
  assert.deepEqual(tools.map((x) => x.name).sort(), ['keyed', 'notes']);
  assert.ok(presets.length >= 10 && presets.every((p) => p.url.startsWith('https://') && !('key' in p && /\b(sk|ghp|pat)_/.test(p.key))), 'the list offers the presets, with no key in them');
  assert.ok(!presets.some((p) => p.name === 'google-calendar'), 'not without the relay');
  assert.deepEqual(tools.map((x) => x.bots), [['scout'], []]);
  assert.equal((await w.call('/disable', { name: 'keyed', bot: 'scout' })).ok, true);
  assert.equal((await w.call('/list', {})).open, true);
  assert.deepEqual([(await w.call('/list', {})).tools[0].bots, w.applied], [[], 1]);
  w.full = true;
  assert.deepEqual(await w.call('/remove', { name: 'keyed' }), { status: 409, error: 'no_room' });
  w.full = false;
  assert.equal((await w.call('/remove', { name: 'keyed' })).ok, true);
  assert.equal(w.applied, 2);
  assert.ok(!/key-of-sam|access-\d|refresh-\d/.test(w.said + JSON.stringify(w.logged)));
});

test("a sign-in only counts for the person who started it, once", async (t) => {
  const w = await start(t);
  const answer = w.tool.signIn((await w.call('', { name: 'notes', url: 'https://mcp.notes.dev/mcp' })).signIn);
  assert.equal(await w.back(answer, null), '/?problem=signed_out');
  assert.equal(await w.back(answer, w.other), '/?problem=sign_in_expired');
  assert.equal(await w.back({ state: answer.state, error: 'access_denied' }), '/?problem=cancelled');
  assert.equal(await w.back({ code: 'good' }), '/?problem=sign_in_expired');
  assert.deepEqual([(await w.call('/list', {})).tools, (await w.call('/list', {}, w.other)).tools, w.sealed.size], [[], [], 0]);
  assert.equal(await w.back({ ...answer, iss: 'https://login.other.dev' }), '/?problem=sign_in_expired');
  const again = w.tool.signIn((await w.call('', { name: 'notes', url: 'https://mcp.notes.dev/mcp' })).signIn);
  assert.equal(await w.back(again), '/#tools');
  assert.equal(await w.back(again), '/?problem=sign_in_expired');
});

test("other people, other sites and refused addresses get a code", async (t) => {
  const w = await start(t);
  const keyed = { name: 'keyed', url: 'https://keyed.docs.dev/mcp', key: 'key-of-sam' };
  assert.equal((await w.call('', keyed, null)).status, 401);
  assert.equal((await w.call('', keyed, w.me, 'https://other.example')).status, 403);
  await w.call('', keyed);
  assert.deepEqual(await w.call('/remove', { name: 'keyed' }, w.other), { status: 409, error: 'not_found' });
  assert.deepEqual(await w.call('/enable', { name: 'keyed', bot: 'scout' }, w.other), { status: 409, error: 'not_found' });
  for (const [url, error] of [['https://api.anthropic.com/mcp', 'reserved_address'], ['https://api.github.com/mcp', 'reserved_address'], ['http://keyed.docs.dev/', 'not_https'], [7, 'bad_address'], [undefined, 'bad_address']]) {
    assert.deepEqual(await w.call('', { name: 'x', url, key: 'key-of-kim' }), { status: 409, error });
  }
  for (const body of [{}, { name: 5 }, { name: { a: 1 } }]) for (const p of ['/enable', '/disable', '/remove', '']) assert.equal((await w.call(p, body)).status, 409, `${p} ${JSON.stringify(body)}`);
  const off = await start(t, { withTools: false });
  assert.deepEqual(await off.call('/list', {}), { status: 409, error: 'not_configured' });
  assert.equal(await off.back({ state: 'a', code: 'b' }), '/?problem=failed');
});
