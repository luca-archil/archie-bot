// Users' own API keys, sealed in one file outside the database (AES-256-GCM, bound to the entry's name). The
// database holds only the entry's name (connections.secret_ref). A key leaves here in one direction: into the egress
// policy of its owner's sandbox.
import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import fs, { readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';

export class VaultWriteUncertain extends Error {
  constructor(cause) {
    super('The sealed vault change could not be confirmed on disk', { cause });
    this.name = 'VaultWriteUncertain';
  }
}

/** @param {{ file: string, key: string, group?: number }} o  key: 32 random bytes as base64 (ARCHIE_VAULT_KEY); group: the group id that may read the file, kept on every new file */
export function openVault({ file, key, group }) {
  const secret = Buffer.from(key, 'base64');
  if (secret.length !== 32) throw new Error('ARCHIE_VAULT_KEY must be 32 bytes in base64 (openssl rand -base64 32)');
  const load = async () => {
    try {
      return JSON.parse(await readFile(file, 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return {};
      throw err;
    }
  };
  /** The sidecar inode stays put while each new vault file is renamed into place. */
  async function withLock(work) {
    const lock = await fs.open(`${file}.lock`, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, group === undefined ? 0o600 : 0o660);
    try {
      if (group !== undefined) { await lock.chown(process.getuid(), group).catch(() => {}); await lock.chmod(0o660).catch(() => {}); } // the umask took group write off at creation
      // flock and Node share the open file description. The lock outlives
      // the helper and the kernel releases it when Node closes the handle.
      await new Promise((resolve, reject) => {
        const child = spawn('flock', ['--exclusive', '--timeout', '10', '3'], {
          stdio: ['ignore', 'ignore', 'ignore', lock.fd],
        });
        child.once('error', (err) => reject(new Error('Unable to run flock for the vault', { cause: err })));
        child.once('close', (code) => {
          if (code === 0) resolve();
          else reject(new Error('Unable to acquire the vault lock'));
        });
      });
      return await work();
    } finally {
      await lock.close();
    }
  }

  async function inDirectory(work) {
    const directory = await fs.open(dirname(file), constants.O_RDONLY | constants.O_DIRECTORY);
    try { return await work(directory); }
    finally { await directory.close().catch(() => console.error('vault: could not close its directory')); }
  }

  const change = (fn, allowed) => withLock(async () => {
    if (allowed && !await allowed()) return false;
    const all = await load();
    const previous = JSON.stringify(all);
    fn(all);
    // A process may die while writing. The next writer holds the same
    // lock and removes the abandoned ciphertext before writing its own.
    const tmp = `${file}.pending-write`;
    await unlink(tmp).catch((err) => { if (err.code !== 'ENOENT') throw err; });
    async function replace(value) {
      const handle = await fs.open(tmp, 'wx', group === undefined ? 0o600 : 0o640);
      try {
        if (group !== undefined) { await handle.chown(process.getuid(), group); await handle.chmod(0o640); } // readable by the one group that may read it, and no one else
        await handle.writeFile(value);
        await handle.sync();
      } finally { await handle.close(); }
      await rename(tmp, file);
    }
    try {
      await inDirectory(async (directory) => {
        await replace(JSON.stringify(all));
        try { await directory.sync(); }
        catch (error) {
          // Restore the previous ciphertext before telling callers the write failed.
          try {
            await replace(previous);
            await directory.sync();
          } catch (cause) {
            throw new VaultWriteUncertain(cause);
          }
          throw error;
        }
      });
    } finally {
      await unlink(tmp).catch(() => {});
    }
    return true;
  });
  return {
    confirm: () => withLock(() => inDirectory((directory) => directory.sync())),
    /**
     * allowed: looked at while no one else can write or delete; if it says no, nothing is written.
     * @returns {Promise<boolean>}  written
     */
    set: (name, value, { allowed } = {}) => change((all) => {
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', secret, iv).setAAD(Buffer.from(name));
      all[name] = Buffer.concat([iv, c.update(value, 'utf8'), c.final(), c.getAuthTag()]).toString('base64');
    }, allowed),
    delete: (name) => change((all) => { delete all[name]; }),
    async get(name) {
      const all = await load();
      if (!Object.hasOwn(all, name)) return null;
      const b = Buffer.from(all[name], 'base64');
      const d = createDecipheriv('aes-256-gcm', secret, b.subarray(0, 12)).setAAD(Buffer.from(name)).setAuthTag(b.subarray(-16));
      return Buffer.concat([d.update(b.subarray(12, -16)), d.final()]).toString('utf8');
    },
  };
}
