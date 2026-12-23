// Separate system users for the three programs (ARCHIE_SEPARATE_USERS=on). Root exists once, at the very start of the
// container: it sets the owner and mode of the data disk's vault files, starts each program through drop.js (which gives
// up root before any app code is loaded), and then the launcher gives it up too. Nothing keeps root or a capability.
// If any step cannot be done, nothing starts: a gateway that could read the other programs' keys is worse than no gateway.
import { constants, readFileSync } from 'node:fs';
import { lchown, lstat, mkdir, mkdtemp, open, readdir, readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

/** Fixed users. The gateway faces the internet and gets the least. */
export const USERS = Object.freeze({
  node: { uid: 1000, gid: 1000, groups: [] }, // the image's own user, for a start without separate users
  supervisor: { uid: 10000, gid: 10000, groups: [] },
  gateway: { uid: 10001, gid: 10001, groups: [] },
  web: { uid: 10002, gid: 10020, groups: [] },
  worker: { uid: 10003, gid: 10020, groups: [] },
  // The three programs of the Slack per-bot apps (phase 0 skeleton, deploy/slack-coloc.js): each its own user and its own main group.
  slackReceiver: { uid: 10004, gid: 10004, groups: [] },
  slackSender: { uid: 10005, gid: 10005, groups: [] },
  slackManager: { uid: 10006, gid: 10006, groups: [] },
});
// No program has extra groups: the Archil data disk decides by user and main group only and ignores the rest (probe, Dec 21). Web and
// worker share one main group (app), with their own user ids, so each file's owner and mode still tell them apart; the gateway has its own.
export const GROUPS = Object.freeze({ app: 10020 });
/** The folder web writes and the gateway reads (projection.js), inside a parent that only root may change. */
export const GATEWAY_PUB = 'gateway-pub';
export const isolated = (env) => env.ARCHIE_SEPARATE_USERS === 'on';

const missing = (error) => error?.code === 'ENOENT';
/** A refusal with a fixed word: the day log says the word and nothing else of an error (release.js), and it is all the operator can read. */
const refuse = (code, message, cause) => Object.assign(new Error(message, cause ? { cause } : undefined), { code });
/**
 * Where the bots' own Discord app tokens are: the place the environment names, or beside the vault. Live's environment is from before that
 * name (Dec 21) and an update sends none, so release 2 refused to start there on Dec 23.
 */
export const discordFile = (env) => env.ARCHIE_DISCORD_FILE || (env.ARCHIE_VAULT_FILE ? join(dirname(env.ARCHIE_VAULT_FILE), 'discord-keys.json') : undefined);
/** Opens without following a link at the last step: a link where a file or folder should be is an error, never followed. */
async function openHere(path) {
  try { return await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (error) {
    if (missing(error)) return null;
    if (error?.code === 'ELOOP') throw refuse('DISK_LINK', `refusing to prepare ${path}: it is a link`, error);
    throw error;
  }
}
async function own(path, uid, gid, mode) {
  const handle = await openHere(path);
  if (!handle) return;
  try { await handle.chown(uid, gid); await handle.chmod(mode); } finally { await handle.close(); }
}

/** Everything under path (path too) changes hands, modes stay as they are. Nothing is followed through a link, and each step works on what it has open. What an earlier run as the image's user left (backups, logs) must be reachable by the new owners. */
export async function ownTree(path, uid, gid, mount) {
  const handle = await openHere(path);
  if (!handle) return;
  try { await ownOpen(handle, uid, gid, mount); } finally { await handle.close(); }
}
/** With `mount` (mountOf) only what is on that mount changes: links and anything mounted inside are left alone, and a file with a second name stops the start. */
async function ownOpen(handle, uid, gid, mount) {
  if (mount !== undefined && mountOf(handle.fd) !== mount) return;
  const st = await handle.stat();
  if (mount !== undefined && !st.isDirectory() && st.nlink > 1) throw Object.assign(new Error('a file on the data disk has a second name'), { code: 'EMLINK' });
  await handle.chown(uid, gid);
  if (!st.isDirectory()) return;
  const here = `/proc/self/fd/${handle.fd}`; // the folder as opened: swapping the path for a link afterwards changes nothing
  for (const entry of await readdir(here, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) { if (mount === undefined) await lchown(join(here, entry.name), uid, gid); continue; }
    await ownTree(join(here, entry.name), uid, gid, mount);
  }
}

/** Which mount an open file or folder is on. Not its device number: a folder bound from elsewhere on the same disk shares that. Unknown is an error, never a guess. */
export function mountOf(fd) {
  const id = /^mnt_id:\s*(\d+)$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'))?.[1];
  if (id === undefined) throw Object.assign(new Error('cannot tell which mount a folder is on'), { code: 'ENOTSUP' });
  return id;
}

/** Where the hosting puts archie's data disk (archil.js create). Without separate users, root changes and writes nothing outside it. */
export const DATA_ROOT = '/mnt/archil';

/**
 * A folder root may work in, opened, or null when there is none: the data disk's own folder or one below it, never another place the settings
 * name, nor another mount inside it. Each step from the top is opened inside the one before and never through a link (ELOOP or ENOTDIR).
 * @returns {Promise<{ handle: import('node:fs/promises').FileHandle, mount: string }|null>}   mount: the data disk's (mountOf); the caller closes the handle
 */
export async function openOnDataDisk(path, { root = DATA_ROOT } = {}) {
  if (!path || !isAbsolute(path)) return null;
  const [top, wanted] = [root, path].map((p) => resolve(p).split(sep).filter(Boolean));
  if (top.some((part, i) => part !== wanted[i])) return null;
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  let handle = await open(sep, flags);
  try {
    let mount = mountOf(handle.fd);
    for (const [i, part] of wanted.entries()) {
      const next = await open(`/proc/self/fd/${handle.fd}/${part}`, flags);
      await handle.close();
      handle = next;
      if (i === top.length - 1) mount = mountOf(handle.fd);
    }
    if (mountOf(handle.fd) === mount) return { handle, mount };
    await handle.close();
    return null;
  } catch (error) {
    await handle.close();
    if (missing(error)) return null;
    throw error;
  }
}

/**
 * As root, before anything starts. The data directory is searchable by everyone but changeable only by web and worker (their shared
 * group); the vaults are theirs alone, and the gateway can read neither. The vault code (vault.js) keeps these owners and modes
 * when it writes a new file. The gateway gets only what web publishes for it in ARCHIE_GATEWAY_DIR (root's, never on the data disk).
 * Sets ARCHIE_DISCORD_FILE in `env` when it is missing (discordFile), so web and worker use the file prepared here.
 */
export async function prepare({ env, getuid = () => process.getuid(), runtime = tmpdir() }) {
  if (getuid() !== 0) throw refuse('NOT_ROOT', 'ARCHIE_SEPARATE_USERS is on and the launcher did not start as root: refusing to start');
  const connector = env.ARCHIE_VAULT_FILE;
  const discord = discordFile(env);
  if (!connector) throw refuse('NO_VAULT_FILE', 'separate users need ARCHIE_VAULT_FILE');
  if (dirname(connector) !== dirname(discord)) throw refuse('DISCORD_FILE_ELSEWHERE', 'separate users need ARCHIE_VAULT_FILE and ARCHIE_DISCORD_FILE in one directory');
  if (env.ARCHIE_BACKUP_DIR) throw refuse('BACKUP_DIR', 'separate users do not support ARCHIE_BACKUP_DIR yet');
  const data = dirname(connector);
  // What the image's user left on the disk (backups, failed.json, logs) goes to the worker, who runs the backup and migrations.
  await ownTree(data, USERS.worker.uid, GROUPS.app);
  await own(data, 0, GROUPS.app, 0o771);
  await own(connector, USERS.web.uid, GROUPS.app, 0o640);
  await own(`${connector}.lock`, USERS.web.uid, GROUPS.app, 0o660);
  await own(discord, USERS.web.uid, GROUPS.app, 0o640);
  await own(`${discord}.lock`, USERS.web.uid, GROUPS.app, 0o660);
  env.ARCHIE_DISCORD_FILE = discord;
  await preparePublication(env, runtime);
  if (env.ARCHIE_LOG_DIR) { await ownTree(env.ARCHIE_LOG_DIR, USERS.supervisor.uid, USERS.supervisor.gid); await own(env.ARCHIE_LOG_DIR, USERS.supervisor.uid, USERS.supervisor.gid, 0o700); }
}

/**
 * As root, for a start without separate users: everything on the data disk goes to the image's user, then root is given up. The hosting ran
 * earlier images as root whatever user they named, so their backups, logs and vault are root's and closed to everyone else (live, Dec 22:
 * the start could not write its backup, its log or why it stopped). Only the data disk's folders (openOnDataDisk), and all of them are
 * checked before the first one changes. Links are left alone, modes stay.
 */
export async function dropToImageUser({ env, to = USERS.node, giveUp = drop, openFolder = openOnDataDisk }) {
  const folders = [env.ARCHIE_VAULT_FILE, env.ARCHIE_DISCORD_FILE].filter(Boolean).map((file) => dirname(file));
  const opened = [];
  try {
    for (const folder of new Set([...folders, env.ARCHIE_LOG_DIR, env.ARCHIE_BACKUP_DIR].filter(Boolean))) opened.push(await openFolder(folder));
    for (const found of opened) if (found) await ownOpen(found.handle, to.uid, to.gid, found.mount);
  } finally { for (const found of opened) await found?.handle.close(); }
  await giveUp(to);
}

/**
 * Every folder from the top down to `path` is root's, is a real folder (never a link), and cannot be changed by anyone else: not
 * writable by group or others, unless it has the sticky bit (then only an entry's owner can move or remove it, and ours is root's).
 * A path that fails this is refused, never repaired.
 */
export async function requireTrusted(path) {
  if (!isAbsolute(path)) throw refuse('RUNTIME_FOLDER', 'the runtime folder must be an absolute path');
  const parts = resolve(path).split(sep).filter(Boolean);
  let at = sep;
  for (const part of ['', ...parts]) {
    at = part === '' ? sep : join(at, part);
    const st = await lstat(at);
    if (!st.isDirectory()) throw refuse('RUNTIME_FOLDER_LINK', 'the runtime folder has a link or file on its way');
    if (st.uid !== 0) throw refuse('RUNTIME_FOLDER_OWNER', 'the runtime folder has a folder on its way that is not root\'s');
    if ((st.mode & 0o022) && !(st.mode & 0o1000)) throw refuse('RUNTIME_FOLDER_OPEN', 'the runtime folder has a folder on its way that others can change');
  }
}

/**
 * The gateway's folder and the key for its copy, made fresh at every start, by this one routine: both entrypoints (the image's and the hosted
 * release) reach it before root is given up. The folder's parent is new (a random name made here, root's, 0755, under a checked anchor), so
 * there is nothing at an arbitrary configured path to own or clear; the folder in it is web's, in the gateway's main group, and closed to others.
 * Sets ARCHIE_GATEWAY_DIR (the parent) and ARCHIE_GATEWAY_KEY in `env`, replacing anything there.
 */
async function preparePublication(env, runtime) {
  await requireTrusted(runtime);
  const parent = await mkdtemp(join(runtime, 'archie-gateway-'));
  await own(parent, 0, 0, 0o755);
  const pub = join(parent, GATEWAY_PUB);
  await mkdir(pub, { mode: 0o710 });
  await own(pub, USERS.web.uid, USERS.gateway.gid, 0o710);
  env.ARCHIE_GATEWAY_DIR = parent;
  env.ARCHIE_GATEWAY_KEY = randomBytes(32).toString('base64');
}

/** Give up root for good, then prove it: no way back, no capability left. @param {{uid:number,gid:number,groups:number[]}} to */
export async function drop(to, proc = process) {
  proc.setgroups(to.groups);
  proc.setgid(to.gid);
  proc.setuid(to.uid);
  let back = true;
  try { proc.setuid(0); } catch { back = false; }
  if (back) throw refuse('ROOT_KEPT', 'could not give up root');
  const status = await readFile('/proc/self/status', 'utf8').catch(() => '');
  const caps = (name) => status.match(new RegExp(`^${name}:\\s*([0-9a-f]+)$`, 'm'))?.[1];
  for (const name of ['CapEff', 'CapPrm', 'CapInh']) {
    const v = caps(name);
    if (v === undefined || /[1-9a-f]/.test(v)) throw refuse('CAPABILITIES_KEPT', `capabilities remain after giving up root (${name})`);
  }
  if (proc.getuid() !== to.uid || proc.geteuid() !== to.uid || proc.getgid() !== to.gid || proc.getegid() !== to.gid) throw refuse('USER_NOT_CHANGED', 'user did not change');
}
