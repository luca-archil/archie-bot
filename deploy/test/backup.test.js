import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { finished } from 'node:stream/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { nightlyBackup } from '../backup.js';

async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), 'archie-backups-test-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const directory = join(parent, 'backups');
  const vaultPath = join(parent, 'keys.json');
  await mkdir(directory);
  await writeFile(vaultPath, 'sealed fixture bytes');
  let now = Date.parse('2026-12-16T04:00:00Z');
  let dumps = 0;
  return {
    directory,
    advance(hours) { now += hours * 60 * 60 * 1000; },
    dumps: () => dumps,
    backup: (options = {}) => nightlyBackup({
      directory, vaultPath, clock: () => now,
      async capture({ readVault, output }) {
        dumps++;
        const stream = output();
        stream.end('stand-in PostgreSQL archive');
        await finished(stream);
        return readVault();
      },
      ...options,
    }),
  };
}

test('nightly backups include only the dump and sealed vault and expire after seven days', async (t) => {
  const f = await fixture(t);
  const folder = '2026-12-16T03-00-00-000Z';
  await f.backup();
  await f.backup();
  assert.equal(f.dumps(), 1);
  assert.deepEqual((await readdir(join(f.directory, folder))).sort(), ['complete.json', 'database.dump', 'vault.json']);
  assert.equal(await readFile(join(f.directory, folder, 'vault.json'), 'utf8'), 'sealed fixture bytes');
  assert.deepEqual(JSON.parse(await readFile(join(f.directory, folder, 'complete.json'), 'utf8')), { vault: true });
  await mkdir(join(f.directory, 'unrelated-folder'));
  const interrupted = '2026-12-14T03-00-00-000Z';
  await mkdir(join(f.directory, interrupted));
  await writeFile(join(f.directory, interrupted, 'database.dump'), 'partial fixture');
  f.advance(167);
  await f.backup();
  assert.ok((await readdir(f.directory)).includes(folder));
  assert.ok(!(await readdir(f.directory)).includes(interrupted));
  f.advance(1);
  await f.backup();
  assert.ok(!(await readdir(f.directory)).includes(folder));
  assert.ok((await readdir(f.directory)).includes('unrelated-folder'));
});

test('a failed dump never looks complete and the nightly retry can succeed', async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.backup({
    async capture({ output }) {
      const stream = output();
      stream.end('partial');
      await finished(stream);
      throw new Error('stand-in failure');
    },
  }), /stand-in failure/);
  assert.deepEqual(await readdir(f.directory), []);
  await f.backup();
  assert.equal((await readdir(f.directory)).length, 1);
});
