import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { createCipheriv, createHmac, hkdfSync } from 'node:crypto';
import { checkVaultSealedWith, createMaintenance, openDump, sealDump } from '../archil-maintenance.js';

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

test('no backup without a backup key to seal it, and no restore of an unsealed one', async () => {
  for (const vaultKey of [undefined, '', 'fake-vault', randomBytes(16).toString('base64')]) {
    await assert.rejects(createMaintenance({ backupKey: vaultKey }).backup({ data: null, backups: null, databaseUrl: 'postgres://x' }), /backup key/);
  }
  const backups = { async getObject(k) { return Buffer.from(k.endsWith('complete.json') ? JSON.stringify({ vault: false, dump: 'aes-256-gcm-v1' }) : 'PGDMP'); } };
  await assert.rejects(createMaintenance({ backupKey: key, vaultKey: key }).restore({ data: null, backups, databaseUrl: 'postgres://x', backup: NAME }), /Invalid backup manifest/);
});

// Seals a vault entry as apps/web/src/vault.js does.
function vaultWith(vaultKey, entries) {
  const out = {};
  for (const [name, value] of Object.entries(entries)) {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', Buffer.from(vaultKey, 'base64'), iv).setAAD(Buffer.from(name));
    out[name] = Buffer.concat([iv, c.update(value, 'utf8'), c.final(), c.getAuthTag()]).toString('base64');
  }
  return Buffer.from(JSON.stringify(out));
}

test('a test rehearsal checks its vault with ARCHIE_VAULT_KEY, and restore tells a wrong key before it makes anything', async () => {
  const other = randomBytes(32).toString('base64');
  checkVaultSealedWith(key, null);
  checkVaultSealedWith(key, vaultWith(key, { 'u1/anthropic': 'sk-fake' }));
  assert.throws(() => checkVaultSealedWith(key, vaultWith(other, { 'u1/anthropic': 'sk-fake' })), /different ARCHIE_VAULT_KEY/);
  assert.throws(() => checkVaultSealedWith(key, Buffer.from('not json')), /not valid JSON/);
  // A backup refuses a vault sealed with another key, before it takes the dump.
  const data = { async getObject() { return vaultWith(other, { 'u1/anthropic': 'sk-fake' }); } };
  await assert.rejects(createMaintenance({ backupKey: key, vaultKey: key }).backup({ data, backups: null, databaseUrl: 'postgres://127.0.0.1:1/none' }), /different ARCHIE_VAULT_KEY/);
  // checkBackup: the manifest's key check, made as a backup makes it.
  const check = (vaultKey, name) => createHmac('sha256', Buffer.from(hkdfSync('sha256', Buffer.from(vaultKey, 'base64'), Buffer.alloc(0), 'archie backup dump v1', 32)))
    .update(`archie backup key check v1\n${name}`).digest('hex');
  let dump = sealDump(key, NAME, Buffer.from('PGDMP'));
  const files = (manifest, vault) => ({ async getObject(k) {
    if (k.endsWith('complete.json')) return Buffer.from(JSON.stringify(manifest));
    return k.endsWith('database.dump') ? dump : vault;
  } });
  const ok = { vault: true, dump: 'aes-256-gcm-v1', keyCheck: check(key, NAME) };
  const m = createMaintenance({ backupKey: key, vaultKey: key });
  assert.deepEqual((await m.checkBackup({ backups: files(ok, vaultWith(key, { a: 'b' })), backup: NAME })).dump, Buffer.from('PGDMP'));
  // An intact manifest over a dump sealed with another key, or one changed after sealing, is refused too.
  dump = sealDump(other, NAME, Buffer.from('PGDMP'));
  await assert.rejects(m.checkBackup({ backups: files(ok, null), backup: NAME }));
  dump = sealDump(key, NAME, Buffer.from('PGDMP')); dump[dump.length - 20] ^= 1;
  await assert.rejects(m.checkBackup({ backups: files(ok, null), backup: NAME }));
  dump = sealDump(key, NAME, Buffer.from('PGDMP'));
  await assert.rejects(createMaintenance({ backupKey: other, vaultKey: other }).checkBackup({ backups: files(ok, vaultWith(key, { a: 'b' })), backup: NAME }), /different backup key/);
  await assert.rejects(m.checkBackup({ backups: files({ ...ok, keyCheck: check(key, '2026-12-17T05-00-00-000Z') }, null), backup: NAME }), /different backup key/);
  await assert.rejects(m.checkBackup({ backups: files(ok, vaultWith(other, { a: 'b' })), backup: NAME }), /different ARCHIE_VAULT_KEY/);
  await assert.rejects(m.checkBackup({ backups: files({ vault: false, dump: 'aes-256-gcm-v1' }, null), backup: NAME }), /Invalid backup manifest/);
});

test('an archive of the older format opens with its own backup key, and restores only where the vault\'s entries can be checked', async () => {
  const backupKey = randomBytes(32).toString('base64');
  const consoleVaultKey = randomBytes(32).toString('base64'); // only the service knows it
  const check = (k, name) => createHmac('sha256', Buffer.from(hkdfSync('sha256', Buffer.from(k, 'base64'), Buffer.alloc(0), 'archie backup dump v1', 32)))
    .update(`archie backup key check v1\n${name}`).digest('hex');
  const vault = vaultWith(consoleVaultKey, { 'u1/anthropic': 'sk-fake' });
  const dump = sealDump(backupKey, NAME, Buffer.from('PGDMP'));
  const files = { async getObject(k) {
    if (k.endsWith('complete.json')) return Buffer.from(JSON.stringify({ vault: true, dump: 'aes-256-gcm-v1', keyCheck: check(backupKey, NAME) }));
    return k.endsWith('database.dump') ? dump : vault;
  } };
  // Live the operator can't look into the vault, and nobody who could vouched for this one: it would go to the disk through a command as it is.
  await assert.rejects(createMaintenance({ backupKey }).checkBackup({ backups: files, backup: NAME }), { reason: 'BACKUP_UNVERIFIED' });
  const opened = await createMaintenance({ backupKey, vaultKey: consoleVaultKey }).checkBackup({ backups: files, backup: NAME });
  assert.deepEqual(opened.dump, Buffer.from('PGDMP'));
  assert.deepEqual(opened.vault, vault, 'the vault comes back byte for byte');
  // The vault key opens neither the dump nor the key check: only the backup key does.
  assert.throws(() => openDump(consoleVaultKey, NAME, dump));
  await assert.rejects(createMaintenance({ backupKey: consoleVaultKey }).checkBackup({ backups: files, backup: NAME }), /different backup key/);
  // Without a backup key nothing is backed up, whatever vault key is known.
  await assert.rejects(createMaintenance({ vaultKey: consoleVaultKey }).backup({ data: null, backups: null, databaseUrl: 'postgres://x' }), /backup key/);
});
