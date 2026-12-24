// Backup and restore for the hosted service. Since files reach the disk inside exec commands (disk-files.js), whose
// text Archil may keep, the database dump is sealed before it leaves (AES-256-GCM, with a key derived from the backup
// key and bound to the backup's name), and so is the vault file, whose entries are sealed with ARCHIE_VAULT_KEY already.
// The backup key is the settings' backupKey; a test rehearsal without one uses its ARCHIE_VAULT_KEY (backupKeyOf).
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, migrateUp } from '@archie/db';
import { CONNECT_TIMEOUT_MS, capturePair, step } from './backup-pair.js';
import { HostingRefusal } from './hosting-reason.js';
import { restorePair } from './restore-pair.js';
import { vaultKeyBytes } from './archil-plan.js';
import { BACKUP_TIME } from './own-backup.js';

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

// What is written now (v2): both files sealed, each for its own place, and a manifest that is authenticated as a whole and names both.
// trust: 'captured' when the launcher vouched for these very bytes (update), 'unverified' when only files that archie's programs can write
// say so. Restoring runs what a dump says, and sends the vault file on as it is, so restore refuses the second kind: 'captured' also means that
// whoever had the vault's key saw every entry open with it. v1 (the dump alone sealed) is still read, never written.
const FORMAT = 'archie-backup-v2';
const FORMAT_START = Buffer.from('archie-backup-v2\n');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const place = (name, trust, role) => Buffer.from(JSON.stringify([FORMAT, name, trust, role]));

function sealMember(backupKey, at, bytes) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', dumpKey(backupKey), iv).setAAD(at);
  return Buffer.concat([FORMAT_START, iv, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
}

function openMember(backupKey, at, sealed) {
  const bytes = Buffer.from(sealed);
  const start = FORMAT_START.length;
  if (bytes.length < start + 28 || !bytes.subarray(0, start).equals(FORMAT_START)) throw new Error('Invalid sealed backup file');
  const decipher = createDecipheriv('aes-256-gcm', dumpKey(backupKey), bytes.subarray(start, start + 12)).setAAD(at);
  decipher.setAuthTag(bytes.subarray(bytes.length - 16));
  return Buffer.concat([decipher.update(bytes.subarray(start + 12, bytes.length - 16)), decipher.final()]);
}

const manifestMac = (backupKey, name, { trust, release, dumpSha256, vaultSha256 }) => createHmac('sha256', dumpKey(backupKey))
  .update(JSON.stringify([FORMAT, 'manifest', name, trust, release, dumpSha256, vaultSha256])).digest('hex');
const sameHex = (a, b) => { const [x, y] = [Buffer.from(String(a), 'hex'), Buffer.from(b, 'hex')]; return x.length === y.length && timingSafeEqual(x, y); };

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
export const archiveName = (at = new Date().toISOString()) => at.replace(/[:.]/g, '-');
const isBackupTime = (at) => typeof at === 'string' && BACKUP_TIME.test(at);
const DUMP_START = Buffer.from('PGDMP'); // what pg_dump's custom format begins with

/**
 * @param {{ backupKey?: string|null, vaultKey?: string }} o  backupKey seals the dump (backupKeyOf). vaultKey: the
 *   settings' ARCHIE_VAULT_KEY, a test rehearsal's only; live keeps it in the Archil console, so there the vault file
 *   is copied and put back as it is, unopened.
 */
export function createMaintenance({ backupKey, vaultKey }) {
  // Only a key the vault was sealed with can check it: none live, where the operator never holds it.
  const trustOf = (vault) => (vault && vaultKey === undefined ? 'unverified' : 'captured'); // of a backup by the operator itself, after checkVault
  const checkVault = (vault) => { if (vaultKey !== undefined) checkVaultSealedWith(vaultKey, vault); };
  /** A backup on the backups disk, opened: the manifest is whole and by this key, and so are the files that it names. */
  async function openBackup({ backups, backup }) {
    const marker = JSON.parse(Buffer.from(await backups.getObject(`${backup}/complete.json`)));
    const v2 = marker.format === FORMAT;
    if ((!v2 && (typeof marker.vault !== 'boolean' || marker.dump !== SEALED)) || typeof marker.keyCheck !== 'string') throw new Error('Invalid backup manifest');
    if (!sameHex(marker.keyCheck, keyCheck(backupKey, backup))) throw new Error('This backup was sealed with a different backup key');
    if (!v2) {
      const vault = marker.vault ? await backups.getObject(`${backup}/vault.json`) : null;
      checkVault(vault);
      // The dump itself must open too (GCM checks every byte), not only the manifest's key check.
      return { vault, dump: openDump(backupKey, backup, await backups.getObject(`${backup}/database.dump`)), trust: trustOf(vault) };
    }
    const { trust } = marker;
    if (!sameHex(marker.mac, manifestMac(backupKey, backup, marker)) || !['captured', 'unverified'].includes(trust)) throw new Error('The backup manifest was changed');
    const member = async (role, digest) => {
      const sealed = Buffer.from(await backups.getObject(`${backup}/${role}`));
      if (sha256(sealed) !== digest) throw new Error('The backup manifest names another file');
      return openMember(backupKey, place(backup, trust, role), sealed);
    };
    const dump = await member('database.dump', marker.dumpSha256);
    const vault = marker.vaultSha256 === null ? null : await member('vault.json', marker.vaultSha256);
    checkVault(vault);
    return { vault, dump, trust };
  }
  /** Before restore makes anything: the backup is complete, opens with the backup key (its vault with ARCHIE_VAULT_KEY if known), and was vouched for. */
  async function checkBackup({ backups, backup }) {
    const { vault, dump, trust } = await openBackup({ backups, backup });
    if (trust !== 'captured') throw new HostingRefusal('BACKUP_UNVERIFIED', {}, 'Nothing but archie\'s own disk vouches for this backup, so restore does not run it');
    return { vault, dump };
  }
  /** complete.json goes last: without it a backup is not one, and is written again. Only sealed bytes leave this computer. */
  async function writeSealed(backups, name, { dump, vault, trust, release = null }) {
    const sealed = { dump: sealMember(backupKey, place(name, trust, 'database.dump'), dump), vault: vault && sealMember(backupKey, place(name, trust, 'vault.json'), vault) };
    await backups.putObject(`${name}/database.dump`, sealed.dump);
    if (vault) await backups.putObject(`${name}/vault.json`, sealed.vault);
    const manifest = { trust, release, dumpSha256: sha256(sealed.dump), vaultSha256: vault ? sha256(sealed.vault) : null };
    await backups.putObject(`${name}/complete.json`, Buffer.from(JSON.stringify({ format: FORMAT, ...manifest, keyCheck: keyCheck(backupKey, name), mac: manifestMac(backupKey, name, manifest) })));
  }
  /** Whether these are the bytes that the launcher vouched for (own-backup.js). */
  const vouched = (expected, { dump, vault }) => sha256(dump) === expected.dump && (vault ? sha256(vault) : null) === expected.vault;
  /**
   * Copies one backup that the service took of itself (pre-migration-backup.js) from the data disk to the backups disk, sealed.
   * Its name is the time it was taken, so another run finds the copy, checks it and writes nothing. The data disk is only read.
   * from: reads those backups only. expected: what updates recorded of this release's backups ({ createdAt, dump?, vault? }, with the
   * launcher's digests when it vouched): only bytes with those digests become a copy that restore takes.
   * Returns null when the folder holds no backup, or its start had nothing to back up.
   */
  async function copyBackup({ from, backups, folder, release, expected = [] }) {
    dumpKey(backupKey); // refuse before reading a dump that couldn't be sealed
    const seen = await optionalObject(from, `${folder}/complete.json`);
    if (!seen) return null;
    const marker = JSON.parse(Buffer.from(seen).toString('utf8'));
    if (marker?.release !== release) throw new Error('This backup is another release\'s');
    if (marker.dump === false) return null;
    if (marker.dump !== true || typeof marker.vault !== 'boolean' || !isBackupTime(marker.createdAt)) throw new Error('Invalid pre-migration marker');
    const dump = Buffer.from(await from.getObject(`${folder}/database.dump`));
    const vault = marker.vault ? Buffer.from(await from.getObject(`${folder}/vault.json`)) : null;
    // A start may put a newer backup in the same folder meanwhile: these files must be the ones of the marker that was read.
    const after = await optionalObject(from, `${folder}/complete.json`);
    if (!after || !Buffer.from(after).equals(Buffer.from(seen))) throw new Error('The backup was replaced while it was read');
    if (dump.length !== marker.dumpBytes || !dump.subarray(0, DUMP_START.length).equals(DUMP_START)) throw new Error('The dump is not whole');
    if (vault) JSON.parse(vault.toString('utf8'));
    checkVault(vault);
    const word = expected.find(({ createdAt, dump: digest }) => createdAt === marker.createdAt && digest !== undefined);
    if (word && !vouched(word, { dump, vault })) throw new Error('This is not the backup that the start took');
    const name = archiveName(marker.createdAt);
    const exists = await optionalObject(backups, `${name}/complete.json`) !== null;
    if (!exists) await step('BACKUP_WRITE', () => writeSealed(backups, name, { dump, vault, release, trust: word ? 'captured' : 'unverified' }));
    // Read back and opened; one that was there and is not the same is left as it is.
    const there = await openBackup({ backups, backup: name });
    if (!there.dump.equals(dump) || !(vault ? there.vault?.equals(vault) : there.vault === null)) throw new Error('The copy is not the same as the backup');
    return { backup: name, createdAt: marker.createdAt, copied: !exists, restorable: there.trust === 'captured' };
  }
  /** The copy of a backup that is no longer on the data disk: throws unless it is there and whole, and is what the launcher vouched for if it did. */
  async function checkCopy({ backups, expected }) {
    const backup = archiveName(expected.createdAt);
    const there = await openBackup({ backups, backup });
    if (expected.dump !== undefined && !vouched(expected, there)) throw new Error('The copy is not the backup that the start took');
    return { backup, createdAt: expected.createdAt, copied: false, restorable: there.trust === 'captured' };
  }
  /** The newest of these copies ({ name, at }, newest first) that a release made, that opens whole and that restore takes, or null. */
  async function newestRestorable({ backups, copies }) {
    for (const copy of copies) {
      try { if (await releaseOf({ backups, backup: copy.name }) && (await openBackup({ backups, backup: copy.name })).trust === 'captured') return copy; } catch { /* not one to rely on */ }
    }
    return null;
  }
  /** The release whose backup this copy says, under the backup key, that it is, or null. */
  async function releaseOf({ backups, backup }) {
    try {
      const marker = JSON.parse(Buffer.from(await backups.getObject(`${backup}/complete.json`)));
      return marker.format === FORMAT && sameHex(marker.mac, manifestMac(backupKey, backup, marker)) ? marker.release : null;
    } catch { return null; }
  }
  return {
    copyBackup, checkCopy, newestRestorable, releaseOf,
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
        await step('BACKUP_WRITE', async () => writeSealed(backups, name, { dump: await readFile(dump), vault, trust: trustOf(vault) }));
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
