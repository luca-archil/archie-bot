// A backup of the database and vault taken inside the service, before it applies pending migrations.
// The operator can't open a Postgres connection from its own machine (its outbound path passes only HTTP and TLS
// traffic, and Postgres opens with plain bytes), but the service always reaches its own database. So a release no
// longer backs up and migrates from outside: the new image does it here, at start, before migrate-on-start.js.
//
// Where: the data disk, the only disk the service mounts, under backups/pre-<release prefix>/. It guards against a bad
// migration, not against losing the disk. Unsealed, like the database itself to anyone holding the Archil key.
// What: database.dump, vault.json when there is a vault, and complete.json last. The marker carries the release, the
// pending migrations, whether a dump was taken and its size: the operator reads only the marker (archil.js update).
// If the backup fails, nothing is migrated: this throws, the process exits non-zero, health fails and update rolls back.
// With nothing pending, or a database with no migrations applied yet (a new deployment: nothing to lose), no dump is
// taken; the marker still says so, so the operator can tell "nothing to back up" from "skipped".
import { createWriteStream } from 'node:fs';
import { chmod, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { capturePair } from './backup-pair.js';
import { failureDetail } from './hosting-reason.js';

export const PRE_MIGRATION_LIMITS = Object.freeze({ connectTimeoutMs: 60_000, checkTimeoutMs: 30_000, backupTimeoutMs: 150_000, keep: 2 });
// The longest this step can hold up a start before it throws; the health window adds it (deploy/health-check.js).
export const PRE_MIGRATION_WORST_CASE_MS = PRE_MIGRATION_LIMITS.connectTimeoutMs + PRE_MIGRATION_LIMITS.checkTimeoutMs
  + PRE_MIGRATION_LIMITS.backupTimeoutMs;
export const BACKUPS_FOLDER = 'backups';
const RELEASE = /^[a-f0-9]{64}$/;
const FOLDER = /^pre-[a-f0-9]{16}$/;

/** The folder a release's pre-migration backup is in, relative to the data disk's root. */
export const preMigrationFolder = (release) => {
  if (!RELEASE.test(release ?? '')) throw new Error('Invalid release');
  return `pre-${release.slice(0, 16)}`;
};
export const preMigrationMarkerKey = (release) => `${BACKUPS_FOLDER}/${preMigrationFolder(release)}/complete.json`;
export const preMigrationFailedKey = (release) => `${BACKUPS_FOLDER}/${preMigrationFolder(release)}/failed.json`;

async function syncPath(path) {
  const handle = await open(path, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

async function readJson(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return null; throw error; }
}

async function readVault(path) {
  if (!path) return null;
  try { return await readFile(path); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function bounded(ms, what, run) {
  const controller = new AbortController();
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(Object.assign(new Error(`${what} timeout`), { code: 'TIMEOUT' }));
    }, ms);
  });
  return Promise.race([run(controller.signal), expired]).finally(() => clearTimeout(timer));
}

/** Keeps the newest `keep` backups with a dump and the newest `keep` without one; drops leftover staging folders. */
async function expire(directory, keep) {
  const found = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.pending-')) { await rm(join(directory, entry.name), { recursive: true, force: true }); continue; }
    if (!FOLDER.test(entry.name)) continue;
    const marker = await readJson(join(directory, entry.name, 'complete.json'));
    if (!marker) { await rm(join(directory, entry.name), { recursive: true, force: true }); continue; }
    found.push({ name: entry.name, dump: marker.dump === true, at: Date.parse(marker.createdAt) || 0 });
  }
  for (const dump of [true, false]) {
    const list = found.filter((f) => f.dump === dump).sort((a, b) => b.at - a.at);
    for (const old of list.slice(keep)) await rm(join(directory, old.name), { recursive: true, force: true });
  }
}

/**
 * @returns {Promise<object>} the marker written (or already there for this release)
 */
export async function preMigrationBackup({ databaseUrl, dataPath, vaultPath, release, connect, appliedVersions, listMigrations,
  capture = capturePair, tidy = expire, clock = Date.now, limits = PRE_MIGRATION_LIMITS, dumpMajor = null, log = console.log }) {
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  if (!dataPath) throw new Error('ARCHIE_VAULT_FILE is not set: it names the data disk the pre-migration backup goes on');
  const directory = join(dataPath, BACKUPS_FOLDER);
  const folder = join(directory, preMigrationFolder(release));
  const existing = await readJson(join(folder, 'complete.json'));
  if (existing?.release === release) { log('start: pre-migration backup already taken for this release'); return existing; }

  let server = null;
  const applied = await bounded(limits.connectTimeoutMs + limits.checkTimeoutMs, 'pre-migration check', async () => {
    const db = await connect(databaseUrl, { connectTimeoutMs: limits.connectTimeoutMs, statementTimeoutMs: limits.checkTimeoutMs });
    try {
      // The server's major version, for the day log: pg_dump refuses a server newer than itself.
      server = await serverMajor(db);
      if (server) log(`start: database server version ${server}`);
      return await appliedVersions(db);
    } finally { await db.close().catch(() => {}); }
  });
  const done = new Set(applied);
  const pending = (await listMigrations()).map((m) => m.version).filter((v) => !done.has(v));

  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700); // mkdir's mode applies only when it creates the folder
  const staged = await mkdtemp(join(directory, '.pending-'));
  try {
    let dumpBytes = 0;
    let vault = null;
    // A new database (nothing applied yet) has nothing to lose, so no dump. Its marker says dump false with migrations
    // pending, which checkPreMigrationMarker (archil.js) would refuse: fine, since update only runs on a deployment
    // that create has already migrated.
    const take = pending.length > 0 && applied.length > 0;
    // pg_dump refuses a server newer than itself (release b3d3f8aa): say so with both majors, before running it.
    if (take && Number.isInteger(dumpMajor) && Number.isInteger(server) && dumpMajor < server) {
      throw Object.assign(new Error('pg_dump is older than the database server'),
        { reason: 'PG_DUMP', toolName: 'pg_dump', toolClass: 'version-mismatch', clientMajor: dumpMajor, serverMajor: server });
    }
    if (take) {
      const dump = join(staged, 'database.dump');
      vault = await bounded(limits.backupTimeoutMs, 'pre-migration backup', (signal) => capture({
        databaseUrl, readVault: () => readVault(vaultPath), signal,
        output: () => createWriteStream(dump, { flags: 'wx', mode: 0o600 }),
      }));
      await syncPath(dump);
      dumpBytes = (await stat(dump)).size;
      if (vault) {
        await writeFile(join(staged, 'vault.json'), vault, { flag: 'wx', mode: 0o600 });
        await syncPath(join(staged, 'vault.json'));
      }
    }
    const marker = { release, pending, dump: take, dumpBytes, vault: !!vault, settings: /^[a-f0-9]{64}$/.test(process.env.ARCHIE_RELEASE_SETTINGS ?? '') ? process.env.ARCHIE_RELEASE_SETTINGS : 'env', createdAt: new Date(clock()).toISOString() };
    await writeFile(join(staged, 'complete.json'), JSON.stringify(marker), { flag: 'wx', mode: 0o600 });
    await syncPath(join(staged, 'complete.json'));
    await syncPath(staged);
    await rm(folder, { recursive: true, force: true }); // a folder without a valid marker for this release
    await rename(staged, folder);
    await syncPath(directory);
    log(take ? `start: pre-migration backup taken (${pending.length} pending, ${dumpBytes} bytes)`
      : `start: no pre-migration backup needed (${pending.length ? 'new database' : 'nothing pending'})`);
    // Tidying never fails a start: the backup is already in place.
    await tidy(directory, limits.keep).catch((error) => log(`start: old pre-migration backups not tidied (${failureCode(error)})`));
    return marker;
  } catch (error) {
    await rm(staged, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

// Only a code is ever shown: a driver message, or Node printing an error's cause, can repeat the connection string.
const CODE = /^[A-Z][A-Z0-9_]{1,40}$/;
/** The server's major version as a number, or null (a stand-in without query, or a refusal). */
export async function serverMajor(db) {
  if (typeof db?.query !== 'function') return null;
  try {
    const value = Number((await db.query('SHOW server_version_num')).rows?.[0]?.server_version_num);
    return Number.isInteger(value) && value >= 90000 ? Math.floor(value / 10000) : null;
  } catch { return null; }
}

export const failureCode = (error) => [error?.reason, error?.code].find((c) => CODE.test(String(c ?? ''))) ?? 'ERROR';

/**
 * Leaves why a start stopped where the operator can read it (archil.js diagnose): failed.json next to the release's
 * marker, holding only the step, a code and a detail from fixed lists (hosting-reason.js). Never a message, an address
 * or SQL. A later backup for the release replaces the folder, and with it this file.
 */
export async function recordStartFailure({ dataPath, release, step, error, facts = null, clock = Date.now }) {
  if (!['backup', 'migrate'].includes(step)) throw new Error('Unknown start step');
  const directory = join(dataPath, BACKUPS_FOLDER);
  const folder = join(directory, preMigrationFolder(release));
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  await chmod(folder, 0o700);
  const failed = { release, step, reason: failureCode(error), detail: failureDetail(error), ...(typeof facts === 'string' ? { facts } : {}), at: new Date(clock()).toISOString() };
  const staged = join(folder, `.failed-${randomBytes(6).toString('hex')}`);
  try {
    await writeFile(staged, JSON.stringify(failed), { flag: 'wx', mode: 0o600 });
    await syncPath(staged);
    await rename(staged, join(folder, 'failed.json'));
  } finally { await rm(staged, { force: true }).catch(() => {}); }
  await syncPath(folder);
  return failed;
}
