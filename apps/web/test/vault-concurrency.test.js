import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openVault } from '../src/vault.js';

const vaultModule = new URL('../src/vault.js', import.meta.url).href;
const fixtureKey = Buffer.alloc(32, 42).toString('base64');
const ENTRIES = 16;
const program = `
  import { once } from 'node:events';
  import { openVault } from ${JSON.stringify(vaultModule)};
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
