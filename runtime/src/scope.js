// The only part of the filesystem a bot can touch. The model sees fixed virtual paths
// (/mnt/archil/bot, /mnt/archil/user) that map to real directories: the same paths inside a bot
// sandbox, temp dirs in tests and local runs.
//
// Confinement does not check a path and then use it, because the tree could change in between.
// Each disk root is opened once as a directory handle. Every path is then walked one component at a
// time from that pinned handle, opening each step relative to the previous one, and symlinks are
// never followed. Node has no openat(), so a component is opened through /proc/self/fd/<dirfd>/<name>.
// On Linux that resolves against the directory the handle already holds, not against the name it had.
// With O_NOFOLLOW on every step, no link and no later rename can lead the walk off the disk.
// Linux only, which is where bot sandboxes run.
import { open, mkdir, readdir, realpath, access } from 'node:fs/promises';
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
 * @param {{ botDir: string, userDir?: string | null, userWritable?: boolean }} dirs
 *   The user disk is read-only by default: writes to the shared profile will go through a
 *   dedicated, audited tool (plan step 8), not raw file writes.
 */
export async function createScope({ botDir, userDir = null, userWritable = false }) {
  try {
    await access('/proc/self/fd');
  } catch {
    throw new Error('the bot runtime needs Linux (/proc/self/fd) to confine file access');
  }
  const botReal = await realpath(botDir);
  const userReal = userDir ? await realpath(userDir) : null;
  if (userReal && (userReal === botReal || isInside(userReal, botReal) || isInside(botReal, userReal))) {
    throw new Error('the bot disk and the user disk must be separate, non-nested folders');
  }

  const roots = [];
  try {
    roots.push({ virtual: BOT_ROOT, real: botReal, handle: await openRoot(botReal), writable: true, protectedDirs: PROTECTED_DIRS });
    if (userReal) roots.push({ virtual: USER_ROOT, real: userReal, handle: await openRoot(userReal), writable: userWritable, protectedDirs: [] });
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
   * @returns {Promise<{ fd: number, close: () => Promise<void> }>}
   */
  async function walkDir(root, parts, { create = false } = {}) {
    let current = { fd: root.handle.fd, close: async () => {} }; // the root handle stays open
    for (const name of parts) {
      let next;
      try {
        next = await openDirAt(current.fd, name, create);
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
        return await openDirAt(parent.fd, name, false);
      } finally {
        await parent.close();
      }
    },

    /**
     * Open a regular file. Reads never block on special files; writes refuse files with other
     * hard links (another name for the same data, possibly a protected one).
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
        return await openFileAt(dir.fd, target.parts.at(-1), { write, append, exclusive });
      } finally {
        await dir.close();
      }
    },

    /** Entries of an open folder (types come from the directory itself: links show as links). */
    readDir: (dir) => readdir(at(dir.fd), { withFileTypes: true }),

    /** Open a child folder / file of an open folder, with the same rules. */
    openDirAt: (dir, name) => openDirAt(dir.fd, name, false),
    openFileAt: (dir, name) => openFileAt(dir.fd, name, {}),

    async close() {
      await Promise.all(roots.map((r) => r.handle.close()));
    },
  };
}

async function openRoot(real) {
  try {
    return await open(real, C.O_RDONLY | C.O_DIRECTORY);
  } catch (err) {
    if (err.code === 'ENOTDIR') throw new Error(`${real} is not a folder`, { cause: err });
    throw err;
  }
}

async function openDirAt(parentFd, name, create) {
  const target = at(parentFd, name);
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
      return openDirAt(parentFd, name, false);
    }
    if (err.code === 'ENOTDIR' || err.code === 'ELOOP') throw new ScopeError(`"${name}" is not a folder (links are not followed)`);
    throw err;
  }
  return { fd: handle.fd, close: () => handle.close() };
}

async function openFileAt(dirFd, name, { write = false, append = false, exclusive = false }) {
  let flags = C.O_NOFOLLOW | C.O_NONBLOCK;
  if (write) flags |= C.O_WRONLY | C.O_CREAT | (append ? C.O_APPEND : 0) | (exclusive ? C.O_EXCL : 0);
  else flags |= C.O_RDONLY;
  let handle;
  try {
    handle = await open(at(dirFd, name), flags, 0o644);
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
    if (write && info.nlink > 1) throw new ScopeError(`"${name}" has other hard links; refusing to write`);
    if (write && !append && !exclusive) await handle.truncate(0);
    return handle;
  } catch (err) {
    await handle.close();
    throw err;
  }
}

function isInside(child, parent) {
  return child.startsWith(parent + path.sep);
}
