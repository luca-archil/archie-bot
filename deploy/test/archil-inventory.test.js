import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Archil } from 'disk';
import { allowed, shown, startGate, takeInventory } from '../archil-inventory.js';

const KEY = 'stand-in-key-0123456789';

// A stand-in for Archil that records every request it gets.
async function fakeArchil(t, { fail, more, odd } = {}) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization });
    const u = new URL(req.url, 'http://x');
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (fail && u.pathname === fail) return send(500, { success: false, error: `boom on ${u.pathname} with ${KEY}` });
    if (odd && u.pathname === odd.path) {
      const data = u.pathname === '/api/apps/postgres/instances' ? { instances: [], next_cursor: 'more' } : u.pathname === '/api/sandboxes' ? { sandboxes: [], next_cursor: 'more' } : [];
      return send(odd.status, { success: true, data });
    }
    const page = (body) => (more && u.pathname === more ? { ...body, nextCursor: 'more' } : body);
    const disk = (id) => ({ id, name: `name-${id}`, organization: 'org', status: 'ready', provider: 'aws', region: 'aws-us-west-2', createdAt: '2026-01-01T00:00:00Z' });
    if (u.pathname === '/api/disks') {
      return u.searchParams.get('cursor') === 'page-2'
        ? send(200, { success: true, data: [disk('dsk-0000000000000003')] })
        : send(200, { success: true, data: [disk('dsk-0000000000000001'), disk('dsk-0000000000000002')], nextCursor: 'page-2' });
    }
    if (u.pathname === '/api/disks/dsk-0000000000000002/services') {
      return send(200, page({ success: true, data: { services: [{ service_id: 'svc-1', owner: { type: 'disk' }, name: 'spindle-web', hostname: 'h', status: 'running', params: { token: 'secret-param' }, secrets: { password: 'secret-pass' }, image_id: 'a'.repeat(64), mounts: [], port: 8080, auth_mode: 'token', stop_timeout_seconds: 10, created_at: '2026-01-02T00:00:00Z', updated_at: '2026-01-02T00:00:00Z' }] } }));
    }
    if (/^\/api\/disks\/[^/]+\/services$/.test(u.pathname)) return send(200, { success: true, data: { services: [] } });
    if (u.pathname === '/api/sandboxes') return send(200, { success: true, data: { sandboxes: [{ sandbox_id: 'sbx-1', name: 'worker', status: 'running' }] } });
    if (u.pathname === '/api/apps/postgres/instances') return send(200, page({ success: true, data: { instances: [{ id: 'pg-1', name: 'spindle-db', app: 'postgres', status: 'running', created_at: '2026-01-03T00:00:00Z', outputs: { host: 'secret-host', username: 'u', database: 'd' } }] } }));
    send(404, { success: false, error: 'not here' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { upstream: `http://127.0.0.1:${server.address().port}`, seen };
}

async function folder(t) {
  const base = await mkdtemp(path.join(os.tmpdir(), 'archie-inventory-test-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  return path.join(base, 'archie-inventory');
}

test('the inventory lists every kind through GETs only and keeps the full list private', async (t) => {
  const { upstream, seen } = await fakeArchil(t);
  const dir = await folder(t);
  const { file, summary } = await takeInventory({ env: { ARCHIL_API_KEY: KEY }, dir, upstream, now: () => new Date('2026-12-17T10:00:00Z') });

  assert.ok(seen.length >= 6);
  assert.deepEqual([...new Set(seen.map((r) => r.method))], ['GET'], 'only GET ever reaches Archil');
  assert.ok(seen.every((r) => r.auth === `Bearer ${KEY}`), 'the gate adds the key; the SDK never had it');

  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal(path.dirname(file), dir);
  const text = await readFile(file, 'utf8');
  assert.ok(!text.includes(KEY), 'the key is not in the file');
  for (const secret of ['secret-host', 'secret-param', 'secret-pass']) assert.ok(!text.includes(secret), `no connection details or secrets are saved: ${secret}`);
  const inv = JSON.parse(text);
  assert.equal(inv.takenAt, '2026-12-17T10:00:00.000Z');
  assert.deepEqual(inv.disks.map((d) => d.id), ['dsk-0000000000000001', 'dsk-0000000000000002', 'dsk-0000000000000003'], 'all pages');
  assert.deepEqual(inv.diskServices, [{ id: 'svc-1', name: 'spindle-web', diskId: 'dsk-0000000000000002', status: 'running', template: null, imageId: 'a'.repeat(64), createdAt: '2026-01-02T00:00:00.000Z' }]);
  assert.deepEqual(inv.sandboxes.map((s) => [s.id, s.name, s.status]), [['sbx-1', 'worker', 'running']]);
  assert.deepEqual(inv.postgres, [{ id: 'pg-1', name: 'spindle-db', status: 'running', createdAt: '2026-01-03T00:00:00.000Z' }]);

  assert.deepEqual(summary.counts, { disks: 3, diskServices: 1, sandboxes: 1, postgres: 1, images: 'not listable' });
  assert.equal(summary.region, 'aws-us-west-2');
  assert.match(summary.sha256, /^[0-9a-f]{64}$/);
  const shown = JSON.stringify(summary);
  for (const secret of [KEY, 'dsk-', 'spindle', 'svc-1', dir]) assert.ok(!shown.includes(secret), `the summary leaves out ${secret}`);

  // A second run keeps the first file.
  const again = await takeInventory({ env: { ARCHIL_API_KEY: KEY }, dir, upstream, now: () => new Date('2026-12-17T11:00:00Z') });
  assert.equal((await readdir(dir)).length, 2);
  assert.notEqual(again.file, file);
});

test('without the key it reads nothing and makes no folder', async (t) => {
  const { upstream, seen } = await fakeArchil(t);
  const dir = await folder(t);
  for (const env of [{}, { ARCHIL_API_KEY: '' }]) {
    await assert.rejects(takeInventory({ env, dir, upstream }), /ARCHIL_API_KEY is not set/);
  }
  await assert.rejects(takeInventory({ env: { ARCHIL_API_KEY: KEY, ARCHIL_REGION: 'elsewhere' }, dir, upstream }), /Only aws-us-west-2/);
  assert.equal(seen.length, 0);
  await assert.rejects(stat(dir), { code: 'ENOENT' });
});

test('the gate refuses anything but the listings, and nothing refused reaches Archil', async (t) => {
  const { upstream, seen } = await fakeArchil(t);
  const gate = await startGate({ upstream, apiKey: KEY });
  t.after(() => gate.close());
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) {
    for (const p of ['/api/disks', '/api/sandboxes', '/api/disks/dsk-1/services', '/api/apps/postgres/instances']) {
      const res = await fetch(gate.base + p, { method, ...(['POST', 'PUT', 'PATCH'].includes(method) ? { body: '{}' } : {}) });
      assert.equal(res.status, 403, `${method} ${p}`);
    }
  }
  for (const p of ['/api/disks/dsk-1', '/api/sandboxes/sbx-1', '/api/images/x', '/api/disks/dsk-1/services/svc-1/tokens', '/api/apps/postgres/instances/pg-1', '/api/disks?name=x', '/api/disks/../sandboxes/sbx-1/fork']) {
    assert.equal((await fetch(gate.base + p)).status, 403, `GET ${p}`);
  }

  // The SDK pointed at the gate cannot change anything either.
  const archil = new Archil({ region: 'aws-us-west-2', apiKey: 'held-by-the-gate', baseUrl: gate.base, s3BaseUrl: gate.base, timeout: 5 });
  await assert.rejects(archil.disks.create({ name: 'x' }));
  const [disk] = await archil.disks.list({ limit: 1 });
  await assert.rejects(disk.delete());
  await assert.rejects(disk.services.delete('svc-1'));

  assert.deepEqual([...new Set(seen.map((r) => r.method))], ['GET']);
  assert.ok(seen.every((r) => allowed(r.method, r.url)));
  assert.ok(gate.refused.includes('DELETE /api/disks/<id>'), 'refusals name no disk');
  assert.ok(gate.refused.every((r) => !r.includes('dsk-')));
});

test('the gate only answers its own random address, and only ever forwards to Archil itself', async (t) => {
  const { upstream, seen } = await fakeArchil(t);
  const gate = await startGate({ upstream, apiKey: KEY });
  t.after(() => gate.close());
  const { origin, pathname: prefix } = new URL(gate.base);
  assert.match(prefix, /^\/[0-9a-f]{32}$/);
  assert.equal((await fetch(`${origin}/api/disks`)).status, 403, 'without the prefix');
  assert.equal((await fetch(`${origin}/${'0'.repeat(32)}/api/disks`)).status, 403, 'with a wrong prefix');
  const raw = (target) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: new URL(origin).port, method: 'GET', path: target }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject); req.end();
  });
  for (const target of [`${prefix}//evil.example/api/disks`, `//evil.example${prefix}/api/disks`, `http://evil.example${prefix}/api/disks`, `${prefix}/api/disks/..%2F..%2Fapi/sandboxes`, `${prefix}\\evil.example/api/disks`]) {
    assert.equal(await raw(target), 403, target);
  }
  assert.equal(await raw(`${prefix}/api/disks?limit=1`), 200);
  assert.deepEqual(seen.map((r) => r.url), ['/api/disks?limit=1'], 'only the one good request reached Archil');
  assert.equal(allowed('GET', '//evil.example/api/disks'), null);
});

test('a services or Postgres listing with a further page saves nothing, so a short list never looks whole', async (t) => {
  for (const more of ['/api/disks/dsk-0000000000000002/services', '/api/apps/postgres/instances']) {
    const { upstream } = await fakeArchil(t, { more });
    const dir = await folder(t);
    const err = await takeInventory({ env: { ARCHIL_API_KEY: KEY }, dir, upstream }).catch((e) => e);
    assert.match(err.message, /more than one page.*no file was saved/);
    assert.ok(!err.message.includes('dsk-'), err.message);
    assert.deepEqual(await readdir(dir), []);
  }
});

test('errors name no disk', async (t) => {
  const { upstream } = await fakeArchil(t, { fail: '/api/disks/dsk-0000000000000002/services' });
  const dir = await folder(t);
  const err = await takeInventory({ env: { ARCHIL_API_KEY: KEY }, dir, upstream }).catch((e) => e);
  assert.match(err.message, /no file was saved/);
  assert.ok(!err.message.includes('dsk-') && !err.message.includes('boom') && !err.message.includes(KEY), err.message);
  assert.equal(err.message, 'The listing failed, so no file was saved: /api/disks/<id>/services answered HTTP 500');
  assert.equal(err.cause, undefined, 'the SDK error is not passed along');
  assert.equal(shown('/api/disks/dsk-1/services'), '/api/disks/<id>/services');
});

test('a failed or refused listing saves no file', async (t) => {
  for (const fail of ['/api/sandboxes', '/api/apps/postgres/instances']) {
    const { upstream } = await fakeArchil(t, { fail });
    const dir = await folder(t);
    await assert.rejects(takeInventory({ env: { ARCHIL_API_KEY: KEY }, dir, upstream }), /no file was saved/);
    assert.deepEqual(await readdir(dir), []);
  }
});

test('a folder others can open is refused before anything is read', async (t) => {
  const { upstream, seen } = await fakeArchil(t);
  const dir = await folder(t);
  await takeInventory({ env: { ARCHIL_API_KEY: KEY }, dir, upstream });
  const before = seen.length;
  await chmod(dir, 0o755);
  await assert.rejects(takeInventory({ env: { ARCHIL_API_KEY: KEY }, dir, upstream }), /can be opened by others/);
  assert.equal(seen.length, before);
});

test('the command prints only its own fixed messages', async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'archie-inventory-cli-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = path.join(base, 'not-a-folder');
  await writeFile(home, 'x'); // mkdir under it fails with an error that isn't ours
  const cli = fileURLToPath(new URL('../archil-inventory.js', import.meta.url));
  const run = (env, args = []) => new Promise((resolve) => execFile(process.execPath, [cli, ...args], { env: { PATH: process.env.PATH, HOME: home, ...env } }, (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stdout, stderr })));
  const odd = await run({ ARCHIL_API_KEY: KEY });
  assert.equal(odd.code, 1);
  assert.equal(odd.stderr, 'The inventory stopped on an unexpected error. Nothing was saved.\n');
  assert.equal(odd.stdout, '');
  const none = await run({});
  assert.equal(none.stderr, 'ARCHIL_API_KEY is not set: set it in this terminal first. Nothing was read.\n');
  assert.equal((await run({ ARCHIL_API_KEY: KEY }, ['--x'])).stderr, 'This command takes no arguments.\n');
});

test('only a plain 200 counts: a 206 or another success saves nothing', async (t) => {
  for (const [p, status] of [['/api/apps/postgres/instances', 206], ['/api/apps/postgres/instances', 203], ['/api/sandboxes', 206], ['/api/disks', 206], ['/api/disks/dsk-0000000000000002/services', 206], ['/api/disks', 304]]) {
    const { upstream } = await fakeArchil(t, { odd: { path: p, status } });
    const dir = await folder(t);
    const err = await takeInventory({ env: { ARCHIL_API_KEY: KEY }, dir, upstream }).catch((e) => e);
    assert.ok(err instanceof Error, `${p} ${status} must fail`);
    assert.match(err.message, new RegExp(`answered HTTP ${status}.*no file was saved|no file was saved.*answered HTTP ${status}`), err.message);
    assert.ok(!err.message.includes('dsk-'), err.message);
    assert.deepEqual(await readdir(dir), []);
  }
});

test('requests the gate cannot read are refused, not thrown', async (t) => {
  const { upstream, seen } = await fakeArchil(t);
  const gate = await startGate({ upstream, apiKey: KEY });
  t.after(() => gate.close());
  const { origin, pathname: prefix } = new URL(gate.base);
  const raw = (target) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: new URL(origin).port, method: 'GET', path: target }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject); req.end();
  });
  for (const target of [`${prefix}/api/disks?%E0%A4%A=1`, `${prefix}/%`, `${prefix}/api/disks/%ZZ/services`]) {
    assert.ok([403].includes(await raw(target)), target);
  }
  assert.equal(await raw(`${prefix}/api/disks?limit=1`), 200, 'the gate is still up');
  assert.equal(allowed('GET', undefined), null);
  assert.ok(seen.every((r) => r.url === '/api/disks?limit=1'));
});
