// What the launcher says of the backup that its own start took (pre-migration-backup.js), and how the operator reads it.
// The backup lies on the data disk, which archie's programs can write, and restoring runs what a dump says. So a copy counts as this
// start's only by the digests the backup step handed to the launcher, before any program ran, and which the launcher repeats in its own answer.
export const BACKUP_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const DIGEST = /^[a-f0-9]{64}$/;

/** { createdAt, dump, vault }: the time and the digests (vault: null without one); null: the start took none; undefined: nothing valid was said, which never stops a start. */
export function checkTaken(taken) {
  if (taken === null) return null;
  const { createdAt, dump, vault } = taken ?? {};
  if (!BACKUP_TIME.test(createdAt ?? '') || !DIGEST.test(dump ?? '') || !(vault === null || DIGEST.test(vault ?? ''))) return undefined;
  return { createdAt, dump, vault };
}

export const sayTaken = (taken) => (taken ? [taken.createdAt, taken.dump, taken.vault ?? 'none'].join(' ') : 'none');

/** Undefined when nothing, or nothing valid, was said. */
export function readTaken(said) {
  if (said === 'none') return null;
  const [createdAt, dump, vault, ...rest] = String(said ?? '').split(' ');
  return rest.length ? undefined : checkTaken({ createdAt, dump, vault: vault === 'none' ? null : vault });
}
