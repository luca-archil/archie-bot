import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { migrateUp, appliedVersions, migrateDown } from '@archie/db';
import { openTestDb } from '../../db/test/helpers.js';
import { createPgStore, createArchilApi, writeBuildContext, RUNNER_WORKSPACES } from '../src/index.js';
import { buildSandboxImage, SANDBOX_DIR } from '../src/image.js';
import { createFakeArchil } from '../src/fake-archil.js';

test('pg store: records disk and sandbox ids on users and bots, lists bot disks oldest first', async () => {
  const db = await openTestDb();
  try {
    await migrateUp(db);
    const u = randomUUID();
    await db.query('INSERT INTO users (id) VALUES ($1)', [u]);
    const b1 = randomUUID();
    const b2 = randomUUID();
    await db.query("INSERT INTO bots (id, user_id, name, created_at) VALUES ($1, $2, 'one', now() - interval '1 minute'), ($3, $2, 'two', now())", [b1, u, b2]);
    const store = createPgStore(db);

    assert.deepEqual(await store.getUser(u), { id: u, homeDiskId: null, profileDiskId: null, sharedDiskId: null, sandboxId: null, sandboxImageId: null });
    await store.updateUser(u, { homeDiskId: 'dsk-h', profileDiskId: 'dsk-u' });
    await store.updateUser(u, { sandboxId: 'sbx-1', sandboxImageId: 'img-1', sharedDiskId: 'dsk-f' });
    assert.deepEqual(await store.getUser(u), { id: u, homeDiskId: 'dsk-h', profileDiskId: 'dsk-u', sharedDiskId: 'dsk-f', sandboxId: 'sbx-1', sandboxImageId: 'img-1' });
    await store.updateUser(u, { sharedDiskId: null }); // migration 0065 isn't undone while there is one
    await store.updateBot(b2, { diskId: 'dsk-b2' });
    await store.updateBot(b1, { diskId: 'dsk-b1' });
    assert.deepEqual(await store.listBotDisks(u), [{ id: b1, diskId: 'dsk-b1' }, { id: b2, diskId: 'dsk-b2' }]);
    assert.deepEqual(await store.getBot(b1), { id: b1, userId: u, diskId: 'dsk-b1', deleted: false });
    await db.query('UPDATE bots SET no_web = true WHERE id = $1', [b1]);
    assert.deepEqual([(await store.getBot(b1)).noWeb, (await store.getBot(b2)).noWeb], [true, undefined]);
    // A release from before that choice (0078) doesn't know it: its start is refused for that bot, and for no other. Nor can the choice be lost by undoing 0078.
    const olderStart = (bot) => db.query("INSERT INTO run_launches (handle, user_id, bot_id, sandbox_id, run_id, lease_id) VALUES ($1, $2, $3, 'sbx-1', 'old', NULL)", [randomUUID(), u, bot]);
    await assert.rejects(olderStart(b1), /can't keep a bot from the web/);
    await olderStart(b2);
    await olderStart(null);
    assert.equal((await store.listLaunches(u)).length, 2, 'only the one was refused');
    await db.query('DELETE FROM run_launches');
    const since78 = (await appliedVersions(db)).filter((v) => Number(v) >= 78).length;
    await assert.rejects(migrateDown(db, { steps: since78 }), /some bots are kept from the web/);
    assert.equal((await store.getBot(b1)).noWeb, true);
    await migrateUp(db);
    const launch = { handle: randomUUID(), userId: u, botId: b1, sandboxId: 'sbx-1', runId: 'r1', leaseId: randomUUID() };
    await store.addLaunch(launch);
    assert.deepEqual(await store.listLaunches(u), [launch]);
    await assert.rejects(store.addLaunch(launch), /unique|duplicate/i);
    await assert.rejects(db.query('DELETE FROM users WHERE id = $1', [u]), /foreign key/i, 'an open launch blocks deleting the user');
    await assert.rejects(store.addLaunch({ ...launch, handle: randomUUID(), botId: randomUUID() }), /foreign key/i);
    await store.removeLaunch(launch.handle);
    await store.removeLaunch(launch.handle);
    await db.query('UPDATE bots SET no_web = false'); // migration 0078 isn't undone while there is one
    const signIn = { handle: randomUUID(), userId: u, botId: null, sandboxId: 'sbx-1', runId: 'sign-in', leaseId: null };
    await store.addLaunch(signIn);
    assert.deepEqual(await store.listLaunches(u), [signIn]);
    await migrateDown(db, { steps: (await appliedVersions(db)).filter((v) => Number(v) > 3).length });
    await assert.rejects(migrateDown(db), /null/, 'it must be settled before this migration is undone');
    await migrateUp(db);
    await store.removeLaunch(signIn.handle);
    assert.deepEqual(await store.listLaunches(u), []);
    await store.updateUser(u, { sandboxId: null, sandboxImageId: null });
    assert.equal((await store.getUser(u)).sandboxId, null);

    assert.equal(await store.getUser(randomUUID()), null);
    await assert.rejects(store.updateUser(randomUUID(), { sandboxId: 'x' }), /not found/);
    await assert.rejects(store.updateUser(u, { plan: 'paid' }), /unknown field/);
    // A disk or sandbox id is recorded for at most one user.
    const u2 = randomUUID();
    await db.query('INSERT INTO users (id) VALUES ($1)', [u2]);
    await assert.rejects(store.updateUser(u2, { homeDiskId: 'dsk-h' }), /unique|duplicate/i);
  } finally {
    await db.close();
  }
});

test('sandbox image: the build context has the runner workspaces and fake claude, no node_modules; the Dockerfile pins claude', async () => {
  const dir = await writeBuildContext();
  try {
    const pkg = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));
    assert.deepEqual(pkg.workspaces, [...RUNNER_WORKSPACES]);
    for (const p of ['runtime-cc/bin/archie-cc-run.js', 'runtime-cc/test/fake-claude.mjs', 'runtime-cc/test/binary.test.js',
      'runtime/src', 'packages/core/src/index.js', 'bin/fake-claude', 'bin/run-group']) {
      await stat(path.join(dir, p));
    }
    const walk = async (d) => (await readdir(d, { withFileTypes: true, recursive: true })).map((e) => path.join(e.parentPath, e.name));
    assert.ok(!(await walk(dir)).some((p) => p.includes('node_modules')));
    assert.ok(!(await walk(dir)).some((p) => p.includes('.credentials')), 'no login file in the image');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const dockerfile = await readFile(path.join(SANDBOX_DIR, 'Dockerfile'), 'utf8');
  const ci = await readFile(path.resolve(SANDBOX_DIR, '../../../.github/workflows/ci.yml'), 'utf8');
  const pin = dockerfile.match(/@anthropic-ai\/claude-code@(\S+)/)[1];
  assert.equal(ci.match(/@anthropic-ai\/claude-code@(\S+)/)[1], pin, 'image and CI test the same Claude Code');
  assert.match(dockerfile, /bubblewrap socat/);
  assert.match(dockerfile, /useradd --uid 1001 --gid 1001/);

  const api = createFakeArchil();
  assert.match(await buildSandboxImage(api), /^[0-9a-f]{64}$/);
  const failing = { ...api, buildImage: async () => ({ imageId: 'img-x', status: 'failed', failureReason: 'apt failed' }) };
  await assert.rejects(buildSandboxImage(failing), /failed: apt failed/);
});

test('Archil adapter with the real SDK: create and start send mounts in the shape Archil takes', async () => {
  const { Archil } = await import('disk');
  const sent = [];
  const wire = {
    sandbox_id: '11111111-1111-4111-8111-111111111111', name: 's', status: 'running', vcpu_count: 1, mem_size_mib: 1024,
    max_ttl_seconds: 60, idle_ttl_seconds: 0, max_concurrent_execs: 1, base_image: '', enable_service_ingress: false,
    mounts: [{ disk_id: 'dsk-0000000000000001', path: '/a', read_only: true }], created_at: new Date().toISOString(), last_active_at: new Date().toISOString(),
  };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      sent.push({ method: req.method, path: req.url.split('?')[0], body: body && JSON.parse(body) });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ success: true, data: wire }));
    });
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  try {
    const client = new Archil({ apiKey: 'dummy-not-real', region: 'aws-us-east-1', baseUrl: `http://127.0.0.1:${server.address().port}` });
    const api = await createArchilApi({ client });
    const mounts = [{ diskId: 'dsk-0000000000000001', path: '/a', readOnly: true }, { diskId: 'dsk-0000000000000002', path: '/b' }];
    const info = await api.createSandbox({ name: 's', mounts });
    assert.deepEqual(info.mounts, [{ diskId: 'dsk-0000000000000001', path: '/a', readOnly: true }]);
    await api.startSandbox(wire.sandbox_id, { mounts });
    await api.startSandbox(wire.sandbox_id);
    const posts = sent.filter((s) => s.method === 'POST');
    for (const p of posts.slice(0, 2)) {
      assert.deepEqual(p.body.mounts.map((m) => [m.disk_id, m.path, !!m.read_only]),
        [['dsk-0000000000000001', '/a', true], ['dsk-0000000000000002', '/b', false]], p.path);
    }
    assert.ok(posts[2].path.endsWith('/start'));
    assert.equal(posts[2].body?.mounts, undefined, 'a plain start keeps the saved mounts');
  } finally {
    await new Promise((r) => { server.close(r); server.closeAllConnections(); });
  }
});

test('migration 0002 down refuses while users have recorded Archil resources', async () => {
  const db = await openTestDb();
  try {
    await migrateUp(db);
    await migrateDown(db, { steps: (await appliedVersions(db)).filter((v) => Number(v) > 2).length }); // later ones first
    const u = randomUUID();
    await db.query("INSERT INTO users (id, home_disk_id) VALUES ($1, 'dsk-h')", [u]);
    await assert.rejects(migrateDown(db), /recorded Archil resources/);
    const { rows } = await db.query('SELECT home_disk_id FROM users WHERE id = $1', [u]);
    assert.equal(rows[0].home_disk_id, 'dsk-h');
    await db.query('UPDATE users SET home_disk_id = NULL');
    // An open launch alone also blocks it, and nothing is lost.
    const b = randomUUID();
    await db.query("INSERT INTO bots (id, user_id, name) VALUES ($1, $2, 'b')", [b, u]);
    await db.query("INSERT INTO run_launches (handle, user_id, bot_id, sandbox_id, run_id) VALUES ($1, $2, $3, 'sbx-1', 'r1')", [randomUUID(), u, b]);
    await assert.rejects(migrateDown(db), /recorded Archil resources/);
    assert.equal((await db.query('SELECT run_id FROM run_launches')).rows[0].run_id, 'r1');
    await db.query('DELETE FROM run_launches');
    await migrateDown(db);
  } finally {
    await db.close();
  }
});

test('Archil adapter: maps the SDK objects to plain info, treats 404 as missing, quotes argv for exec', async () => {
  const notFound = Object.assign(new Error('nope'), { status: 404 });
  const ran = [];
  const sbx = {
    id: 'sbx-1', name: 'archie-s-x', status: 'running', labels: { app: 'archie-bot' },
    mounts: [{ diskId: 'dsk-1', path: '/mnt/archil/home', readOnly: false, conditional: false }],
    stop: async () => ({ ...sbx, status: 'stopped' }),
    run: async (cmd, opts) => {
      ran.push({ cmd, opts });
      return { output: (async function* () {})(), wait: async () => ({ status: 'completed', exitCode: 0 }), kill: async () => { sent.push('kill'); },
        sendInput: async (x) => { if (x === 'broken') throw new Error('gone'); sent.push(x); }, closeStdin: async () => { sent.push('end'); } };
    },
  };
  const sent = [];
  const client = {
    disks: {
      create: async (req) => ({ disk: { id: 'dsk-9', name: req.name } }),
      get: async (id) => { if (id !== 'dsk-9') throw notFound; return { id, name: 'n', delete: async () => {} }; },
    },
    sandboxes: { get: async (id) => { if (id !== 'sbx-1') throw notFound; return sbx; } },
  };
  const api = await createArchilApi({ client });
  assert.deepEqual(await api.createDisk({ name: 'archie-h-1' }), { id: 'dsk-9', name: 'archie-h-1' });
  assert.equal(await api.getDisk('dsk-0'), null);
  assert.equal(await api.deleteDisk('dsk-0'), false);
  assert.equal(await api.deleteDisk('dsk-9'), true);
  assert.equal(await api.getSandbox('sbx-0'), null);
  assert.deepEqual(await api.getSandbox('sbx-1'), {
    id: 'sbx-1', name: 'archie-s-x', status: 'running', labels: { app: 'archie-bot' },
    mounts: [{ diskId: 'dsk-1', path: '/mnt/archil/home', readOnly: false }],
  });
  assert.equal((await api.stopSandbox('sbx-1')).status, 'stopped');
  const proc = await api.run('sbx-1', ['archie-cc-run', '--event', `{"text":"it's"}`], { user: 'archie', cwd: '/mnt/archil/bots/b' });
  assert.deepEqual(await proc.wait(), { status: 'completed', exitCode: 0 });
  assert.equal(ran[0].cmd, `'archie-cc-run' '--event' '{"text":"it'\\''s"}'`);
  assert.equal(ran[0].opts.user, 'archie');
  assert.equal(ran[0].opts.collectOutput, false);
  assert.deepEqual(sent, [], 'no input unless there is some');
  await api.run('sbx-1', ['cat'], { input: 'private' });
  await new Promise(setImmediate);
  assert.deepEqual([sent, ran[1].cmd, 'input' in ran[1].opts], [['private', 'end'], "'cat'", false], 'never in the command');
  await api.run('sbx-1', ['cat'], { input: 'broken' });
  await new Promise(setImmediate);
  assert.deepEqual(sent.slice(2), ['kill']);
  await assert.rejects(createArchilApi({ apiKey: '', region: 'aws-us-east-1' }), /ARCHIL_API_KEY is not set/);
  assert.equal('exec' in api, false, 'no serverless exec on a disk');
  assert.equal('listDisks' in api, false, 'no disk listing');
});

test('listAllSandboxIds: every page, and no answer that could be missing some', async () => {
  const list = async (...answers) => {
    const asked = [];
    const api = await createArchilApi({ client: { sandboxes: { _client: { GET: async (path, { params }) => { asked.push([path, params.query]); return answers[asked.length - 1]; } } } } });
    return { ids: await api.listAllSandboxIds({ app: 'x', env: 'y' }), asked };
  };
  const page = (ids, nextCursor) => ({ data: { success: true, data: { sandboxes: ids.map((sandbox_id) => ({ sandbox_id })) }, nextCursor } });
  const { ids, asked } = await list(page(['a', 'b'], 'p2'), page([], 'p3'), page(['c']));
  assert.deepEqual(ids, ['a', 'b', 'c']);
  assert.deepEqual(asked, [undefined, 'p2', 'p3'].map((cursor) => ['/api/sandboxes', { label: ['app=x', 'env=y'], limit: 100, cursor }]));
  for (const bad of [[page(['a'], 'p2'), page(['b'], 'p2')], [page(['a'], 'p2'), page(['b'], 'p3'), page(['c'], 'p2')], [page(['a'], '')], [page(['a'], null)], [page([], null)], [page(['a'], 7)], [page([1])], [{ data: { success: true, data: {} } }],
    [{ data: { success: false, data: { sandboxes: [] } } }], [{ error: { error: 'busy' } }], [page(['a'], 'p2'), { error: {} }]]) await assert.rejects(list(...bad), /incomplete|no clear end/);
});

test('undoing 0078 waits for a choice being saved at that moment, and then leaves it and the guard alone', { skip: !process.env.TEST_DATABASE_URL && 'needs two connections' }, async () => {
  const db = await openTestDb();
  try {
    await migrateUp(db);
    const u = randomUUID();
    const b = randomUUID();
    await db.query('INSERT INTO users (id) VALUES ($1)', [u]);
    await db.query("INSERT INTO bots (id, user_id, name) VALUES ($1, $2, 'b')", [b, u]);
    const steps = (await appliedVersions(db)).filter((v) => Number(v) >= 78).length;
    let undone;
    await db.transaction(async (tx) => {
      await tx.query('UPDATE bots SET no_web = true WHERE id = $1', [b]);
      undone = migrateDown(db, { steps }).then(() => 'undone', (err) => err.message);
      const waits = async () => (await tx.query("SELECT 1 FROM pg_locks WHERE NOT granted AND relation = 'bots'::regclass")).rows.length > 0;
      for (const until = Date.now() + 10_000; !await waits();) {
        assert.ok(Date.now() < until, 'it never waited for the save');
        await new Promise((r) => { setTimeout(r, 20); });
      }
    });
    assert.match(await undone, /some bots are kept from the web/);
    assert.equal((await createPgStore(db).getBot(b)).noWeb, true);
    await assert.rejects(db.query("INSERT INTO run_launches (handle, user_id, bot_id, sandbox_id, run_id) VALUES ($1, $2, $3, 'sbx-1', 'old')", [randomUUID(), u, b]), /can't keep a bot from the web/);
  } finally { await db.close(); }
});
