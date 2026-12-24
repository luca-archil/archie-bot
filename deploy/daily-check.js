// The read-only look at live before a release (daily-release.js): what runs, which migrations are pending, which old backups the new
// image's start will delete, and the fingerprint of exactly this update. It changes nothing on Archil, in the database or in the record.
import { createHash } from 'node:crypto';
import { listMigrations } from '@archie/db';
import { createArchilDeployment, revision } from './archil.js';
import { archiveName, createMaintenance, isBackupTime } from './archil-maintenance.js';
import { backupKeyOf, hostingPlan } from './archil-plan.js';
import { FOLDER, PRE_MIGRATION_LIMITS, outdated, takenAt } from './pre-migration-backup.js';
import { ReleaseStop } from './hosting-reason.js';
import { createSwitchLogins } from './switch-logins.js';

// The new backup gets the service's clock, so it is surely the newest only if the others are well in the past.
const CLOCK_SKEW_MS = 10 * 60_000;

const missing = (error) => { if (error?.status === 404) return null; throw error; };
const LEFTOVER = 'needs a clean-up of its own first, with its two sign-offs';

/**
 * Which backups the new image's start deletes once it has written its own (pre-migration-backup.js expire). Throws when it can't be sure,
 * and when something would go that nobody could tell what it is: a dump or a vault without a whole marker, or what a cut-off start left aside.
 * @param {string[]} lines  the names on the data disk (archil-guard.js listBackupsCommand)
 * @param {object} options
 * @param {{ getObject(key: string): Promise<Uint8Array> }} options.own  reads those backups (archil-guard.js getOwnBackups)
 * @returns {Promise<{ folder: string, backups: { at: string, path: string, vault: boolean, bytes: number }[] }[]>}
 */
export async function backupsToDelete(lines, { own, takesDump, keep = PRE_MIGRATION_LIMITS.keep, now = Date.now() }) {
  const folders = new Map();
  for (const line of lines) {
    if (line === 'other') continue; // not one of archie's names: the start leaves it
    const [, kind, name, entry] = /^(folder|notfolder|has) (\S+)(?: (\S+))?$/.exec(line) ?? [];
    // Finished or undone by the start before anything else, which can delete the only copy of an old backup (settle).
    if (name?.startsWith('.replaced-')) throw new ReleaseStop(`A start that was cut off left ${name} on live: it ${LEFTOVER}`);
    if (kind === 'notfolder') continue; // the clean-up leaves it
    if (kind === 'folder' && !folders.has(name)) folders.set(name, new Set());
    else if (kind === 'has' && entry && folders.has(name)) folders.get(name).add(entry);
    else throw new ReleaseStop('The list of backups cannot be read');
  }
  const markerOf = async (path) => {
    const bytes = await own.getObject(`backups/${path}/complete.json`).catch(missing);
    try { return bytes && JSON.parse(Buffer.from(bytes).toString('utf8')); } catch { return null; } // for the clean-up it has none then, too
  };
  const gone = [];
  const whole = [];
  for (const [name, has] of folders) {
    if (!name.startsWith('.pending-') && !FOLDER.test(name)) continue;
    const marker = FOLDER.test(name) && has.has('complete.json') ? await markerOf(name) : null;
    const retry = marker && has.has('retry/complete.json') ? await markerOf(`${name}/retry`) : null;
    const unclear = [...has].some((entry) => entry.endsWith('unknown'))
      || [['', marker], ['retry/', retry]].some(([at, one]) => (one?.dump === true) !== has.has(`${at}database.dump`) || (one?.dump === true && one.vault === true) !== has.has(`${at}vault.json`));
    if (!marker) { gone.push({ name, unclear, backups: [] }); continue; }
    const at = takenAt(marker, retry);
    if (!at || at > now - CLOCK_SKEW_MS) throw new ReleaseStop('A backup was taken in the last ten minutes, or has no time: check again later');
    const backups = [[name, marker], [`${name}/retry`, retry]].filter(([, one]) => one?.dump === true)
      .map(([path, one]) => ({ at: one.createdAt, path, vault: one.vault === true, bytes: one.dumpBytes }));
    whole.push({ name, dump: marker.dump === true, at, unclear, backups });
  }
  // Two of the same time go in the order that the disk lists them.
  if (new Set(whole.map(({ dump, at }) => `${dump} ${at}`)).size !== whole.length) throw new ReleaseStop('Two backups have the same time');
  const all = [...gone, ...outdated([...whole, { name: 'new', dump: takesDump, at: Infinity }], keep)].sort((a, b) => a.name.localeCompare(b.name));
  const unclear = all.find((one) => one.unclear);
  if (unclear) throw new ReleaseStop(`The start would delete ${unclear.name}, which is not a whole backup of archie's: it ${LEFTOVER}`);
  return all.map(({ name, backups }) => ({ folder: name, backups }));
}

/** What a backup to be deleted holds, by digest, and whether the backups disk has these very bytes: the copy is opened and compared. */
async function withCopy({ at, path, vault, bytes }, { own, backups, maintenance }) {
  if (!isBackupTime(at)) throw new ReleaseStop(`Backup ${path} has no time that archie writes`);
  const digest = async (file) => { const data = await own.getObject(`backups/${path}/${file}`); return { size: data.length, sha256: createHash('sha256').update(data).digest('hex') }; };
  const dump = await digest('database.dump');
  if (dump.size !== bytes) throw new ReleaseStop(`Backup ${path} is not whole`);
  const original = { at, dump: dump.sha256, vault: vault ? (await digest('vault.json')).sha256 : null };
  if (await backups.getObject(`${archiveName(at)}/complete.json`).catch(missing) === null) return { ...original, copied: false, restorable: null };
  let copy;
  try { copy = await maintenance.checkCopy({ backups, expected: { createdAt: at, dump: original.dump, vault: original.vault } }); } catch (error) {
    throw new ReleaseStop(`The copy of backup ${path} does not open, or is not the same`, { cause: error });
  }
  return { ...original, copied: true, restorable: copy.restorable };
}

/**
 * @param {object} context      what runHostingOperation gives a read-only action: { guard, record, cfg, state }
 * @param {object} options
 * @param {string} options.from        the image that must be live now, as the release was prepared for
 * @param {string} options.commit      the release commit (the checkout's)
 * @param {string} options.recordFile
 * @returns {Promise<object>} what is live and what the update will do. Throws, with a sentence that can be shown, when it should not go out.
 */
export async function checkLive({ guard, record, cfg, state }, { from, commit, recordFile, fetchHealth = fetch, now = Date.now,
  logins = createSwitchLogins(), migrations = listMigrations,
  maintenance = createMaintenance({ backupKey: backupKeyOf(cfg), vaultKey: cfg.env?.ARCHIE_VAULT_KEY }), checkImage }) {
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

  const own = await resources.getOwnBackups(state.data);
  const backups = await resources.getDisk('backups', state.backups);
  const deletes = [];
  for (const { folder, backups: held } of await backupsToDelete(await resources.listOwnBackups(state.data), { own, takesDump: pending.length > 0, now: now() })) {
    const each = [];
    for (const one of held) each.push(await withCopy(one, { own, backups, maintenance }));
    deletes.push({ folder, backups: each });
  }
  // copy-backups writes down in the record what it copied, and then the update's fingerprint is another one.
  const uncopied = (state.ownBackups ?? []).some(({ settled }) => !settled);
  if (uncopied && deletes.some((one) => one.backups.some(({ copied }) => !copied))) throw new ReleaseStop('A backup that this release deletes has no copy yet: finish that release with copy-backups, under a go of its own, then prepare again');

  const plan = (action) => hostingPlan({ action, cfg, state, recordFile, revision: commit });
  const update = plan('update');
  if (JSON.stringify(update).includes('ONLY IF THE NEW IMAGE')) throw new ReleaseStop('A failed update could leave archie down (see fallback in the plan): this is not a daily release');
  return {
    commit, source: cfg.source, from, liveImage: state.image, liveRelease: release, sandboxImage: update.sandboxImage,
    applied: applied.length, lastApplied: applied.at(-1), pending, deletes, uncopied,
    updateFingerprint: update.fingerprint, copyFingerprint: plan('copy-backups').fingerprint,
  };
}
