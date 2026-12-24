// A backup of the database and vault taken inside the service, before it applies pending migrations.
// The operator reaches Postgres only over direct TLS (its outbound path passes HTTP and TLS, and Postgres usually opens with plain
// bytes), but the service always reaches its own database. So a release does not back up and migrate from outside: the new image
// does it here, at start, before migrate-on-start.js.
//
// Where: the data disk, the only disk the service mounts, under backups/pre-<release prefix>/. It guards against a bad
// migration, not against losing the disk: the operator copies it to the backups disk (archil.js copyBackups). Unsealed, like the database itself to anyone holding the Archil key.
// What: database.dump, vault.json when there is a vault, and complete.json last. The marker carries the release, the
// pending migrations, whether a dump was taken and its size: update reads the marker (archil.js).
// The programs can write this disk, so what this start took goes to the launcher too (taken; own-backup.js).
// Every start asks the database what is pending. A marker from an earlier start never stands in for a backup: while
// migrations are pending, each start takes its own. When an earlier start of this release got through some of them, its
// backup is the only copy from before the first one, so it stays and the new one goes next to it, in retry/.
// If the backup fails, nothing is migrated: this throws, the process exits non-zero, health fails and update rolls back.
// With nothing pending, or a database with no migrations applied yet (a new deployment: nothing to lose), no dump is
// taken; the marker still says so, so the operator can tell "nothing to back up" from "skipped".
import { createWriteStream } from 'node:fs';
import { chmod, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { capturePair } from './backup-pair.js';
import { Writable } from 'node:stream';
import { failureDetail } from './hosting-reason.js';
import { vaultIsSealed } from './own-backup.js';

export const PRE_MIGRATION_LIMITS = Object.freeze({ connectTimeoutMs: 60_000, checkTimeoutMs: 30_000, backupTimeoutMs: 150_000, keep: 2 });
// The longest this step can hold up a start before it throws; the health window adds it (deploy/health-check.js).
export const PRE_MIGRATION_WORST_CASE_MS = PRE_MIGRATION_LIMITS.connectTimeoutMs + PRE_MIGRATION_LIMITS.checkTimeoutMs
  + PRE_MIGRATION_LIMITS.backupTimeoutMs;
export const BACKUPS_FOLDER = 'backups';
const RELEASE = /^[a-f0-9]{64}$/;
export const FOLDER = /^pre-[a-f0-9]{16}$/;
const RETRY = 'retry';
const REPLACED = '.replaced-';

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

/** Whether folder holds this release's whole backup from before migrations that are applied by now. */
async function holdsEarlierState(folder, marker, release, pending) {
  if (marker?.release !== release || marker.dump !== true || !Array.isArray(marker.pending)) return false;
  if (marker.pending.length <= pending.length || !pending.every((v) => marker.pending.includes(v))) return false;
  const size = async (name) => {
    try { return (await stat(join(folder, name))).size; } catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
  };
  const dumpBytes = await size('database.dump');
  return dumpBytes > 0 && dumpBytes === marker.dumpBytes && (marker.vault !== true || await size('vault.json') > 0);
}

/**
 * Finishes or undoes a publish that was cut off in parents[0]: the old backup goes back unless the new one is complete.
 * A new one that can be read may still not be safely on the disk, so the old one goes only after parents are synced.
 */
async function settle(parents, sync) {
  const [parent] = parents;
  let entries;
  try { entries = await readdir(parent); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  for (const name of entries.filter((n) => n.startsWith(REPLACED))) {
    const [old, target] = [join(parent, name), join(parent, name.slice(REPLACED.length))];
    if (!await readJson(join(target, 'complete.json')) && await readJson(join(old, 'complete.json'))) {
      await rm(target, { recursive: true, force: true });
      await rename(old, target);
      await sync(parent);
    } else {
      for (const path of parents) await sync(path);
      await rm(old, { recursive: true, force: true });
    }
  }
}

/** Puts staged at target. What was there is only moved aside until the new backup is safely in place. */
async function publish(staged, target, { move, sync }) {
  const parent = dirname(target);
  const parents = [...new Set([parent, dirname(staged)])];
  const old = join(parent, `${REPLACED}${basename(target)}`);
  await move(target, old).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  try {
    await move(staged, target);
    for (const path of parents) await sync(path);
  } catch (error) {
    await settle(parents, sync).catch(() => {}); // if this fails too, the old one stays aside and the next start settles it
    throw error;
  }
  await rm(old, { recursive: true, force: true }).catch(() => {}); // the next start clears what is left
}

/** Writes a new file and digests what is written, not what is on the disk afterwards: the old release's programs may still run beside this start. */
function digested(path, hash) {
  const file = createWriteStream(path, { flags: 'wx', mode: 0o600 });
  const through = new Writable({
    write(chunk, _encoding, done) { hash.update(chunk); file.write(chunk, done); },
    final(done) { file.end(done); },
    destroy(error, done) { file.destroy(); done(error); },
  });
  file.on('error', (error) => through.destroy(error));
  return through;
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

/** When a folder's backup was taken: the newer of its two, for one with a retry. */
export const takenAt = (marker, retry) => Math.max(...[marker, retry].map((m) => Date.parse(m?.createdAt) || 0));
/** Which backups go: all but the newest `keep` with a dump and the newest `keep` without one. The release check asks this too (daily-check.js). */
export const outdated = (found, keep) => [true, false].flatMap((dump) => found.filter((f) => f.dump === dump).sort((a, b) => b.at - a.at).slice(keep));

/** Drops the outdated backups, folders without a whole marker and leftover staging folders. */
export async function expire(directory, keep) {
  const found = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.pending-')) { await rm(join(directory, entry.name), { recursive: true, force: true }); continue; }
    if (!FOLDER.test(entry.name)) continue;
    const marker = await readJson(join(directory, entry.name, 'complete.json'));
    if (!marker) { await rm(join(directory, entry.name), { recursive: true, force: true }); continue; }
    const retry = await readJson(join(directory, entry.name, RETRY, 'complete.json'));
    found.push({ name: entry.name, dump: marker.dump === true, at: takenAt(marker, retry) });
  }
  for (const old of outdated(found, keep)) await rm(join(directory, old.name), { recursive: true, force: true });
}

/**
 * taken: told what this start backed up once it is in place ({ createdAt, dump, vault }, the files' digests), null when it took no dump, or
 *   undefined when it can't vouch for it: a vault file that is not all sealed with vaultKey (own-backup.js vaultIsSealed).
 * @returns {Promise<object>} the marker written, or the one already there when nothing is pending
 */
export async function preMigrationBackup({ databaseUrl, dataPath, vaultPath, release, connect, appliedVersions, listMigrations,
  capture = capturePair, move = rename, sync = syncPath, tidy = expire, clock = Date.now, limits = PRE_MIGRATION_LIMITS, dumpMajor = null, vaultKey = undefined, taken = () => {}, log = console.log }) {
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  if (!dataPath) throw new Error('ARCHIE_VAULT_FILE is not set: it names the data disk the pre-migration backup goes on');
  const directory = join(dataPath, BACKUPS_FOLDER);
  const folder = join(directory, preMigrationFolder(release));
  await settle([directory], sync);
  await settle([folder, directory], sync);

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
  const existing = await readJson(join(folder, 'complete.json'));
  if (!pending.length && existing?.release === release) { log('start: nothing pending, this release\'s backup marker stays'); taken(null); return existing; }

  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700); // mkdir's mode applies only when it creates the folder
  const staged = await mkdtemp(join(directory, '.pending-'));
  try {
    let dumpBytes = 0;
    let digests = null;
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
      const hash = createHash('sha256');
      vault = await bounded(limits.backupTimeoutMs, 'pre-migration backup', (signal) => capture({
        databaseUrl, readVault: () => readVault(vaultPath), signal,
        output: () => digested(dump, hash),
      }));
      await syncPath(dump);
      dumpBytes = (await stat(dump)).size;
      if (vault) {
        await writeFile(join(staged, 'vault.json'), vault, { flag: 'wx', mode: 0o600 });
        await syncPath(join(staged, 'vault.json'));
      }
      digests = { dump: hash.digest('hex'), vault: vault ? createHash('sha256').update(vault).digest('hex') : null };
    }
    const marker = { release, pending, dump: take, dumpBytes, vault: !!vault, logins: 'program', settings: /^[a-f0-9]{64}$/.test(process.env.ARCHIE_RELEASE_SETTINGS ?? '') ? process.env.ARCHIE_RELEASE_SETTINGS : 'env', createdAt: new Date(clock()).toISOString() };
    await writeFile(join(staged, 'complete.json'), JSON.stringify(marker), { flag: 'wx', mode: 0o600 });
    await syncPath(join(staged, 'complete.json'));
    await syncPath(staged);
    // Replaced only when it holds nothing older than what was just taken: no whole backup, or one of the same state.
    const keep = await holdsEarlierState(folder, existing, release, pending);
    await publish(staged, keep ? join(folder, RETRY) : folder, { move, sync });
    if (keep) {
      await rm(join(folder, 'failed.json'), { force: true }).catch(() => {}); // an earlier try's, as when the folder is replaced
      log('start: kept the backup from before this release\'s first migration');
    }
    const sealed = !vault || vaultIsSealed(vaultKey, vault);
    if (!sealed) log('start: the vault file in this backup is not all sealed, so its copy will not be one to restore');
    taken(sealed ? digests && { createdAt: marker.createdAt, ...digests } : undefined);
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
 * or SQL. The release's next backup removes it.
 */
export async function recordStartFailure({ dataPath, release, step, error, facts = null, clock = Date.now }) {
  if (!['backup', 'migrate', 'logins'].includes(step)) throw new Error('Unknown start step');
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
