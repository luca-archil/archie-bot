// The database backups that releases made, and how long they stay. Luca, Dec 24: archie may delete those older than 7 days by itself, without
// two sign-offs, always keeping the newest one. Everything else that is deleted keeps the two sign-offs.
import { refusal } from './hosting-reason.js';
import { BACKUPS_FOLDER, preMigrationFolder } from './pre-migration-backup.js';

// What we tell people who delete their account (apps/web/public/index.html, "What stays").
export const BACKUP_DAYS = 7;
const AT_ONCE = 100; // names in one command; the next update takes the rest

/**
 * The backups on one disk, oldest first, each with whether it is too old: every dump in it older than BACKUP_DAYS, and not the newest whole
 * one (or, with none whole, the newest). liveFolder, on the data disk only: the live release's, whose marker the next release looks for. A
 * copy of the live release's on the backups disk has no such use, and goes by age like the others.
 */
export function withAge(backups, { now, liveFolder }) {
  const sorted = backups.toSorted((a, b) => a.at - b.at);
  const newest = sorted.findLast(({ whole }) => whole) ?? sorted.at(-1);
  return sorted.map((one) => ({ ...one, overdue: now - one.at > BACKUP_DAYS * 86_400_000 && one !== newest && one.name !== liveFolder }));
}

/** Where a folder on the data disk goes right before it is deleted: a name that a cut-off start uses too, so prepare names what is left of it. */
export const asideName = (name) => `.pending-${name.slice(-6)}`;

/**
 * Deletes the backups of releases that are too old, on both disks, once an update is recorded and its own backup copied. Only the backups
 * disk is the operator's alone, so its sealed copies decide:
 * - The newest copy of a release's backup that opens and that restore takes stays, and so does all that is newer. Without one nothing goes.
 * - A folder on the data disk goes only when each backup in it has a sealed copy that is too old itself. What has none, such as the leftover
 *   of a start that was cut off, is for a clean-up with two sign-offs.
 * - A copy goes only when it says, under the backup key, that a release made it, and after that release's folder: it is the folder's proof.
 * What an update recorded and nobody has seen copied stays too.
 * marking: told the copies that are about to go. reconcile: told, after that, the names of all copies that are there.
 * @returns {Promise<{ deleted: { data: string[], backups: string[] }, problems: Error[] }>}
 */
export async function expireReleaseBackups({ resources, maintenance, from, backups, state, liveFolder, now, marking, reconcile }) {
  const result = { deleted: { data: [], backups: [] }, problems: [] };
  const attempt = async (run) => { try { return await run(); } catch (error) { result.problems.push(refusal('BACKUP_EXPIRE', error)); } };
  const list = (slot) => resources.listReleaseBackups(slot, state[slot]);
  // Whatever the answer was, the disk says what is gone.
  const drop = async (slot, all) => {
    const some = all.slice(0, AT_ONCE);
    if (some.length) await attempt(() => resources.dropReleaseBackups(slot, state[slot], some.map(({ name, at }) => ({ name, at }))));
    const left = new Set((await list(slot)).map(({ name }) => name));
    result.deleted[slot] = some.map(({ name }) => name).filter((name) => !left.has(name) && !(slot === 'data' && left.has(asideName(name))));
    return left;
  };
  await attempt(async () => {
    const onData = withAge(await list('data'), { now, liveFolder });
    const copies = withAge(await list('backups'), { now });
    if (![...onData, ...copies].some(({ overdue }) => overdue)) return;
    const keep = await maintenance.newestRestorable({ backups, copies: copies.toReversed() });
    if (!keep) throw new Error('No copy of a release\'s backup that restore takes: nothing is deleted');
    const missing = (state.ownBackups ?? []).filter(({ settled }) => !settled);
    const old = [];
    for (const copy of copies.filter(({ at }) => at < keep.at && now - at > BACKUP_DAYS * 86_400_000)) {
      const release = await maintenance.releaseOf({ backups, backup: copy.name });
      if (release && !missing.some((one) => one.release === release)) old.push({ ...copy, folder: preMigrationFolder(release), release });
    }
    const proven = async ({ name }) => {
      const releases = old.filter(({ folder }) => folder === name);
      if (!releases.length) return false;
      let found = 0;
      for (const part of ['', '/retry']) {
        const bytes = await from.getObject(`${BACKUPS_FOLDER}/${name}${part}/complete.json`).catch((error) => { if (error?.status === 404) return null; throw error; });
        if (!bytes) continue;
        let marker;
        try { marker = JSON.parse(Buffer.from(bytes)); } catch { return false; }
        if (!releases.some(({ release, at }) => marker?.release === release && Date.parse(marker.createdAt) === at)) return false;
        found += 1;
      }
      return found > 0;
    };
    const data = [];
    for (const one of onData.filter(({ overdue, whole, at }) => overdue && whole && at <= keep.at)) if (await proven(one)) data.push(one);
    const left = await drop('data', data);
    const gone = old.filter(({ overdue, folder }) => overdue && !left.has(folder));
    if (!gone.length) return;
    await marking(gone.slice(0, AT_ONCE).map(({ name }) => name));
    await reconcile(await drop('backups', gone));
  });
  return result;
}
