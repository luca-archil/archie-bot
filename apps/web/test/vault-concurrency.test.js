import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs, { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openVault, VaultWriteUncertain } from '../src/vault.js';

const vaultModule = new URL('../src/vault.js', import.meta.url).href;
const fixtureKey = Buffer.alloc(32, 42).toString('base64');
const ENTRIES = 16;
const program = `
  import { once } from 'node:events';
  import { openVault, VaultWriteUncertain } from ${JSON.stringify(vaultModule)};
  const [file, actor] = process.argv.slice(1);
  const vault = openVault({ file, key: ${JSON.stringify(fixtureKey)} });
  const start = once(process, 'message');
  process.send('ready');
  await start;
  for (let i = 0; i < ${ENTRIES}; i++) {
    if (actor === 'worker') await vault.delete('removed/' + i);
    await vault.set(actor + '/' + i, 'fixture-' + i);
  }
  process.disconnect();
`;

function writer(t, file, actor) {
  const child = spawn(process.execPath, ['--input-type=module', '--eval', program, file, actor], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  t.after(() => child.kill());
  const done = once(child, 'exit').then(([code, signal]) => ({ code, signal }));
  const ready = Promise.race([
    once(child, 'message').then(([message]) => assert.equal(message, 'ready')),
    done.then(({ code }) => assert.fail(`Writer exited before it was ready (${code})`)),
  ]);
  return { ready, done, start: () => child.send('start') };
}

test('web saves and worker deletions survive two processes rewriting the vault', { timeout: 30_000 }, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'archie-vault-race-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const file = join(folder, 'keys.json');
  const vault = openVault({ file, key: fixtureKey });
  await vault.set('untouched', 'fixture-existing');
  for (let i = 0; i < ENTRIES; i++) await vault.set(`removed/${i}`, 'fixture-old');

  await writeFile(`${file}.pending-write`, 'abandoned fixture', { mode: 0o600 });
  const writers = [writer(t, file, 'web'), writer(t, file, 'worker')];
  await Promise.all(writers.map(({ ready }) => ready));
  for (const child of writers) child.start();
  for (const { done } of writers) assert.deepEqual(await done, { code: 0, signal: null });

  assert.equal(await vault.get('untouched'), 'fixture-existing');
  for (let i = 0; i < ENTRIES; i++) {
    assert.equal(await vault.get(`web/${i}`), `fixture-${i}`);
    assert.equal(await vault.get(`worker/${i}`), `fixture-${i}`);
    assert.equal(await vault.get(`removed/${i}`), null);
  }
});

test('a write that is no longer allowed by its turn does not happen, and one that is ends before a delete', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'archie-vault-turn-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const open = () => openVault({ file: join(folder, 'keys.json'), key: fixtureKey });
  const [web, worker] = [open(), open()];
  let closed = false;
  let deleting;
  const order = [];
  const written = await web.set('tool', 'fixture', { allowed: async () => {
    closed = true; // right after it was looked at
    deleting = worker.delete('tool').then(() => order.push('deleted'));
    await new Promise((r) => { setTimeout(r, 200); });
    assert.deepEqual(order, [], 'the delete waits');
    return true;
  } });
  await deleting;
  assert.deepEqual([written, await web.get('tool')], [true, null]);
  assert.equal(await web.set('tool', 'fixture', { allowed: async () => !closed }), false);
  assert.equal(await web.get('tool'), null);
});

test('the vault syncs ciphertext before replacing the file and syncs its directory after', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'archie-vault-sync-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const file = join(folder, 'keys.json');
  const vault = openVault({ file, key: fixtureKey });
  await vault.set('owner', 'previous-fixture');
  const syncs = [];
  let failWrite = true;
  const realOpen = fs.open;
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await realOpen(...args);
    const path = args[0];
    if (path === `${file}.pending-write` || path === folder) {
      const realSync = handle.sync.bind(handle);
      t.mock.method(handle, 'sync', async () => {
        syncs.push([path, await vault.get('owner')]);
        if (failWrite) throw new Error('stand-in sync failure');
        await realSync();
      });
    }
    return handle;
  });

  await assert.rejects(vault.set('owner', 'next-fixture'), /stand-in sync failure/);
  assert.equal(await vault.get('owner'), 'previous-fixture');
  failWrite = false;
  await vault.set('owner', 'next-fixture');
  assert.deepEqual(syncs, [
    [`${file}.pending-write`, 'previous-fixture'],
    [`${file}.pending-write`, 'previous-fixture'],
    [folder, 'next-fixture'],
  ]);
});

test('a failed post-rename sync restores the previous ciphertext before reporting the error', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'archie-vault-rollback-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const file = join(folder, 'keys.json');
  const vault = openVault({ file, key: fixtureKey });
  await vault.set('owner', 'previous-fixture');
  const realOpen = fs.open;
  let attempts = 0;
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await realOpen(...args);
    if (args[0] === folder) {
      const realSync = handle.sync.bind(handle);
      t.mock.method(handle, 'sync', async () => {
        if (++attempts === 1) {
          assert.equal(await vault.get('owner'), 'next-fixture');
          throw new Error('stand-in directory sync failure');
        }
        assert.equal(await vault.get('owner'), 'previous-fixture');
        await realSync();
      });
    }
    return handle;
  });
  await assert.rejects(vault.set('owner', 'next-fixture'), /directory sync failure/);
  assert.equal(attempts, 2);
  assert.equal(await vault.get('owner'), 'previous-fixture');
});


test('a deletion stays unconfirmed when both directory sync and rollback fail', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'archie-vault-uncertain-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const file = join(folder, 'keys.json');
  const vault = openVault({ file, key: fixtureKey });
  await vault.set('owner', 'previous-fixture');
  const realOpen = fs.open;
  let failure = 0;
  const mock = t.mock.method(fs, 'open', async (...args) => {
    const handle = await realOpen(...args);
    if (args[0] === folder || args[0] === `${file}.pending-write`) {
      const sync = handle.sync.bind(handle);
      t.mock.method(handle, 'sync', async () => {
        if (++failure === 1) await sync();
        else throw new Error('test disk sync failure');
      });
    }
    return handle;
  });
  await assert.rejects(vault.delete('owner'), VaultWriteUncertain);
  mock.mock.restore();
  await vault.delete('owner');
  assert.equal(await vault.get('owner'), null);
});

test('with a group, a fresh lock and vault get their modes whatever the umask says', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vault-modes-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const before = process.umask(0o022);
  try {
    const vault = openVault({ file: join(dir, 'v.json'), key: fixtureKey, group: process.getgid() });
    await vault.set('a/b', 'fixture');
  } finally { process.umask(before); }
  assert.equal((await fs.stat(join(dir, 'v.json.lock'))).mode & 0o777, 0o660);
  assert.equal((await fs.stat(join(dir, 'v.json'))).mode & 0o777, 0o640);
});
