import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { connect } from '@archie/db';
import { openVault } from '../../apps/web/src/vault.js';
import { capturePair } from '../backup-pair.js';
import { restorePair } from '../restore-pair.js';

const testUrl = process.env.TEST_DATABASE_URL;
test('matching vault and SQL capture restores atomically and rejects vault changes', { skip: !testUrl }, async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'archie-backup-pair-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const admin = await connect(testUrl);
  const names = [];
  t.after(async () => {
    try { for (const name of names) await admin.query(`DROP DATABASE ${name}`); }
    finally { await admin.close(); }
  });
  async function emptyDatabase() {
    const name = 'backup_test_' + randomBytes(8).toString('hex');
    await admin.query(`CREATE DATABASE ${name}`);
    names.push(name);
    const url = new URL(testUrl);
    url.pathname = '/' + name;
    return url.href;
  }

  const source = await emptyDatabase();
  const destination = await emptyDatabase();
  const db = await connect(source);
  try {
    await db.exec(`CREATE TABLE connections (provider text, status text, secret_ref text);
      INSERT INTO connections VALUES ('anthropic', 'active', 'anthropic/fixture');`);
  } finally { await db.close(); }

  const key = Buffer.alloc(32, 43).toString('base64');
  const sourceVault = join(workspace, 'source-vault.json');
  await openVault({ file: sourceVault, key }).set('anthropic/fixture', 'stand-in-value');
  const ciphertext = await readFile(sourceVault);
  const archivePath = join(workspace, 'database.dump');
  const capture = (readVault, path) => capturePair({
    databaseUrl: source, readVault, output: () => createWriteStream(path, { flags: 'wx', mode: 0o600 }),
  });
  const vault = await capture(async () => ciphertext, archivePath);
  assert.deepEqual(vault, ciphertext);
  let reads = 0;
  await assert.rejects(capture(async () => ++reads === 1 ? ciphertext : Buffer.from('{}'), join(workspace, 'discard.dump')),
    /vault changed during backup/);
  await assert.rejects(capture(async () => Buffer.from('{}'), join(workspace, 'invalid.dump')), /credential state changed/);

  const dump = await readFile(archivePath);
  const restoredVault = join(workspace, 'restored-vault.json');
  const readRestoredVault = () => readFile(restoredVault).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  const options = {
    databaseUrl: destination, backup: 'stand-in-archive', dump, vault,
    readVault: readRestoredVault,
    writeVault: (value) => writeFile(restoredVault, value, { mode: 0o600 }),
  };
  await restorePair(options);
  await restorePair(options); // Retries after a crash before the operator record is updated.
  assert.equal(await openVault({ file: restoredVault, key }).get('anthropic/fixture'), 'stand-in-value');
  const restored = await connect(destination);
  try {
    assert.deepEqual((await restored.query('SELECT secret_ref FROM connections')).rows, [{ secret_ref: 'anthropic/fixture' }]);
  } finally { await restored.close(); }
});
