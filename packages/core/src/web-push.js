// Notifications to a browser or a page on a phone's home screen, over the browser's own push service: Web Push (RFC 8030), encrypted for that
// browser alone (RFC 8291, 8188) and signed with this archie's key (RFC 8292). The push service sees when and where, never what it says.
import { createCipheriv, createECDH, createPrivateKey, hkdfSync, randomBytes, sign } from 'node:crypto';

const CURVE = 'prime256v1';
const b64 = (v) => Buffer.from(v).toString('base64url');
const POINT = /^[\w-]{87}$/;
const AUTH = /^[\w-]{22}$/;
const fresh = () => { const ecdh = createECDH(CURVE); ecdh.generateKeys(); return ecdh; };
const MAX = 3000; // push services take 4096 bytes in all

// The push services of the browsers there are: Chrome, Edge and Android; Firefox; Safari and iPhones; Edge on Windows. An address from a page
// that is none of these is refused, so nobody can have archie write to a server of their choice.
const SERVICES = [/^fcm\.googleapis\.com$/, /^([\w-]+\.)*push\.services\.mozilla\.com$/, /^([\w-]+\.)*push\.apple\.com$/, /^([\w-]+\.)+notify\.windows\.com$/];

/** What a browser gave the page, if it can be sent to: { endpoint, p256dh, auth }, or null. */
export function pushDevice({ endpoint, p256dh, auth } = {}) {
  if (typeof endpoint !== 'string' || endpoint.length > 1000 || !URL.canParse(endpoint)) return null;
  const u = new URL(endpoint);
  if (u.href !== endpoint || u.protocol !== 'https:' || u.port || u.username || u.password || !SERVICES.some((s) => s.test(u.hostname))) return null;
  if (typeof p256dh !== 'string' || !POINT.test(p256dh) || typeof auth !== 'string' || !AUTH.test(auth)) return null;
  try { fresh().computeSecret(p256dh, 'base64url'); } catch { return null; } // not a point on the curve
  return { endpoint, p256dh, auth };
}

/**
 * This archie's key for push services, made from the vault key so that there is no other secret to keep. Whoever has the public one can only
 * recognise its signature. null without a vault key: there are no notifications then.
 * @returns {{ publicKey: string, privateKey: import('node:crypto').KeyObject } | null}
 */
export function pushKeys(vaultKey) {
  const secret = Buffer.from(vaultKey?.trim() ?? '', 'base64');
  if (secret.length !== 32) return null;
  const ecdh = createECDH(CURVE);
  for (let n = 0; ; n += 1) {
    const d = Buffer.from(hkdfSync('sha256', secret, '', `archie web push key ${n}`, 32));
    try { ecdh.setPrivateKey(d); } catch { continue; } // about one in four billion is no key on this curve
    const point = ecdh.getPublicKey();
    return { publicKey: b64(point), privateKey: createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', d: b64(d), x: b64(point.subarray(1, 33)), y: b64(point.subarray(33)) } }) };
  }
}

/** The body for one browser. salt and ecdh are given only by the test, which has those of the RFC. */
export function sealPush({ p256dh, auth }, text, { salt = randomBytes(16), ecdh = fresh() } = {}) {
  const plain = Buffer.from(text);
  if (plain.length > MAX) throw new RangeError('too long for a notification');
  const secret = ecdh.computeSecret(p256dh, 'base64url');
  const ours = ecdh.getPublicKey();
  const ikm = hkdfSync('sha256', secret, Buffer.from(auth, 'base64url'), Buffer.concat([Buffer.from('WebPush: info\0'), Buffer.from(p256dh, 'base64url'), ours]), 32);
  const key = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: aes128gcm\0', 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: nonce\0', 12));
  const cipher = createCipheriv('aes-128-gcm', key, nonce);
  const head = Buffer.alloc(5);
  head.writeUInt32BE(4096);
  head[4] = ours.length;
  return Buffer.concat([salt, head, ours, cipher.update(plain), cipher.update(Buffer.from([2])), cipher.final(), cipher.getAuthTag()]);
}

/** Who is sending, for the push service at that address: good for half a day there and nowhere else. contact: this archie's own https address. */
export function pushAuthorization({ publicKey, privateKey }, endpoint, contact, now = Date.now()) {
  const said = [{ typ: 'JWT', alg: 'ES256' }, { aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: contact }].map((v) => b64(JSON.stringify(v))).join('.');
  return `vapid t=${said}.${b64(sign('sha256', Buffer.from(said), { key: privateKey, dsaEncoding: 'ieee-p1363' }))}, k=${publicKey}`;
}

/**
 * What sends one notification. fetch: safeFetch (@archie/connectors). contact: archie's https address; without one there are no notifications.
 * @returns {null | ((device: object, notice: object, o: { ttl: number, urgent?: boolean }) => Promise<'sent'|'gone'|'refused'>)}   gone: that
 *   browser takes none any more. Throws PushBusy when the service surely did not take it; any other error leaves that open
 */
export function createPush({ keys, contact, fetch }) {
  if (!keys || !contact?.startsWith('https://')) return null;
  return async (device, notice, { ttl, urgent = false }) => {
    if (!pushDevice(device)) return 'gone';
    const { status } = await fetch(device.endpoint, { method: 'POST', body: sealPush(device, JSON.stringify(notice)), timeoutMs: 10_000, maxBytes: 16 * 1024,
      headers: { authorization: pushAuthorization(keys, device.endpoint, contact), 'content-type': 'application/octet-stream', 'content-encoding': 'aes128gcm',
        ttl: String(Math.max(0, Math.floor(ttl))), urgency: urgent ? 'high' : 'normal' } });
    if (status === 404 || status === 410) return 'gone';
    if (status === 503 || status === 429) throw Object.assign(new Error('the push service is busy'), { name: 'PushBusy' });
    return status >= 200 && status < 300 ? 'sent' : 'refused';
  };
}
