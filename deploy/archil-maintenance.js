// Backup and restore for the hosted service. Since files reach the disk inside exec commands (disk-files.js), whose
// text Archil may keep, the database dump is sealed before it leaves (AES-256-GCM, with a key derived from the backup
// key and bound to the backup's name). vault.json is the vault file as it is, already sealed with ARCHIE_VAULT_KEY.
// The backup key is the settings' backupKey; a test rehearsal without one uses its ARCHIE_VAULT_KEY (backupKeyOf).
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, migrateUp } from '@archie/db';
import { CONNECT_TIMEOUT_MS, capturePair, step } from './backup-pair.js';
import { HostingRefusal } from './hosting-reason.js';
import { restorePair } from './restore-pair.js';
import { vaultKeyBytes } from './archil-plan.js';

const MAGIC = Buffer.from('archie-dump-v1\n');
const SEALED = 'aes-256-gcm-v1';

function dumpKey(backupKey) {
  const raw = vaultKeyBytes(backupKey);
  if (!raw) throw new HostingRefusal('BACKUP_KEY', {}, 'Backups need a backup key (32 bytes as base64) to seal the database dump');
  return Buffer.from(hkdfSync('sha256', raw, Buffer.alloc(0), 'archie backup dump v1', 32));
}

export function sealDump(backupKey, name, dump) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', dumpKey(backupKey), iv);
  cipher.setAAD(Buffer.from(`${name}/database.dump`));
  const body = Buffer.concat([cipher.update(dump), cipher.final()]);
  return Buffer.concat([MAGIC, iv, body, cipher.getAuthTag()]);
}

export function openDump(backupKey, name, sealed) {
  const bytes = Buffer.from(sealed);
  if (bytes.length < MAGIC.length + 28 || !bytes.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Invalid sealed dump');
  const iv = bytes.subarray(MAGIC.length, MAGIC.length + 12);
  const decipher = createDecipheriv('aes-256-gcm', dumpKey(backupKey), iv);
  decipher.setAAD(Buffer.from(`${name}/database.dump`));
  decipher.setAuthTag(bytes.subarray(bytes.length - 16));
  return Buffer.concat([decipher.update(bytes.subarray(MAGIC.length + 12, bytes.length - 16)), decipher.final()]);
}

// complete.json carries this, so restore can tell a wrong backup key before it makes anything.
const keyCheck = (backupKey, name) => createHmac('sha256', dumpKey(backupKey)).update(`archie backup key check v1\n${name}`).digest('hex');

/** Throws unless every entry of the vault file opens with vaultKey (the same sealing as apps/web/src/vault.js). */
export function checkVaultSealedWith(vaultKey, vault) {
  if (!vault) return;
  const secret = vaultKeyBytes(vaultKey);
  let entries;
  try { entries = Object.entries(JSON.parse(Buffer.from(vault).toString('utf8'))); } catch { throw new Error('The vault file is not valid JSON'); }
  for (const [name, sealed] of entries) {
    try {
      const b = Buffer.from(sealed, 'base64');
      const d = createDecipheriv('aes-256-gcm', secret, b.subarray(0, 12)).setAAD(Buffer.from(name)).setAuthTag(b.subarray(-16));
      d.update(b.subarray(12, -16)); d.final();
    } catch { throw new Error('The vault file is sealed with a different ARCHIE_VAULT_KEY than the settings hold'); }
  }
}

/**
 * How the secrets command treats ARCHIE_VAULT_KEY, given the live vault file (or null when there is none yet). With a
 * vault file the typed key must open every entry, and the form offers no new key; without one, any well-formed key
 * passes and the form may make one. ARCHIE_DISCORD_KEY goes the same way with its own file, when it is asked for. check wraps the shape check (liveSecretProblem) and returns a name, never a value.
 */
export function vaultKeyRules(vault, shapeProblem, { discordKey = false, discordStarted = false, discordVault = null } = {}) {
  const opens = (key, file) => { try { checkVaultSealedWith(key, file); return true; } catch { return false; } };
  // The Discord key may be made here only the first time. Later the same one is wanted, even with no token file to check it against.
  const makeable = [...(vault ? [] : ['ARCHIE_VAULT_KEY']), ...(discordKey && !discordStarted ? ['ARCHIE_DISCORD_KEY'] : [])];
  const hints = {
    ...(vault ? { ARCHIE_VAULT_KEY: 'archie already has a vault key: paste that same one. A different key is refused.' } : {}),
    ...(discordKey && discordStarted ? { ARCHIE_DISCORD_KEY: 'Paste the same Discord key as before.' } : {}),
  };
  return {
    check: (secrets) => shapeProblem(secrets) ?? (!opens(secrets.ARCHIE_VAULT_KEY, vault) ? 'ARCHIE_VAULT_KEY'
      : discordKey && !opens(secrets.ARCHIE_DISCORD_KEY, discordVault) ? 'ARCHIE_DISCORD_KEY' : null),
    form: { ...(makeable.length ? { makeable } : {}), ...(Object.keys(hints).length ? { hints } : {}) },
  };
}

async function optionalObject(disk, key) {
  try { return await disk.getObject(key); }
  catch (error) { if (error.status === 404) return null; throw error; }
}
const archiveName = (at = new Date().toISOString()) => at.replace(/[:.]/g, '-');
const DUMP_START = Buffer.from('PGDMP'); // what pg_dump's custom format begins with

/**
 * @param {{ backupKey?: string|null, vaultKey?: string }} o  backupKey seals the dump (backupKeyOf). vaultKey: the
 *   settings' ARCHIE_VAULT_KEY, a test rehearsal's only; live keeps it in the Archil console, so there the vault file
 *   is copied and put back as it is, unopened.
 */
export function createMaintenance({ backupKey, vaultKey }) {
  // Only a key the vault was sealed with can check it: none live, where the operator never holds it.
  const checkVault = (vault) => { if (vaultKey !== undefined) checkVaultSealedWith(vaultKey, vault); };
  /** Before restore makes anything: the backup is complete, its dump opens with the backup key, and its vault with ARCHIE_VAULT_KEY if known. */
  async function checkBackup({ backups, backup }) {
    const marker = JSON.parse(Buffer.from(await backups.getObject(`${backup}/complete.json`)));
    if (typeof marker.vault !== 'boolean' || marker.dump !== SEALED || typeof marker.keyCheck !== 'string') throw new Error('Invalid backup manifest');
    const want = Buffer.from(keyCheck(backupKey, backup), 'hex');
    const got = Buffer.from(marker.keyCheck, 'hex');
    if (got.length !== want.length || !timingSafeEqual(got, want)) throw new Error('This backup was sealed with a different backup key');
    const vault = marker.vault ? await backups.getObject(`${backup}/vault.json`) : null;
    checkVault(vault);
    // The dump itself must open too (GCM checks every byte), not only the manifest's key check.
    const dump = openDump(backupKey, backup, await backups.getObject(`${backup}/database.dump`));
    return { vault, dump };
  }
  /** complete.json goes last: without it a backup is not one, and is written again. */
  async function writeSealed(backups, name, { dump, vault }) {
    await backups.putObject(`${name}/database.dump`, sealDump(backupKey, name, dump));
    if (vault) await backups.putObject(`${name}/vault.json`, vault);
    await backups.putObject(`${name}/complete.json`, Buffer.from(JSON.stringify({ vault: !!vault, dump: SEALED, keyCheck: keyCheck(backupKey, name) })));
  }
  /**
   * Copies one backup that the service took of itself (pre-migration-backup.js) from the data disk to the backups disk, sealed, in the
   * form restore reads. Its name is the time it was taken, so another run finds the copy, checks it and writes nothing. The data disk is only read.
   * from: reads those backups only. Returns null when the folder holds no backup, or its start had nothing to back up.
   */
  async function copyBackup({ from, backups, folder, release }) {
    dumpKey(backupKey); // refuse before reading a dump that couldn't be sealed
    const seen = await optionalObject(from, `${folder}/complete.json`);
    if (!seen) return null;
    const marker = JSON.parse(Buffer.from(seen).toString('utf8'));
    if (marker?.release !== release) throw new Error('This backup is another release\'s');
    if (marker.dump === false) return null;
    if (marker.dump !== true || typeof marker.vault !== 'boolean' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(marker.createdAt)) throw new Error('Invalid pre-migration marker');
    const dump = Buffer.from(await from.getObject(`${folder}/database.dump`));
    const vault = marker.vault ? Buffer.from(await from.getObject(`${folder}/vault.json`)) : null;
    // A start may put a newer backup in the same folder meanwhile: these files must be the ones of the marker that was read.
    const after = await optionalObject(from, `${folder}/complete.json`);
    if (!after || !Buffer.from(after).equals(Buffer.from(seen))) throw new Error('The backup was replaced while it was read');
    if (dump.length !== marker.dumpBytes || !dump.subarray(0, DUMP_START.length).equals(DUMP_START)) throw new Error('The dump is not whole');
    if (vault) JSON.parse(vault.toString('utf8'));
    checkVault(vault);
    const name = archiveName(marker.createdAt);
    const sameThere = async () => {
      const there = await checkBackup({ backups, backup: name });
      if (!there.dump.equals(dump) || !(vault ? there.vault && Buffer.from(there.vault).equals(vault) : there.vault === null)) throw new Error('The copy is not the same as the backup');
    };
    const exists = await optionalObject(backups, `${name}/complete.json`) !== null;
    if (!exists) await step('BACKUP_WRITE', () => writeSealed(backups, name, { dump, vault }));
    await sameThere(); // read back and opened; one that was there and is not the same is left as it is
    return { backup: name, copied: !exists };
  }
  return {
    copyBackup,
    async backup({ data, backups, databaseUrl }) {
      dumpKey(backupKey); // refuse before taking a dump that couldn't be sealed
      // or one whose vault opens with another key than the settings'
      await step('BACKUP_VAULT_READ', async () => checkVault(await optionalObject(data, 'keys.json')));
      const folder = await mkdtemp(join(tmpdir(), 'archie-update-'));
      try {
        const name = archiveName();
        const dump = join(folder, 'database.dump');
        const vault = await capturePair({
          // A vault that doesn't open with the settings' ARCHIE_VAULT_KEY (a test rehearsal's) is refused.
          databaseUrl, readVault: async () => { const v = await optionalObject(data, 'keys.json'); checkVault(v); return v; },
          output: () => createWriteStream(dump, { mode: 0o600, flags: 'wx' }),
        });
        await step('BACKUP_WRITE', async () => writeSealed(backups, name, { dump: await readFile(dump), vault }));
      } finally { await rm(folder, { recursive: true, force: true }); }
    },
    async migrate(databaseUrl) {
      const db = await step('DB_CONNECT', () => connect(databaseUrl, { connectTimeoutMs: CONNECT_TIMEOUT_MS }));
      try { await step('MIGRATE', () => migrateUp(db)); } finally { await db.close(); }
    },
    checkBackup,
    async restore({ data, backups, databaseUrl, backup }) {
      const { vault, dump } = await checkBackup({ backups, backup });
      await restorePair({
        databaseUrl, backup, dump, vault, readVault: () => optionalObject(data, 'keys.json'),
        writeVault: (value) => data.putObject('keys.json', value),
      });
    },
  };
}
