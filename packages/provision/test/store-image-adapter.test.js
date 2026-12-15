import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { migrateUp } from '@archie/db';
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

    assert.deepEqual(await store.getUser(u), { id: u, homeDiskId: null, profileDiskId: null, sandboxId: null });
    await store.updateUser(u, { homeDiskId: 'dsk-h', profileDiskId: 'dsk-u' });
    await store.updateUser(u, { sandboxId: 'sbx-1' });
    assert.deepEqual(await store.getUser(u), { id: u, homeDiskId: 'dsk-h', profileDiskId: 'dsk-u', sandboxId: 'sbx-1' });
    await store.updateBot(b2, { diskId: 'dsk-b2' });
    await store.updateBot(b1, { diskId: 'dsk-b1' });
    assert.deepEqual(await store.listBotDisks(u), [{ id: b1, diskId: 'dsk-b1' }, { id: b2, diskId: 'dsk-b2' }]);
    assert.deepEqual(await store.getBot(b1), { id: b1, userId: u, diskId: 'dsk-b1', deleted: false });
    await store.updateUser(u, { sandboxId: null });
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
      'runtime/src', 'packages/core/src/index.js', 'bin/fake-claude']) {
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
  assert.match(await buildSandboxImage(api), /^img-/);
  const failing = { ...api, buildImage: async () => ({ imageId: 'img-x', status: 'failed', failureReason: 'apt failed' }) };
  await assert.rejects(buildSandboxImage(failing), /failed: apt failed/);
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
      return { output: (async function* () {})(), wait: async () => ({ status: 'completed', exitCode: 0 }), kill: async () => {} };
    },
  };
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
  await assert.rejects(createArchilApi({ apiKey: '', region: 'aws-us-east-1' }), /ARCHIL_API_KEY is not set/);
  assert.equal('exec' in api, false, 'no serverless exec on a disk');
  assert.equal('listDisks' in api, false, 'no disk listing');
});
