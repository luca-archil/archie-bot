// The lock, through the real `disk` SDK and our real adapter: one call there is a lookup and then one or more requests.
// From Lead's second review of step 6.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { migrateUp } from '@archie/db';
import { openTestDb } from '../../db/test/helpers.js';
import { createFakeArchil } from '../src/fake-archil.js';
import { createArchilApi } from '../src/archil.js';
import { createPgLocks, createPgStore, createProvisioner } from '../src/index.js';
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const until = async (ok) => { for (let i = 0; i < 1500; i++) { if (await ok()) return; await sleep(10); } throw new Error('never happened'); };
const FAST = { ttlMs: 800, pollMs: 10, graceMs: 2000 };
let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());
const mortal = () => { const p = { dead: false, query: (sql, ...a) => (p.dead && /user_locks/.test(sql) ? Promise.reject(new Error('dead')) : db.query(sql, ...a)) }; return p; };

// The real `disk` SDK and our real adapter, talking to a local server that plays Archil over the fake's state.
async function setup(t, hook) {
  const userId = (await db.query('INSERT INTO users DEFAULT VALUES RETURNING id')).rows[0].id;
  const bots = [];
  for (const n of ['a', 'b', 'c']) bots.push((await db.query('INSERT INTO bots (user_id, name) VALUES ($1, $2) RETURNING id', [userId, n])).rows[0].id);
  const fake = createFakeArchil({ onRun: async ({ argv }) => {
    if (argv[1] === 'end') return {};
    return { stdout: `${JSON.stringify({ type: 'result', status: 'succeeded' })}\n` };
  } });
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const [, id, verb = 'get'] = /^\/api\/sandboxes\/([^/?]+)(?:\/(\w+))?/.exec(req.url) ?? [];
    let raw = ''; for await (const c of req) raw += c;
    const at = { verb, n: seen.push(verb) };
    const reply = (status, body) => { if (!res.destroyed) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); } };
    const act = async () => {
      try {
        if (verb === 'stop') await fake.stopSandbox(id);
        if (verb === 'start') { const m = raw ? JSON.parse(raw).mounts : undefined; await fake.startSandbox(id, { mounts: m?.map((x) => ({ diskId: x.disk ?? x.disk_id, path: x.path, readOnly: !!x.read_only })) }); }
      } catch (e) { return reply(e.status ?? 500, { success: false, error: e.message }); }
      const s = fake.sandboxes.get(id); const now = new Date().toISOString();
      return reply(200, { success: true, data: { sandbox_id: id, name: s.name, labels: s.labels, status: s.status, created_at: now, last_active_at: now, mounts: s.mounts.map((m) => ({ disk_id: m.diskId, path: m.path, read_only: m.readOnly })) } });
    };
    if (!await hook?.({ ...at, req, res, act, reply, fake, id })) await act();
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const real = await createArchilApi({ apiKey: 'local-fake', region: 'aws-us-west-2', baseUrl: `http://127.0.0.1:${server.address().port}` });
  const { imageId } = await fake.buildImage({ dockerfile: 'FROM x' });
  const mk = (api, conn = db) => createProvisioner({ api, store: createPgStore(db), imageId, approvedImageId: imageId, locks: createPgLocks(conn, FAST), settle: { waitMs: 40, retryMs: 5, callMs: 20 } });
  const conn = mortal();
  const oldApi = { ...fake, stopSandbox: real.stopSandbox, startSandbox: real.startSandbox };
  const next = mk(fake);
  await next.provisionUser(userId); await next.addBot(userId, bots[0]);
  return { userId, bots, fake, old: mk(oldApi, conn), conn, next, seen, box: () => [...fake.sandboxes.values()][0] };
}

test('the real adapter works against the local server', async (t) => {
  const w = await setup(t);
  await w.old.addBot(w.userId, w.bots[1]);
  assert.deepEqual(w.seen, ['get', 'stop', 'get', 'start']);
});

test('a lookup before a stop is slow, lease and grace run out: the old holder must not stop the sandbox', async (t) => {
  let release; let late = 0;
  const w = await setup(t, async ({ verb, act }) => { if (verb === 'get' && !release) { await new Promise((r) => { release = r; }); await act(); return true; } if (verb === 'stop') late++; return false; });
  const p = w.old.addBot(w.userId, w.bots[1]); p.catch(() => {});
  await until(() => release);
  w.conn.dead = true;
  await w.next.addBot(w.userId, w.bots[2]);
  assert.equal(w.box().status, 'running');
  release();
  await assert.rejects(p);
  assert.equal(late, 0);
});

test('a stop whose connection breaks late is sent again by the SDK after the lease and grace are over', async (t) => {
  let cut; let stops = 0;
  const w = await setup(t, async ({ verb, res }) => { if (verb !== 'stop') return false; if (++stops > 1) return false; await new Promise((r) => { cut = r; }); res.destroy(); return true; });
  const p = w.old.addBot(w.userId, w.bots[1]); p.catch(() => {});
  await until(() => cut);
  w.conn.dead = true;
  await w.next.addBot(w.userId, w.bots[2]);
  const before = stops;
  cut();
  await assert.rejects(p);
  assert.equal(stops - before, 0);
});

test('a stop answered 504 then 409 by the retry must keep others out: the first may still happen', async (t) => {
  let stops = 0;
  const w = await setup(t, async ({ verb, reply }) => { if (verb !== 'stop') return false; stops++; reply(stops === 1 ? 504 : 409, { success: false, error: 'x' }); return true; });
  await assert.rejects(w.old.addBot(w.userId, w.bots[1]));
  const { rows: [r] } = await db.query('SELECT busy_id FROM user_locks WHERE user_id = $1', [w.userId]);
  assert.ok(r.busy_id);
});

test('the SDK does not send a stop again for a claim that runs out while the lock is being marked', async (t) => {
  const stops = () => w.seen.filter((v) => v === 'stop').length;
  const w = await setup(t, async ({ verb, reply }) => { if (verb !== 'stop') return false; reply(504, { success: false, error: 'timeout' }); return true; });
  const { query } = w.conn;
  let mine = true;
  w.conn.query = async (sql, ...a) => { const r = await query(sql, ...a); if (/SET busy_id = \$2/.test(sql) && stops() === 1) mine = false; return r; };
  await assert.rejects(w.old.addBot(w.userId, w.bots[1], { claim: async () => { if (!mine) throw new Error('claim lost'); } }));
  assert.equal(mine, false, 'it was about to send it again');
  assert.equal(stops(), 1);
});

test('a file write is checked too, and reads are not', async () => {
  const { sending } = await import('../src/locks.js');
  const asked = [];
  const server = http.createServer((req, res) => {
    asked.push(`${req.method} ${req.url.split('?')[0]}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ success: true, data: { id: 'dsk-0000000000000001', name: 'x' } }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const api = await createArchilApi({ apiKey: 'local-fake', region: 'aws-us-west-2', baseUrl: `http://127.0.0.1:${server.address().port}` });
  const check = async () => { throw new Error('not ours'); };
  await assert.rejects(sending.run({ check }, () => api.putFile('dsk-0000000000000001', 'a.md', 'x', { uid: 1001, gid: 1001, mode: 0o600 })), /not ours/);
  await assert.rejects(sending.run({ check }, () => api.deleteDisk('dsk-0000000000000001')), /not ours/);
  await assert.rejects(sending.run({ check }, () => api.createDisk({ name: 'x' })), /not ours/);
  assert.ok(asked.length && asked.every((x) => x.startsWith('GET ')), asked.join());
  server.closeAllConnections(); server.close();
});

test('a file write whose end was not seen keeps the lock: Archil may still run it', async () => {
  const { sending } = await import('../src/locks.js');
  let end = 'failed';
  const server = http.createServer((req, res) => {
    const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'POST' && req.url.startsWith('/api/disks/')) return json(202, { success: true, data: { execId: 'x1', status: 'running' } });
    if (req.url.startsWith('/api/exec/x1')) return json(200, { success: true, data: end === 'failed' ? { execId: 'x1', status: 'failed', error: 'lost' } : { execId: 'x1', status: 'completed', exitCode: 3, stderr: 'archie: no' } });
    return json(200, { success: true, data: { id: 'dsk-0000000000000001', name: 'x' } });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const api = await createArchilApi({ apiKey: 'local-fake', region: 'aws-us-west-2', baseUrl: `http://127.0.0.1:${server.address().port}` });
  const attrs = { uid: 1001, gid: 1001, mode: 0o600 };
  const change = { check: async () => {}, unclear: false };
  await assert.rejects(sending.run(change, () => api.putFile('dsk-0000000000000001', 'a.md', 'x', attrs)));
  assert.equal(change.unclear, true, 'an exec reported failed may have written, and may still be running');
  end = 'completed';
  const done = { check: async () => {}, unclear: false };
  await assert.rejects(sending.run(done, () => api.putFile('dsk-0000000000000001', 'a.md', 'x', attrs)), /exited 3/);
  assert.equal(done.unclear, false, 'it ran to the end and said no');
  server.closeAllConnections(); server.close();
});

// How long others wait after a first try at waking the sandbox failed and the SDK's second one worked.
async function wokeOnSecondTry(t, status, code, workMs) {
  let tries = 0;
  const server = http.createServer((req, res) => {
    const fail = req.method === 'POST' && tries++ === 0;
    const now = new Date().toISOString();
    res.writeHead(fail ? status : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(fail ? { success: false, error: 'x', code } : { success: true, data: { sandbox_id: 's1', name: 'x', labels: {}, status: 'running', created_at: now, last_active_at: now, mounts: [] } }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const api = await createArchilApi({ apiKey: 'local-fake', region: 'aws-us-west-2', baseUrl: `http://127.0.0.1:${server.address().port}` });
  const userId = (await db.query('INSERT INTO users DEFAULT VALUES RETURNING id')).rows[0].id;
  let woke;
  const first = createPgLocks(db, FAST).run(userId, async (lease) => {
    await lease.act((send) => send(() => api.resumeSandbox('s1')));
    woke = Date.now();
    await sleep(workMs);
  });
  await until(() => woke);
  let waited;
  await Promise.all([first, createPgLocks(db, FAST).run(userId, async () => { waited = Date.now() - woke; })]);
  assert.equal(tries, 2);
  return waited;
}

test("no room at first, then it works: the person's other bots needn't wait", async (t) => {
  const waited = await wokeOnSecondTry(t, 503, 'no_capacity', 1500);
  assert.ok(waited < 1000, `waited ${waited} ms`);
});

test('no answer at first, then it works: others wait for the grace, but not for the whole run as well', async (t) => {
  const waited = await wokeOnSecondTry(t, 502, undefined, 4000);
  assert.ok(waited > 1500 && waited < 3500, `waited ${waited} ms of a ${FAST.graceMs} ms grace`);
});
