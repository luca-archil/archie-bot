// What the launcher says of the backup that its own start took (pre-migration-backup.js), and how the operator reads it.
// The backup lies on the data disk, which archie's programs can write, and restoring runs what a dump says. So a copy counts as this
// start's only by the digests the backup step handed to the launcher, before any program ran, and which the launcher repeats in its own answer.
import { createDecipheriv } from 'node:crypto';

export const BACKUP_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const DIGEST = /^[a-f0-9]{64}$/;

/**
 * Whether a vault file holds nothing but values sealed with this key (apps/web/src/vault.js), written the way the vault writes them. A restore
 * sends the vault file on through an exec command, and the operator has no key to look with: so the start looks, and vouches only then.
 */
export function vaultIsSealed(key, vault) {
  try {
    const text = Buffer.from(vault).toString('utf8');
    const all = JSON.parse(text);
    // The very text the vault writes: no second entry of a name, nothing between the entries.
    if (!all || typeof all !== 'object' || Array.isArray(all) || JSON.stringify(all) !== text) return false;
    const secret = Buffer.from(key, 'base64');
    return Object.entries(all).every(([name, value]) => {
      const bytes = Buffer.from(value, 'base64');
      if (typeof value !== 'string' || bytes.length < 28 || bytes.toString('base64') !== value) return false;
      const open = createDecipheriv('aes-256-gcm', secret, bytes.subarray(0, 12)).setAAD(Buffer.from(name)).setAuthTag(bytes.subarray(-16));
      open.update(bytes.subarray(12, -16));
      open.final();
      return true;
    });
  } catch { return false; }
}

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
