// Backup and restore for the hosted service. Since files reach the disk inside exec commands (disk-files.js), whose
// text Archil may keep, the database dump is sealed before it leaves (AES-256-GCM, with a key derived from the backup
// key and bound to the backup's name). vault.json is the vault file as it is, already sealed with ARCHIE_VAULT_KEY.
// The sealed dump is also bound to its vault file (or to there being none), so a backup whose vault was swapped, changed
// or left out does not open. The dump and the SQL made from it stay in this process's memory and its pipes: never a file on the operator's machine.
// The backup key is the settings' backupKey; a test rehearsal without one uses its ARCHIE_VAULT_KEY (backupKeyOf).
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { connect, migrateUp } from '@archie/db';
import { CONNECT_TIMEOUT_MS, capturePair, step } from './backup-pair.js';
import { MAX_FILE_BYTES } from './disk-files.js';
import { HostingRefusal } from './hosting-reason.js';
import { MemorySink } from './memory-sink.js';
import { restorePair } from './restore-pair.js';
import { vaultKeyBytes } from './archil-plan.js';

const MAGIC = Buffer.from('archie-dump-v1\n');
const SEALED = 'aes-256-gcm-v2';
/** Backups from before the dump was bound to its vault. They still restore; a v2 dump never opens as one of them. */
const SEALED_V1 = 'aes-256-gcm-v1';
export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
// vault: the vault file's bytes, null when the backup has none, or undefined for a v1 dump, which says nothing about it.
const boundTo = (name, vault) => Buffer.from(vault === undefined ? `${name}/database.dump`
  : `v2\n${name}/database.dump\nvault ${vault === null ? 'none' : sha256(vault)}`);
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** The largest dump that, once sealed, still fits in one write to the backups disk. */
export const MAX_DUMP_BYTES = MAX_FILE_BYTES - MAGIC.length - IV_BYTES - TAG_BYTES;
/** How long the client tools of one backup, or of one restore, may take together. */
const TOOLS_TIMEOUT_MS = 10 * 60_000;

function dumpKey(backupKey) {
  const raw = vaultKeyBytes(backupKey);
  if (!raw) throw new HostingRefusal('BACKUP_KEY', {}, 'Backups need a backup key (32 bytes as base64) to seal the database dump');
  return Buffer.from(hkdfSync('sha256', raw, Buffer.alloc(0), 'archie backup dump v1', 32));
}

export function sealDump(backupKey, name, dump, vault) {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', dumpKey(backupKey), iv);
  cipher.setAAD(boundTo(name, vault));
  const body = Buffer.concat([cipher.update(dump), cipher.final()]);
  return Buffer.concat([MAGIC, iv, body, cipher.getAuthTag()]);
}

export function openDump(backupKey, name, sealed, vault) {
  const bytes = Buffer.from(sealed);
  if (bytes.length < MAGIC.length + 28 || !bytes.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Invalid sealed dump');
  const iv = bytes.subarray(MAGIC.length, MAGIC.length + 12);
  const decipher = createDecipheriv('aes-256-gcm', dumpKey(backupKey), iv);
  decipher.setAAD(boundTo(name, vault));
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
 * passes and the form may make one. check wraps the shape check (liveSecretProblem) and returns a name, never a value.
 */
export function vaultKeyRules(vault, shapeProblem) {
  const opens = (key) => { try { checkVaultSealedWith(key, vault); return true; } catch { return false; } };
  return {
    check: (secrets) => shapeProblem(secrets) ?? (opens(secrets.ARCHIE_VAULT_KEY) ? null : 'ARCHIE_VAULT_KEY'),
    form: vault ? { hints: { ARCHIE_VAULT_KEY: 'archie already has a vault key: paste that same one. A different key is refused.' } }
      : { makeable: ['ARCHIE_VAULT_KEY'] },
  };
}

async function optionalObject(disk, key) {
  try { return await disk.getObject(key); }
  catch (error) { if (error.status === 404) return null; throw error; }
}
const archiveName = () => new Date().toISOString().replace(/[:.]/g, '-');

/**
 * @param {{ backupKey?: string|null, vaultKey?: string, maxDumpBytes?: number }} o  backupKey seals the dump (backupKeyOf). vaultKey: the
 *   settings' ARCHIE_VAULT_KEY, a test rehearsal's only; live keeps it in the Archil console, so there the vault file
 *   is copied and put back as it is, unopened. maxDumpBytes: lower only in tests.
 */
export function createMaintenance({ backupKey, vaultKey, maxDumpBytes = MAX_DUMP_BYTES }) {
  // Only a key the vault was sealed with can check it: none live, where the operator never holds it.
  const checkVault = (vault) => { if (vaultKey !== undefined) checkVaultSealedWith(vaultKey, vault); };
  /** Before restore makes anything: the backup is complete, its dump opens with the backup key, and its vault with ARCHIE_VAULT_KEY if known. */
  async function checkBackup({ backups, backup }) {
    const manifest = Buffer.from(await backups.getObject(`${backup}/complete.json`));
    const marker = JSON.parse(manifest);
    if (typeof marker.vault !== 'boolean' || ![SEALED, SEALED_V1].includes(marker.dump) || typeof marker.keyCheck !== 'string') throw new Error('Invalid backup manifest');
    const want = Buffer.from(keyCheck(backupKey, backup), 'hex');
    const got = Buffer.from(marker.keyCheck, 'hex');
    if (got.length !== want.length || !timingSafeEqual(got, want)) throw new Error('This backup was sealed with a different backup key');
    const vault = marker.vault ? await backups.getObject(`${backup}/vault.json`) : null;
    checkVault(vault);
    // The dump itself must open too (GCM checks every byte), not only the manifest's key check.
    const sealed = await backups.getObject(`${backup}/database.dump`);
    const dump = openDump(backupKey, backup, sealed, marker.dump === SEALED ? vault : undefined);
    return { vault, dump, sealedSha256: sha256(sealed), manifestSha256: sha256(manifest) };
  }
  return {
    /** @returns {Promise<{name: string, sealedSha256: string, vaultSha256: string|null, manifestSha256: string}>} what was written */
    async backup({ data, backups, databaseUrl, inspect }) {
      dumpKey(backupKey); // refuse before taking a dump that couldn't be sealed
      // or one whose vault opens with another key than the settings'
      await step('BACKUP_VAULT_READ', async () => checkVault(await optionalObject(data, 'keys.json')));
      const name = archiveName();
      const dump = new MemorySink(maxDumpBytes);
      let vault = null;
      try {
        vault = await capturePair({
          // A vault that doesn't open with the settings' ARCHIE_VAULT_KEY (a test rehearsal's) is refused.
          databaseUrl, readVault: async () => { const v = await optionalObject(data, 'keys.json'); checkVault(v); return v; },
          output: () => dump, signal: AbortSignal.timeout(TOOLS_TIMEOUT_MS), inspect,
        });
      } catch (error) {
        if (dump.overflowed) throw new HostingRefusal('BACKUP_SIZE', { cause: error }, 'The database dump is too large for the backups disk');
        throw error;
      }
      const sealed = sealDump(backupKey, name, dump.bytes(), vault);
      const manifest = Buffer.from(JSON.stringify({ vault: !!vault, dump: SEALED, keyCheck: keyCheck(backupKey, name) }));
      await step('BACKUP_WRITE', async () => {
        await backups.putObject(`${name}/database.dump`, sealed);
        if (vault) await backups.putObject(`${name}/vault.json`, vault);
        await backups.putObject(`${name}/complete.json`, manifest);
      });
      return { name, sealedSha256: sha256(sealed), vaultSha256: vault ? sha256(vault) : null, manifestSha256: sha256(manifest) };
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
        writeVault: (value) => data.putObject('keys.json', value), signal: AbortSignal.timeout(TOOLS_TIMEOUT_MS),
      });
    },
  };
}
