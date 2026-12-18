import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { createMaintenance, openDump, sealDump } from '../archil-maintenance.js';

const key = randomBytes(32).toString('base64');
const NAME = '2026-12-18T05-00-00-000Z';

test('the dump leaves sealed, and opens only with the same key and backup name', () => {
  const dump = Buffer.from('PGDMP the whole database');
  const sealed = sealDump(key, NAME, dump);
  assert.equal(sealed.includes(Buffer.from('whole database')), false);
  assert.deepEqual(openDump(key, NAME, sealed), dump);
  assert.throws(() => openDump(key, '2026-12-17T05-00-00-000Z', sealed));
  assert.throws(() => openDump(randomBytes(32).toString('base64'), NAME, sealed));
  const flipped = Buffer.from(sealed); flipped[flipped.length - 20] ^= 1;
  assert.throws(() => openDump(key, NAME, flipped));
  assert.throws(() => openDump(key, NAME, dump), /Invalid sealed dump/);
});

test('no backup without a vault key to seal it, and no restore of an unsealed one', async () => {
  for (const vaultKey of [undefined, '', 'fake-vault', randomBytes(16).toString('base64')]) {
    await assert.rejects(createMaintenance({ vaultKey }).backup({ data: null, backups: null, databaseUrl: 'postgres://x' }), /ARCHIE_VAULT_KEY/);
  }
  const backups = { async getObject(k) { return Buffer.from(k.endsWith('complete.json') ? JSON.stringify({ vault: false }) : 'PGDMP'); } };
  await assert.rejects(createMaintenance({ vaultKey: key }).restore({ data: null, backups, databaseUrl: 'postgres://x', backup: NAME }), /Invalid backup manifest/);
});
