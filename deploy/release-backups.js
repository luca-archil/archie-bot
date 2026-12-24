// The database backups that releases made, and how long they stay. Luca, Dec 24: archie may delete those older than 7 days by itself, without
// two sign-offs, always keeping the newest one. Everything else that is deleted keeps the two sign-offs.
import { refusal } from './hosting-reason.js';
import { preMigrationFolder } from './pre-migration-backup.js';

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

/**
 * Deletes the backups of releases that are too old, on both disks, once an update is recorded and its own backup copied. The data disk's
 * marks and times are the word of archie's programs, so what counts is the newest copy on the backups disk that opens and that restore takes:
 * without one nothing is deleted, and only what is older than it ever is. What an update recorded and nobody has seen copied stays too, and
 * so does a copy that does not prove that a release made it.
 * forget: told the copies that go, before they do, so that copy-backups does not miss them later.
 * @returns {Promise<{ deleted: { data: string[], backups: string[] }, problems: Error[] }>}
 */
export async function expireReleaseBackups({ resources, maintenance, backups, state, liveFolder, now, forget }) {
  const result = { deleted: { data: [], backups: [] }, problems: [] };
  const attempt = async (run) => { try { return await run(); } catch (error) { result.problems.push(refusal('BACKUP_EXPIRE', error)); } };
  await attempt(async () => {
    const aged = async (slot, live) => withAge(await resources.listReleaseBackups(slot, state[slot]), { now, liveFolder: live });
    const [onData, copies] = [await aged('data', liveFolder), await aged('backups')];
    const old = [...onData, ...copies].filter(({ overdue }) => overdue);
    if (!old.length) return;
    const keep = await maintenance.newestRestorable({ backups, copies: copies.toReversed() });
    if (!keep) throw new Error('No copy that restore takes: nothing is deleted');
    const missing = (state.ownBackups ?? []).filter(({ settled }) => !settled);
    const data = onData.filter(({ name, at, overdue }) => overdue && at <= keep.at && !missing.some(({ release }) => preMigrationFolder(release) === name));
    const gone = [];
    for (const { name, at, overdue } of copies) {
      if (overdue && at < keep.at && !missing.some(({ createdAt }) => Date.parse(createdAt) === at) && await maintenance.isReleaseCopy({ backups, backup: name })) gone.push(name);
    }
    const drop = async (slot, names) => {
      if (!names.length) return;
      await resources.dropReleaseBackups(slot, state[slot], names);
      result.deleted[slot] = names;
    };
    await attempt(() => drop('data', data.slice(0, AT_ONCE).map(({ name }) => name)));
    await attempt(async () => {
      const names = gone.slice(0, AT_ONCE);
      if (names.length) await forget(names);
      await drop('backups', names);
    });
  });
  return result;
}
