// Users' own API keys, sealed in one file outside the database (AES-256-GCM, bound to the entry's name). The
// database holds only the entry's name (connections.secret_ref). A key leaves here in one direction: into the egress
// policy of its owner's sandbox.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';

/** @param {{ file: string, key: string }} o  key: 32 random bytes as base64 (ARCHIE_VAULT_KEY) */
export function openVault({ file, key }) {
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
  let last = Promise.resolve();
  /** One change at a time; the file is replaced in one step, so a crash leaves the old or the new one. */
  const change = (fn) => {
    const next = last.then(async () => {
      const all = await load();
      fn(all);
      const tmp = `${file}.${randomBytes(6).toString('hex')}`;
      await writeFile(tmp, JSON.stringify(all), { mode: 0o600, flag: 'wx' });
      await rename(tmp, file);
    });
    last = next.catch(() => {});
    return next;
  };
  return {
    set: (name, value) => change((all) => {
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', secret, iv).setAAD(Buffer.from(name));
      all[name] = Buffer.concat([iv, c.update(value, 'utf8'), c.final(), c.getAuthTag()]).toString('base64');
    }),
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
