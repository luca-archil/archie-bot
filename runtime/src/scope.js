// The only part of the filesystem a bot can touch. The model sees fixed virtual paths
// (/mnt/archil/bot, /mnt/archil/user), which map to real directories: the same paths inside a
// bot sandbox, temp dirs in tests and local runs. Every path from the model is untrusted:
// it must sit under a virtual root, and its real location (symlinks resolved) must stay
// under that root's real directory.
import { realpath, lstat } from 'node:fs/promises';
import path from 'node:path';

export const BOT_ROOT = '/mnt/archil/bot';
export const USER_ROOT = '/mnt/archil/user';

export class ScopeError extends Error {}

/**
 * @param {{ botDir: string, userDir?: string | null, userWritable?: boolean }} dirs
 *   The user disk is read-only by default: writes to the shared profile will go through a
 *   dedicated, audited tool (plan step 8), not raw file writes.
 */
export async function createScope({ botDir, userDir = null, userWritable = false }) {
  const roots = [{ virtual: BOT_ROOT, real: await realpath(botDir), writable: true }];
  if (userDir) roots.push({ virtual: USER_ROOT, real: await realpath(userDir), writable: userWritable });

  /**
   * Map a virtual path to a real one, or throw ScopeError.
   * @param {string} p
   * @param {{ write?: boolean }} [opts]
   */
  async function resolve(p, { write = false } = {}) {
    if (typeof p !== 'string' || !p.startsWith('/')) {
      throw new ScopeError(`path must be absolute, under ${roots.map((r) => r.virtual).join(' or ')}`);
    }
    if (p.includes('\0')) throw new ScopeError('path contains a NUL byte');
    const normalized = path.posix.resolve(p);
    const root = roots.find((r) => normalized === r.virtual || normalized.startsWith(r.virtual + '/'));
    if (!root) throw new ScopeError(`${p} is outside ${roots.map((r) => r.virtual).join(' and ')}`);
    if (write && !root.writable) throw new ScopeError(`${root.virtual} is read-only`);

    const rel = normalized.slice(root.virtual.length).replace(/^\//, '');
    const real = rel ? path.join(root.real, ...rel.split('/')) : root.real;
    await assertInside(root.real, real, p);
    return { real, virtual: normalized, root };
  }

  /** The virtual path for a real path under a root (for listing results). */
  function toVirtual(root, real) {
    const rel = path.relative(root.real, real);
    return rel ? `${root.virtual}/${rel.split(path.sep).join('/')}` : root.virtual;
  }

  return { roots, resolve, toVirtual };
}

// The lexical check above can't see symlinks: resolve the deepest existing ancestor (or the
// target itself) and make sure it is still under the root.
async function assertInside(rootReal, target, shown) {
  let probe = target;
  for (;;) {
    try {
      await lstat(probe);
      break;
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  let resolved;
  try {
    resolved = await realpath(probe);
  } catch (err) {
    // A dangling symlink: refuse rather than guess where a write would land.
    if (err.code === 'ENOENT') throw new ScopeError(`${shown} goes through a broken link`);
    throw err;
  }
  if (resolved !== rootReal && !resolved.startsWith(rootReal + path.sep)) {
    throw new ScopeError(`${shown} resolves outside its disk`);
  }
}
