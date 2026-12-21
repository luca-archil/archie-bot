// Separate system users for the three programs (ARCHIE_SEPARATE_USERS=on). Root exists once, at the very start of the
// container: it sets the owner and mode of the data disk's vault files, starts each program through drop.js (which gives
// up root before any app code is loaded), and then the launcher gives it up too. Nothing keeps root or a capability.
// If any step cannot be done, nothing starts: a gateway that could read the other programs' keys is worse than no gateway.
import { constants } from 'node:fs';
import { lchown, mkdir, open, readdir, readFile, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';

/** Fixed users. The gateway faces the internet and gets the least. */
export const USERS = Object.freeze({
  node: { uid: 1000, gid: 1000, groups: [] }, // the image's own user, for a start without separate users
  supervisor: { uid: 10000, gid: 10000, groups: [] },
  gateway: { uid: 10001, gid: 10001, groups: [] },
  web: { uid: 10002, gid: 10020, groups: [] },
  worker: { uid: 10003, gid: 10020, groups: [] },
});
// No program has extra groups: the Archil data disk decides by user and main group only and ignores the rest (probe, Dec 21). Web and
// worker share one main group (app), with their own user ids, so each file's owner and mode still tell them apart; the gateway has its own.
export const GROUPS = Object.freeze({ app: 10020 });
/** The folder web writes and the gateway reads (projection.js), inside a parent that only root may change. */
export const GATEWAY_PUB = 'gateway-pub';
export const isolated = (env) => env.ARCHIE_SEPARATE_USERS === 'on';

const missing = (error) => error?.code === 'ENOENT';
/** Opens without following a link at the last step: a link where a file or folder should be is an error, never followed. */
async function openHere(path) {
  try { return await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (error) {
    if (missing(error)) return null;
    if (error?.code === 'ELOOP') throw new Error(`refusing to prepare ${path}: it is a link`, { cause: error });
    throw error;
  }
}
async function own(path, uid, gid, mode) {
  const handle = await openHere(path);
  if (!handle) return;
  try { await handle.chown(uid, gid); await handle.chmod(mode); } finally { await handle.close(); }
}

/** Everything under path (path too) changes hands, modes stay as they are. Nothing is followed through a link, and each step works on what it has open. What an earlier run as the image's user left (backups, logs) must be reachable by the new owners. */
export async function ownTree(path, uid, gid) {
  const handle = await openHere(path);
  if (!handle) return;
  try {
    await handle.chown(uid, gid);
    if (!(await handle.stat()).isDirectory()) return;
    const here = `/proc/self/fd/${handle.fd}`; // the folder as opened: swapping the path for a link afterwards changes nothing
    for (const entry of await readdir(here, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) { await lchown(join(here, entry.name), uid, gid); continue; }
      await ownTree(join(here, entry.name), uid, gid);
    }
  } finally { await handle.close(); }
}

/**
 * As root, before anything starts. The data directory is searchable by everyone but changeable only by web and worker (their shared
 * group); the vaults are theirs alone, and the gateway can read neither. The vault code (vault.js) keeps these owners and modes
 * when it writes a new file. The gateway gets only what web publishes for it in ARCHIE_GATEWAY_DIR (root's, never on the data disk).
 */
export async function prepare({ env, getuid = () => process.getuid() }) {
  if (getuid() !== 0) throw new Error('ARCHIE_SEPARATE_USERS is on and the launcher did not start as root: refusing to start');
  const connector = env.ARCHIE_VAULT_FILE;
  const discord = env.ARCHIE_DISCORD_FILE;
  if (!connector || !discord || dirname(connector) !== dirname(discord)) throw new Error('separate users need ARCHIE_VAULT_FILE and ARCHIE_DISCORD_FILE in one directory');
  if (env.ARCHIE_BACKUP_DIR) throw new Error('separate users do not support ARCHIE_BACKUP_DIR yet');
  const data = dirname(connector);
  // What the image's user left on the disk (backups, failed.json, logs) goes to the worker, who runs the backup and migrations.
  await ownTree(data, USERS.worker.uid, GROUPS.app);
  await own(data, 0, GROUPS.app, 0o771);
  await own(connector, USERS.web.uid, GROUPS.app, 0o640);
  await own(`${connector}.lock`, USERS.web.uid, GROUPS.app, 0o660);
  await own(discord, USERS.web.uid, GROUPS.app, 0o640);
  await own(`${discord}.lock`, USERS.web.uid, GROUPS.app, 0o660);
  if (env.ARCHIE_GATEWAY_DIR) await preparePublication(env.ARCHIE_GATEWAY_DIR, data);
  if (env.ARCHIE_LOG_DIR) { await ownTree(env.ARCHIE_LOG_DIR, USERS.supervisor.uid, USERS.supervisor.gid); await own(env.ARCHIE_LOG_DIR, USERS.supervisor.uid, USERS.supervisor.gid, 0o700); }
}

/** The parent is root's and can be searched; the folder in it is web's, with the gateway's main group, and closed to everyone else. A copy left by an earlier start goes. */
async function preparePublication(parent, data) {
  if (!isAbsolute(parent)) throw new Error('ARCHIE_GATEWAY_DIR must be an absolute path');
  const inside = relative(data, parent);
  if (inside === '' || (!inside.startsWith('..') && !isAbsolute(inside))) throw new Error('ARCHIE_GATEWAY_DIR must not be inside the data directory: web and worker can change that');
  await mkdir(parent, { recursive: true, mode: 0o755 });
  await own(parent, 0, 0, 0o755);
  const pub = join(parent, GATEWAY_PUB);
  await rm(pub, { recursive: true, force: true });
  await mkdir(pub, { mode: 0o710 });
  await own(pub, USERS.web.uid, USERS.gateway.gid, 0o710);
}

/** Give up root for good, then prove it: no way back, no capability left. @param {{uid:number,gid:number,groups:number[]}} to */
export async function drop(to, proc = process) {
  proc.setgroups(to.groups);
  proc.setgid(to.gid);
  proc.setuid(to.uid);
  let back = true;
  try { proc.setuid(0); } catch { back = false; }
  if (back) throw new Error('could not give up root');
  const status = await readFile('/proc/self/status', 'utf8').catch(() => '');
  const caps = (name) => status.match(new RegExp(`^${name}:\\s*([0-9a-f]+)$`, 'm'))?.[1];
  for (const name of ['CapEff', 'CapPrm', 'CapInh']) {
    const v = caps(name);
    if (v === undefined || /[1-9a-f]/.test(v)) throw new Error(`capabilities remain after giving up root (${name})`);
  }
  if (proc.getuid() !== to.uid || proc.geteuid() !== to.uid || proc.getgid() !== to.gid || proc.getegid() !== to.gid) throw new Error('user did not change');
}
