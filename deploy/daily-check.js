// The read-only look at live before a release (daily-release.js): what runs, which migrations are pending, which old backups the new
// image's start will delete, and the fingerprint of exactly this update. It changes nothing on Archil, in the database or in the record.
import { listMigrations } from '@archie/db';
import { createArchilDeployment, revision } from './archil.js';
import { archiveName } from './archil-maintenance.js';
import { hostingPlan } from './archil-plan.js';
import { FOLDER, PRE_MIGRATION_LIMITS, outdated, takenAt } from './pre-migration-backup.js';
import { ReleaseStop } from './hosting-reason.js';
import { createSwitchLogins } from './switch-logins.js';

// The new backup gets the service's clock, so it is surely the newest only if the others are well in the past.
const CLOCK_SKEW_MS = 10 * 60_000;

/**
 * Which backups the new image's start deletes once it has written its own (pre-migration-backup.js expire), from the listing of the
 * data disk (archil-guard.js listBackupsCommand). Throws when it can't be sure.
 * @returns {{ folder: string, dumps: string[] }[]}  dumps: when each database dump in it was taken
 */
export function backupsToDelete(lines, { takesDump, keep = PRE_MIGRATION_LIMITS.keep, now = Date.now() }) {
  const folders = new Map();
  for (const line of lines) {
    if (line === 'other') continue; // not one of archie's names: the clean-up leaves it
    const [, kind, name, rest] = /^(folder|marker|size) (\S+)(?: (.*))?$/.exec(line) ?? [];
    if (kind === 'folder' && !folders.has(name)) { folders.set(name, {}); continue; }
    const folder = folders.get(name);
    if (!folder || kind === 'folder') throw new ReleaseStop('The list of backups cannot be read');
    if (kind === 'size') { folder.bytes = Number(rest); continue; }
    const [, file, text] = /^(complete\.json|retry\/complete\.json) (.*)$/.exec(rest) ?? [];
    if (!file) throw new ReleaseStop('The list of backups cannot be read');
    let marker = null;
    try { marker = JSON.parse(text); } catch { /* the clean-up takes such a folder for one without a marker */ }
    folder[file === 'complete.json' ? 'marker' : 'retry'] = marker;
  }
  const gone = [];
  const whole = [];
  for (const [name, { marker, retry, bytes }] of folders) {
    if (!name.startsWith('.pending-') && !FOLDER.test(name)) continue;
    if (!marker || !FOLDER.test(name)) { gone.push({ folder: name, dumps: [] }); continue; }
    const at = takenAt(marker, retry);
    if (!at || at > now - CLOCK_SKEW_MS) throw new ReleaseStop('A backup was taken in the last ten minutes, or has no time: check again later');
    const dump = marker.dump === true;
    if (dump && bytes !== marker.dumpBytes) throw new ReleaseStop(`Backup ${name} is not whole`);
    whole.push({ name, dump, at, dumps: [marker, retry].filter((m) => m?.dump === true).map((m) => m.createdAt) });
  }
  // Two of the same time go in the order that the disk lists them.
  if (new Set(whole.map(({ dump, at }) => `${dump} ${at}`)).size !== whole.length) throw new ReleaseStop('Two backups have the same time');
  const old = outdated([...whole, { name: 'new', dump: takesDump, at: Infinity }], keep);
  return [...gone, ...old.map(({ name, dumps }) => ({ folder: name, dumps }))]
    .sort((a, b) => a.folder.localeCompare(b.folder));
}

const missing = (error) => { if (error?.status === 404) return null; throw error; };

/**
 * @param {object} context      what runHostingOperation gives a read-only action: { guard, record, cfg, state }
 * @param {object} options
 * @param {string} options.from        the image that must be live now, as the release was prepared for
 * @param {string} options.commit      the release commit (the checkout's)
 * @param {string} options.recordFile
 * @returns {Promise<object>} what is live and what the update will do. Throws, with a sentence that can be shown, when it should not go out.
 */
export async function checkLive({ guard, record, cfg, state }, { from, commit, recordFile, fetchHealth = fetch, now = Date.now,
  logins = createSwitchLogins(), migrations = listMigrations, checkImage }) {
  const resources = guard.deployment;
  const unfinished = ['pending', 'replacementImage', 'loginSwitch', 'secretsChange'].filter((name) => state[name]);
  if (unfinished.length || !state.configured) throw new ReleaseStop('An earlier operation on live is not finished: finish that first');
  if (state.source !== from) throw new ReleaseStop('Live runs another image than this release was prepared for: prepare it again');
  if (cfg.source === state.source) throw new ReleaseStop('This image is live already');
  // What update would refuse only after the go.
  if (cfg.releaseRevision < state.settingsRevision || (cfg.releaseRevision === state.settingsRevision && cfg.releaseSettings !== state.settingsDigest)) {
    throw new ReleaseStop('The release settings changed without a higher revision');
  }
  await checkImage(cfg, state);

  const live = await createArchilDeployment({ resources, record, region: cfg.region }).status();
  if (!['running', 'paused'].includes(live.serviceStatus) || live.runsRecorded !== true) throw new ReleaseStop('The service does not run what the record says');
  const release = revision(state.image, 'app');
  const health = await fetchHealth(`${live.origin.replace(/\/$/, '')}/healthz`, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(30_000) });
  if (!health.ok || (await health.json()).ok !== true || health.headers.get('x-archie-release') !== release) throw new ReleaseStop('Live is not healthy, or another release answers');

  const { connectionString } = await resources.getDatabase('database', state.database);
  const applied = await logins.applied({ databaseUrl: connectionString });
  const known = (await migrations()).map(({ version }) => version);
  if (!applied.length || applied.some((version) => !known.includes(version))) throw new ReleaseStop('The database has migrations that this release does not know');
  const pending = known.filter((version) => !applied.includes(version));

  const deletes = backupsToDelete(await resources.listOwnBackups(state.data), { takesDump: pending.length > 0, now: now() });
  const backups = await resources.getDisk('backups', state.backups);
  for (const one of deletes) {
    const copies = await Promise.all(one.dumps.map((at) => backups.getObject(`${archiveName(at)}/complete.json`).catch(missing)));
    one.copied = copies.every((copy) => copy !== null);
  }
  // copy-backups writes down in the record what it copied, and then the update's fingerprint is another one.
  const uncopied = (state.ownBackups ?? []).some(({ settled }) => !settled);
  if (uncopied && deletes.some(({ copied }) => !copied)) throw new ReleaseStop('A backup that this release deletes has no copy yet: finish that release with copy-backups, under a go of its own, then prepare again');

  const plan = (action) => hostingPlan({ action, cfg, state, recordFile, revision: commit });
  const update = plan('update');
  if (JSON.stringify(update).includes('ONLY IF THE NEW IMAGE')) throw new ReleaseStop('A failed update could leave archie down (see fallback in the plan): this is not a daily release');
  return {
    commit, source: cfg.source, from, liveImage: state.image, liveRelease: release, sandboxImage: update.sandboxImage,
    applied: applied.length, lastApplied: applied.at(-1), pending, deletes, uncopied,
    updateFingerprint: update.fingerprint, copyFingerprint: plan('copy-backups').fingerprint,
  };
}
