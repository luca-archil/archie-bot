import { constants, createWriteStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, open, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { postgresTool } from './pg-tools.js';

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const NIGHT = 3 * HOUR; // 03:00 UTC
const ARCHIVE = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/;
const midnight = (time) => Math.floor(time / DAY) * DAY;
const archiveName = (time) => new Date(time).toISOString().replace(/[:.]/g, '-');

async function syncPath(path) {
  const handle = await open(path, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

async function completed(folder) {
  try { return (await stat(join(folder, 'complete.json'))).isFile(); }
  catch (err) { if (err.code === 'ENOENT') return false; throw err; }
}

async function expire(directory, now) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const folder = join(directory, entry.name);
    if (/^\.pending-[a-zA-Z0-9]{6}$/.test(entry.name)) {
      // A crash can leave a staged copy. An active dump has a shorter deadline.
      const entryStat = await stat(folder).catch((error) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (entryStat && entryStat.mtimeMs < now - 7 * DAY) await rm(folder, { recursive: true, force: true });
      continue;
    }
    const name = ARCHIVE.exec(entry.name);
    if (!name) continue;
    const [, day, hour, minute, second, ms] = name;
    const created = Date.parse(`${day}T${hour}:${minute}:${second}.${ms}Z`);
    if (created >= now - 7 * DAY || !Number.isFinite(created)) continue;
    if (await completed(folder)) await rm(folder, { recursive: true, force: true });
  }
}

function saveDatabase(databaseUrl, destination, signal) {
  return postgresTool('pg_dump', ['--format=custom', '--no-password'], databaseUrl, {
    output: createWriteStream(destination, { flags: 'wx', mode: 0o600 }), signal,
  });
}

export async function nightlyBackup({ directory, databaseUrl, vaultPath, clock = Date.now, saveDump = saveDatabase, signal }) {
  const now = clock();
  // If the service started before 03:00, catch up the previous night's backup.
  const scheduled = midnight(now) + NIGHT;
  const destination = join(directory, archiveName(now >= scheduled ? scheduled : scheduled - DAY));
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await expire(directory, now);
  if (await completed(destination)) return;
  const staged = await mkdtemp(join(directory, '.pending-'));
  try {
    const dump = join(staged, 'database.dump');
    await saveDump(databaseUrl, dump, signal);
    await syncPath(dump);
    let vault = false;
    if (vaultPath) {
      const snapshot = join(staged, 'vault.json');
      try {
        await copyFile(vaultPath, snapshot, constants.COPYFILE_EXCL);
        await syncPath(snapshot);
        vault = true;
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
    }
    const marker = join(staged, 'complete.json');
    await writeFile(marker, JSON.stringify({ vault }), { flag: 'wx', mode: 0o600 });
    await syncPath(marker);
    await syncPath(staged);
    signal?.throwIfAborted();
    try { await rename(staged, destination); }
    catch (err) {
      if (!['EEXIST', 'ENOTEMPTY'].includes(err.code) || !await completed(destination)) throw err;
    }
    await syncPath(directory);
  } finally { await rm(staged, { recursive: true, force: true }); }
}

export function startBackups({ log, ...options }) {
  const controller = new AbortController();
  let timer;
  let active;
  function run() {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30 * 60 * 1000)]);
    active = nightlyBackup({ ...options, signal }).catch(() => {
      if (!controller.signal.aborted) log('backup: nightly backup failed');
    }).finally(() => {
      if (controller.signal.aborted) return;
      // Check hourly. An outage retries within an hour and a completed day is skipped.
      timer = setTimeout(run, HOUR);
      timer.unref();
    });
  }
  run();
  return () => {
    clearTimeout(timer);
    controller.abort();
    return active;
  };
}
