// The read-only look at live before a release (daily-release.js): what runs, which migrations are pending, that nothing would be
// deleted, and the fingerprint of exactly this update. It changes nothing on Archil, in the database or in the record.
import { listMigrations } from '@archie/db';
import { createArchilDeployment, revision } from './archil.js';
import { hostingPlan } from './archil-plan.js';
import { preMigrationFolder, preMigrationMarkerKey } from './pre-migration-backup.js';
import { ReleaseStop } from './hosting-reason.js';
import { createSwitchLogins } from './switch-logins.js';

// What we tell people who delete their account (apps/web/public/index.html, "What stays").
export const BACKUP_DAYS = 7;

/**
 * The backups on one disk, oldest first, each with whether a clean-up should remove it: every dump in it older than BACKUP_DAYS, and not the
 * newest whole one (or, with none whole, the newest). liveFolder, on the data disk only: the live release's, whose marker the next release
 * looks for. A copy of the live release's on the backups disk has no such use, and goes by age like the others.
 */
export function withAge(backups, { now, liveFolder }) {
  const sorted = backups.toSorted((a, b) => a.at - b.at);
  const newest = sorted.findLast(({ whole }) => whole) ?? sorted.at(-1);
  return sorted.map((one) => ({ ...one, overdue: now - one.at > BACKUP_DAYS * 86_400_000 && one !== newest && one.name !== liveFolder }));
}

/**
 * @param {object} context      what runHostingOperation gives a read-only action: { guard, record, cfg, state }
 * @param {object} options
 * @param {string} options.from        the image that must be live now, as the release was prepared for
 * @param {string} options.commit      the release commit (the checkout's)
 * @param {string} options.recordFile
 * @returns {Promise<object>} what is live and what the update will do. Throws, with a sentence that can be shown, when it should not go out.
 */
export async function checkLive({ guard, record, cfg, state }, { from, commit, recordFile, fetchHealth = fetch,
  logins = createSwitchLogins(), migrations = listMigrations, checkImage, now = Date.now }) {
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

  // A release deletes nothing: a clean-up has two sign-offs of its own. The start keeps old backups (pre-migration-backup.js), but it first
  // finishes or undoes what a cut-off start left, which can delete an old one.
  if (await resources.backupLeftAside(state.data)) throw new ReleaseStop('A start that was cut off left a backup aside on live, and the next start could delete it: that needs a clean-up of its own first, with its two sign-offs');
  // If the update fails, the live image starts again. One from before starts kept old backups deletes some, unless it finds its own marker.
  const data = await resources.getDisk('data', state.data);
  const marker = await data.getObject(preMigrationMarkerKey(release)).catch((error) => { if (error?.status === 404) return null; throw error; });
  let marked = null;
  try { marked = JSON.parse(Buffer.from(marker ?? '').toString('utf8'))?.release; } catch { /* none that can be read */ }
  if (marked !== release) throw new ReleaseStop('The live release has no backup marker of its own, so going back to it could delete old backups');

  // Only to tell the runner: a list that can't be read stops no release.
  const list = (slot, liveFolder) => resources.listReleaseBackups(slot, state[slot]).then((found) => withAge(found, { now: now(), liveFolder })).catch(() => null);
  const [onData, onBackups] = await Promise.all([list('data', preMigrationFolder(release)), list('backups')]);

  const update = hostingPlan({ action: 'update', cfg, state, recordFile, revision: commit });
  if (JSON.stringify(update).includes('ONLY IF THE NEW IMAGE')) throw new ReleaseStop('A failed update could leave archie down (see fallback in the plan): this is not a daily release');
  return {
    commit, source: cfg.source, from, liveImage: state.image, liveRelease: release, sandboxImage: update.sandboxImage,
    applied: applied.length, lastApplied: applied.at(-1), pending, uncopied: (state.ownBackups ?? []).some(({ settled }) => !settled),
    updateFingerprint: update.fingerprint, releaseBackups: { data: onData, backups: onBackups },
  };
}
