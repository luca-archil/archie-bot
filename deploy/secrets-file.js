// One changed live secret, without typing the rest again. Archil can only replace a service's whole environment and never returns it, so
// the values typed first stay there, and a value changed later goes, sealed, into a file on archie's data disk. The start command names the
// file by its sha256; the launcher (release.js) opens it and uses its values in place of the old ones, or does not start.
//
// Sealed with a public key that is made from ARCHIE_VAULT_KEY, which only archie has: the operator can add a value but open none, its own
// included. Web and worker can write to the disk, so the file proves nothing by itself: the start command's sha256 does.
import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';

// The launcher loads this file as root: Node's own modules only.

/** What one `secret` step may change. Not ARCHIE_VAULT_KEY, which opens the file, nor ARCHIE_DISCORD_KEY, which has steps of its own. */
export const FILE_SECRETS = Object.freeze(['ARCHIL_API_KEY', 'SLACK_SIGNING_SECRET', 'SLACK_CLIENT_SECRET', 'SLACK_BOT_TOKEN', 'DISCORD_BOT_TOKEN', 'DISCORD_CLIENT_SECRET']);

/** The 32 bytes of ARCHIE_VAULT_KEY, read as the vault reads it (apps/web/src/vault.js), or null if it isn't 32. */
export function vaultKeyBytes(text) {
  const raw = typeof text === 'string' ? Buffer.from(text, 'base64') : Buffer.alloc(0);
  return raw.length === 32 ? raw : null;
}

const LABEL = 'archie secrets file 1';
const MAX_BYTES = 16 * 1024;
const PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex'); // the fixed bytes before a raw X25519 private key, and before a public one
const SPKI = Buffer.from('302a300506032b656e032100', 'hex');
const SEALED = /^[A-Za-z0-9+/]{82,}={0,2}$/; // base64 of a public key, an iv, a tag and at least one byte
const refuse = (message) => Object.assign(new Error(message), { code: 'SECRETS_FILE' });
const rawPublic = (key) => createPublicKey(key).export({ type: 'spki', format: 'der' }).subarray(-32);
const publicFrom = (raw) => createPublicKey({ key: Buffer.concat([SPKI, raw]), format: 'der', type: 'spki' });
const valueKey = (shared, sender, receiver, name) => Buffer.from(hkdfSync('sha256', shared, Buffer.concat([sender, receiver]), `${LABEL} value ${name}`, 32));

export const isSecretsKey = (text) => typeof text === 'string' && /^[A-Za-z0-9_-]{43}$/.test(text);
/** The launcher's own word on it in its health answer, only for an asker's number (isolation-pass.js), so that no stored answer can pass for it. */
/** use: what its start command names (secretsUse), so that the start of another write, of the same image and file, can't pass for it. */
export const secretsHeaders = ({ key, use, nonce }) => (key && /^[a-f0-9]{32}$/.test(nonce ?? '')
  ? { 'cache-control': 'no-store', 'x-archie-nonce': nonce, 'x-archie-secrets-key': key, 'x-archie-secrets-file': use ?? 'none' } : {});
/**
 * How a start command names a file (undefined: none), with a number of the one write that sends it: a service that has it got exactly that
 * write, and a start that says it was started by that write.
 */
export const secretsUse = (fingerprint) => `${fingerprint ?? 'none'}:${randomBytes(16).toString('hex')}`;
export const isSecretsUse = (use) => typeof use === 'string' && /^(?:[a-f0-9]{64}|none):[a-f0-9]{32}$/.test(use);
/** The sha256 of the file it names, or undefined for none. */
export const usedFile = (use) => /^([a-f0-9]{64}):/.exec(use ?? '')?.[1];
export const fingerprintOf = (bytes) => createHash('sha256').update(bytes).digest('hex');
/** Each file has a name of its own, so the one before stays for the way back. */
export const secretsFileName = (fingerprint) => `secrets-${fingerprint.slice(0, 32)}.json`;

function privateKeyOf(vaultKey) {
  const bytes = vaultKeyBytes(vaultKey);
  if (!bytes) throw refuse('No vault key');
  return createPrivateKey({ key: Buffer.concat([PKCS8, Buffer.from(hkdfSync('sha256', bytes, '', `${LABEL} key`, 32))]), format: 'der', type: 'pkcs8' });
}
/** The public key that values for this archie are sealed with, or undefined when it has no vault key. */
export const secretsKeyOf = (vaultKey) => (vaultKeyBytes(vaultKey) ? rawPublic(privateKeyOf(vaultKey)).toString('base64url') : undefined);

function parse(bytes) {
  if (bytes.length > MAX_BYTES) throw refuse('The secrets file is not valid');
  let file;
  try { file = JSON.parse(Buffer.from(bytes).toString('utf8')); } catch { throw refuse('The secrets file is not valid'); }
  const values = file?.version === 1 && Object.keys(file).length === 2 && file.values !== null && typeof file.values === 'object' ? Object.entries(file.values) : [];
  if (!values.length || !values.every(([name, sealed]) => FILE_SECRETS.includes(name) && typeof sealed === 'string' && SEALED.test(sealed))) throw refuse('The secrets file is not valid');
  return Object.fromEntries(values);
}

/** Whether this can be a secrets file: its form only, as its values can't be opened here. */
export function isSecretsFile(bytes) {
  try { parse(bytes); return true; } catch { return false; }
}

/** The next file: what `before` holds (a file's bytes, or null), as it is, and this value in place of any earlier one of its name. */
export function addSecret(before, secretsKey, name, value) {
  if (!FILE_SECRETS.includes(name) || typeof value !== 'string' || !value || !isSecretsKey(secretsKey)) throw refuse('Not a secret for the file');
  const receiver = Buffer.from(secretsKey, 'base64url');
  const once = generateKeyPairSync('x25519');
  const sender = rawPublic(once.privateKey);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', valueKey(diffieHellman({ privateKey: once.privateKey, publicKey: publicFrom(receiver) }), sender, receiver, name), iv).setAAD(Buffer.from(name));
  const sealed = Buffer.concat([sender, iv, cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64');
  return Buffer.from(`${JSON.stringify({ version: 1, values: { ...(before ? parse(before) : {}), [name]: sealed } })}\n`);
}

/** The values of a file with exactly this sha256. Anything else throws, and never says a value. */
export function openSecrets(bytes, fingerprint, vaultKey) {
  if (fingerprintOf(bytes) !== fingerprint) throw refuse('The secrets file is not the one the start command names');
  const privateKey = privateKeyOf(vaultKey);
  const receiver = rawPublic(privateKey);
  return Object.fromEntries(Object.entries(parse(bytes)).map(([name, sealed]) => {
    try {
      const b = Buffer.from(sealed, 'base64');
      const sender = b.subarray(0, 32);
      const decipher = createDecipheriv('aes-256-gcm', valueKey(diffieHellman({ privateKey, publicKey: publicFrom(sender) }), sender, receiver, name), b.subarray(32, 44), { authTagLength: 16 })
        .setAAD(Buffer.from(name)).setAuthTag(b.subarray(-16));
      return [name, Buffer.concat([decipher.update(b.subarray(44, -16)), decipher.final()]).toString('utf8')];
    } catch { throw refuse('The secrets file does not open with this vault key'); }
  }));
}

/** The launcher's: reads the file from the data disk, never through a link and never more than a file of ours can be. */
export async function readSecrets({ folder, fingerprint, vaultKey }) {
  let handle;
  try {
    handle = await open(join(folder, secretsFileName(fingerprint)), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = await handle.stat();
    if (!st.isFile() || st.size > MAX_BYTES) throw refuse('The secrets file is not valid');
    const bytes = Buffer.alloc(st.size);
    const { bytesRead } = await handle.read(bytes, 0, st.size, 0);
    return openSecrets(bytes.subarray(0, bytesRead), fingerprint, vaultKey);
  } catch (error) {
    throw error?.code === 'SECRETS_FILE' ? error : refuse('The secrets file cannot be read');
  } finally { await handle?.close(); }
}
