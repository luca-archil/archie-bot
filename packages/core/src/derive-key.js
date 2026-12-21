import { hkdfSync } from 'node:crypto';

/**
 * A 32-byte key for one purpose, made from a root key and a fixed label (HKDF-SHA256, no salt). The same root and label
 * always give the same key; a different label gives an unrelated one. Both the root and the result are canonical base64
 * of 32 bytes, as ARCHIE_VAULT_KEY is. A label is a fixed string in the code, never a value from outside.
 * @param {string} rootBase64
 * @param {string} label
 */
export function deriveKey(rootBase64, label) {
  const root = typeof rootBase64 === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(rootBase64) ? Buffer.from(rootBase64, 'base64') : null;
  if (!root || root.length !== 32) throw Object.assign(new Error('The root key must be 32 bytes in base64'), { code: 'DERIVE_ROOT' });
  if (typeof label !== 'string' || !/^[a-z0-9 ]{8,64}$/.test(label)) throw Object.assign(new Error('Invalid key label'), { code: 'DERIVE_LABEL' });
  return Buffer.from(hkdfSync('sha256', root, Buffer.alloc(0), label, 32)).toString('base64');
}

/** The label of the Discord vault's key (the bots' own Discord app tokens). Never change it: the vault could not be opened. */
export const DISCORD_VAULT_LABEL = 'archie discord vault v1';
