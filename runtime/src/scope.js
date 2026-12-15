// The only part of the filesystem a bot can touch. The model sees fixed virtual paths
// (/mnt/archil/bot, /mnt/archil/user) that map to real directories: the disks mounted in the bot's
// sandbox, or temp folders in tests and local runs.
//
// Two layers keep access inside a disk:
//
// 1. The boundary is a mount. In the default (deployed) mode each root must be the top of its own
//    mount of a whole filesystem: an Archil disk, whose mountinfo root is "/". This is checked on the
//    opened root handle's mount ID, not on its pathname. Then nothing outside the disk can be reached
//    by a rename or a hard link, since rename(2) and link(2) don't cross mounts. Every folder and file
//    opened must be on the root's own mount (compared by mount ID from /proc/self/fdinfo, not st_dev),
//    so any mount nested inside a disk is refused, including a bind mount of the same filesystem.
//    Local runs on ordinary folders must opt out (allowSharedFilesystem). That mode is for trusted dev
//    machines: another writer could still move an open folder out of the tree.
//
// 2. Nothing is checked and then used by name. Each root is opened once. Every path is walked one
//    component at a time from that pinned handle, through /proc/self/fd/<dirfd>/<name> (Node has no
//    openat()), with O_NOFOLLOW on every step, so links are never followed. Only regular files with a
//    single link are opened, so a hard link can't give a second name to data outside the disk.
//
// Linux only (mount IDs in /proc/self/fdinfo need Linux 3.15+), which is where bot sandboxes run.
import { open, opendir, mkdir, realpath, access, readFile } from 'node:fs/promises';
import { constants as C } from 'node:fs';
import path from 'node:path';

export const BOT_ROOT = '/mnt/archil/bot';
export const USER_ROOT = '/mnt/archil/user';
/** Folders on the bot disk that only the system writes (run logs). */
export const PROTECTED_DIRS = Object.freeze(['runs']);

export class ScopeError extends Error {}

const at = (fd, name = '') => `/proc/self/fd/${fd}/${name}`;
const DIR_FLAGS = C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW;
const MAX_DEPTH = 64;
const MAX_PATH = 4096;

/**
 * @param {object} dirs
 * @param {string} dirs.botDir
 * @param {string|null} [dirs.userDir]
 * @param {boolean} [dirs.userWritable]   default false: the shared profile is written through a
 *   dedicated, audited tool (plan step 8), not raw file writes
 * @param {boolean} [dirs.allowSharedFilesystem]  default false. true lets roots be plain folders on a
 *   shared filesystem: for tests and local runs on a trusted machine only (see the top of this file)
 */
export async function createScope({ botDir, userDir = null, userWritable = false, allowSharedFilesystem = false }) {
  try {
    await access('/proc/self/fd');
  } catch {
    throw new Error('the bot runtime needs Linux (/proc/self/fd) to confine file access');
  }
  const botReal = await realpath(botDir);
  const userReal = userDir ? await realpath(userDir) : null;
  for (const real of [botReal, userReal]) {
    if (real === '/') throw new Error('a disk root cannot be /');
  }
  if (userReal && (userReal === botReal || isInside(userReal, botReal) || isInside(botReal, userReal))) {
    throw new Error('the bot disk and the user disk must be separate, non-nested folders');
  }
  const roots = [];
  try {
    roots.push(await openRoot(BOT_ROOT, botReal, { writable: true, protectedDirs: PROTECTED_DIRS }));
    if (userReal) roots.push(await openRoot(USER_ROOT, userReal, { writable: userWritable, protectedDirs: [] }));
    if (!allowSharedFilesystem) {
      const mounts = await readMounts();
      for (const root of roots) assertWholeMount(mounts, root.mnt, root.real);
      if (roots.length === 2 && roots[0].dev === roots[1].dev) {
        throw new Error('the bot disk and the user disk must be different filesystems');
      }
    }
  } catch (err) {
    await Promise.all(roots.map((r) => r.handle.close()));
    throw err;
  }

  /** Lexically resolve a model-supplied path to { root, parts }. Throws ScopeError. */
  function parse(p) {
    if (typeof p !== 'string' || !p.startsWith('/')) {
      throw new ScopeError(`path must be absolute, under ${roots.map((r) => r.virtual).join(' or ')}`);
    }
    if (p.includes('\0')) throw new ScopeError('path contains a NUL byte');
    if (p.length > MAX_PATH) throw new ScopeError('path is too long');
    const normalized = path.posix.resolve(p);
    const root = roots.find((r) => normalized === r.virtual || normalized.startsWith(r.virtual + '/'));
    if (!root) throw new ScopeError(`${p} is outside ${roots.map((r) => r.virtual).join(' and ')}`);
    const parts = normalized.slice(root.virtual.length).split('/').filter(Boolean);
    if (parts.length > MAX_DEPTH) throw new ScopeError('path is too deep');
    return { root, parts, virtual: normalized };
  }

  function checkWritable({ root, parts }, system) {
    if (!root.writable) throw new ScopeError(`${root.virtual} is read-only`);
    if (!system && parts.length && root.protectedDirs.includes(parts[0])) {
      throw new ScopeError(`${root.virtual}/${parts[0]} is written by the system only`);
    }
  }

  /**
   * Open the folder at `parts` under `root`, one component at a time from the pinned root.
   * @returns {Promise<Dir>}
   */
  async function walkDir(root, parts, { create = false } = {}) {
    let current = { fd: root.handle.fd, mnt: root.mnt, close: async () => {} }; // the root handle stays open
    for (const name of parts) {
      let next;
      try {
        next = await openDirAt(current, name, create);
      } finally {
        await current.close();
      }
      current = next;
    }
    return current;
  }

  return {
    roots,
    parse,

    /** Open a folder for listing. Caller closes. */
    async openDir(p, { create = false, system = false } = {}) {
      const target = parse(p);
      if (create) checkWritable(target, system);
      return walkDir(target.root, target.parts, { create });
    },

    /** Create a new folder that must not exist yet (run log folders). Caller closes. */
    async makeDirExclusive(p, { system = false } = {}) {
      const target = parse(p);
      checkWritable(target, system);
      if (!target.parts.length) throw new ScopeError('cannot create the disk root');
      const parent = await walkDir(target.root, target.parts.slice(0, -1), { create: true });
      try {
        const name = target.parts.at(-1);
        await mkdir(at(parent.fd, name)); // EEXIST if it is already there, link or not
        return await openDirAt(parent, name, false);
      } finally {
        await parent.close();
      }
    },

    /**
     * Open a regular, single-link file. Reads never block on special files.
     * @param {string} p
     * @param {{ write?: boolean, append?: boolean, exclusive?: boolean, system?: boolean }} [opts]
     * @returns {Promise<import('node:fs/promises').FileHandle>}
     */
    async openFile(p, { write = false, append = false, exclusive = false, system = false } = {}) {
      const target = parse(p);
      if (write) checkWritable(target, system);
      if (!target.parts.length) throw new ScopeError(write ? 'cannot write to the disk root' : 'that is a folder; use list_dir');
      const dir = await walkDir(target.root, target.parts.slice(0, -1), { create: write });
      try {
        return await openFileAt(dir, target.parts.at(-1), { write, append, exclusive });
      } finally {
        await dir.close();
      }
    },

    /**
     * Iterate the entries of an open folder a few at a time (never the whole folder at once).
     * Entry types come from the folder itself: links show as links.
     */
    entries: (dir) => opendir(at(dir.fd), { bufferSize: 32 }),

    /** Open a child of an open folder, with the same rules. */
    openDirAt: (dir, name) => openDirAt(dir, name, false),
    openFileAt: (dir, name, opts = {}) => openFileAt(dir, name, opts),

    async close() {
      await Promise.all(roots.map((r) => r.handle.close()));
    },
  };
}

/** @typedef {{ fd: number, mnt: number, close: () => Promise<void> }} Dir */

/** The mount ID of an open file descriptor (unique per mount, unlike st_dev, which a bind mount shares). */
async function mountIdOf(fd) {
  const info = await readFile(`/proc/self/fdinfo/${fd}`, 'utf8');
  const m = /^mnt_id:\s*(\d+)$/m.exec(info);
  if (!m) throw new Error('this kernel does not report mount IDs (mnt_id in /proc/self/fdinfo)');
  return Number(m[1]);
}

async function openRoot(virtual, real, opts) {
  let handle;
  try {
    handle = await open(real, C.O_RDONLY | C.O_DIRECTORY);
  } catch (err) {
    if (err.code === 'ENOTDIR') throw new Error(`${real} is not a folder`, { cause: err });
    throw err;
  }
  try {
    const { dev } = await handle.stat();
    return { virtual, real, handle, dev, mnt: await mountIdOf(handle.fd), ...opts };
  } catch (err) {
    await handle.close();
    throw err;
  }
}

/** @returns {Promise<Dir>} */
async function openDirAt(parent, name, create) {
  const target = at(parent.fd, name);
  let handle;
  try {
    handle = await open(target, DIR_FLAGS);
  } catch (err) {
    if (err.code === 'ENOENT' && create) {
      try {
        await mkdir(target);
      } catch (mkErr) {
        if (mkErr.code !== 'EEXIST') throw mkErr;
      }
      return openDirAt(parent, name, false);
    }
    if (err.code === 'ENOTDIR' || err.code === 'ELOOP') throw new ScopeError(`"${name}" is not a folder (links are not followed)`);
    throw err;
  }
  try {
    const mnt = await mountIdOf(handle.fd);
    if (mnt !== parent.mnt) throw new ScopeError(`"${name}" is on another mount`);
    return { fd: handle.fd, mnt, close: () => handle.close() };
  } catch (err) {
    await handle.close();
    throw err;
  }
}

async function openFileAt(dir, name, { write = false, append = false, exclusive = false }) {
  let flags = C.O_NOFOLLOW | C.O_NONBLOCK;
  if (write) flags |= C.O_WRONLY | C.O_CREAT | (append ? C.O_APPEND : 0) | (exclusive ? C.O_EXCL : 0);
  else flags |= C.O_RDONLY;
  let handle;
  try {
    handle = await open(at(dir.fd, name), flags, 0o644);
  } catch (err) {
    if (err.code === 'ELOOP') throw new ScopeError(`"${name}" is a link; links are not followed`);
    if (err.code === 'EISDIR') throw new ScopeError('that is a folder; use list_dir');
    if (err.code === 'ENXIO') throw new ScopeError(`"${name}" is not a regular file`);
    throw err;
  }
  try {
    const info = await handle.stat();
    if (info.isDirectory()) throw new ScopeError('that is a folder; use list_dir');
    if (!info.isFile()) throw new ScopeError(`"${name}" is not a regular file`);
    if ((await mountIdOf(handle.fd)) !== dir.mnt) throw new ScopeError(`"${name}" is on another mount`);
    // A second name for the same data could live outside the disk (shared-filesystem mode) or in a
    // protected folder: refuse multi-link files for reads and writes alike.
    if (info.nlink > 1) throw new ScopeError(`"${name}" has other hard links; refusing to open it`);
    if (write && !append && !exclusive) await handle.truncate(0);
    return handle;
  } catch (err) {
    await handle.close();
    throw err;
  }
}

/** Is `child` strictly inside `parent`? Root-aware, and "..name" is a child, not a parent step. */
function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** Parse /proc/self/mountinfo into [{ id, root, mountPoint }]. */
export function parseMountInfo(text) {
  const unescape = (s) => s.replace(/\\([0-7]{3})/g, (_m, oct) => String.fromCharCode(parseInt(oct, 8)));
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const f = line.split(' ');
      return { id: Number(f[0]), root: unescape(f[3]), mountPoint: unescape(f[4]) };
    });
}

async function readMounts() {
  return parseMountInfo(await readFile('/proc/self/mountinfo', 'utf8'));
}

/**
 * Throw unless the opened root (mount ID `mnt`, opened at `real`) is the top of its mount and that
 * mount shows a whole filesystem (not a bind of a subfolder).
 */
export function assertWholeMount(mounts, mnt, real) {
  const entry = mounts.find((m) => m.id === mnt);
  if (!entry) throw new Error(`mount ${mnt} of ${real} is not in /proc/self/mountinfo`);
  if (entry.mountPoint !== real) {
    throw new Error(`${real} is not a mounted disk; bot disks must be their own filesystem (allowSharedFilesystem is for local dev only)`);
  }
  if (entry.root !== '/') {
    throw new Error(`${real} mounts only the subfolder ${entry.root} of its filesystem; bot disks must be a whole filesystem`);
  }
}
