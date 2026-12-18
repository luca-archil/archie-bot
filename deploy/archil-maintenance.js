// Backup and restore for the hosted service. Since files reach the disk inside exec commands (disk-files.js), whose
// text Archil may keep, the database dump is sealed before it leaves (AES-256-GCM, with a key derived from
// ARCHIE_VAULT_KEY and bound to the backup's name). vault.json is the vault file as it is, already sealed.
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, migrateUp } from '@archie/db';
import { capturePair } from './backup-pair.js';
import { restorePair } from './restore-pair.js';

const MAGIC = Buffer.from('archie-dump-v1\n');
const SEALED = 'aes-256-gcm-v1';

function dumpKey(vaultKey) {
  const raw = typeof vaultKey === 'string' ? Buffer.from(vaultKey, 'base64') : Buffer.alloc(0);
  if (raw.length !== 32) throw new Error('Backups need ARCHIE_VAULT_KEY (32 bytes as base64) to seal the database dump');
  return Buffer.from(hkdfSync('sha256', raw, Buffer.alloc(0), 'archie backup dump v1', 32));
}

export function sealDump(vaultKey, name, dump) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', dumpKey(vaultKey), iv);
  cipher.setAAD(Buffer.from(`${name}/database.dump`));
  const body = Buffer.concat([cipher.update(dump), cipher.final()]);
  return Buffer.concat([MAGIC, iv, body, cipher.getAuthTag()]);
}

export function openDump(vaultKey, name, sealed) {
  const bytes = Buffer.from(sealed);
  if (bytes.length < MAGIC.length + 28 || !bytes.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Invalid sealed dump');
  const iv = bytes.subarray(MAGIC.length, MAGIC.length + 12);
  const decipher = createDecipheriv('aes-256-gcm', dumpKey(vaultKey), iv);
  decipher.setAAD(Buffer.from(`${name}/database.dump`));
  decipher.setAuthTag(bytes.subarray(bytes.length - 16));
  return Buffer.concat([decipher.update(bytes.subarray(MAGIC.length + 12, bytes.length - 16)), decipher.final()]);
}

async function optionalObject(disk, key) {
  try { return await disk.getObject(key); }
  catch (error) { if (error.status === 404) return null; throw error; }
}
const archiveName = () => new Date().toISOString().replace(/[:.]/g, '-');

/** @param {{ vaultKey?: string }} o  vaultKey: ARCHIE_VAULT_KEY from the settings */
export function createMaintenance({ vaultKey }) {
  return {
    async backup({ data, backups, databaseUrl }) {
      dumpKey(vaultKey); // refuse before taking a dump that couldn't be sealed
      const folder = await mkdtemp(join(tmpdir(), 'archie-update-'));
      try {
        const name = archiveName();
        const dump = join(folder, 'database.dump');
        const vault = await capturePair({
          databaseUrl, readVault: () => optionalObject(data, 'keys.json'),
          output: () => createWriteStream(dump, { mode: 0o600, flags: 'wx' }),
        });
        await backups.putObject(`${name}/database.dump`, sealDump(vaultKey, name, await readFile(dump)));
        if (vault) await backups.putObject(`${name}/vault.json`, vault);
        await backups.putObject(`${name}/complete.json`, Buffer.from(JSON.stringify({ vault: !!vault, dump: SEALED })));
      } finally { await rm(folder, { recursive: true, force: true }); }
    },
    async migrate(databaseUrl) {
      const db = await connect(databaseUrl);
      try { await migrateUp(db); } finally { await db.close(); }
    },
    async restore({ data, backups, databaseUrl, backup }) {
      const marker = JSON.parse(Buffer.from(await backups.getObject(`${backup}/complete.json`)));
      if (typeof marker.vault !== 'boolean' || marker.dump !== SEALED) throw new Error('Invalid backup manifest');
      const dump = openDump(vaultKey, backup, await backups.getObject(`${backup}/database.dump`));
      const vault = marker.vault ? await backups.getObject(`${backup}/vault.json`) : null;
      await restorePair({
        databaseUrl, backup, dump, vault, readVault: () => optionalObject(data, 'keys.json'),
        writeVault: (value) => data.putObject('keys.json', value),
      });
    },
  };
}
