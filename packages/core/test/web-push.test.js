import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from 'node:crypto';
import { createPush, pushDevice, pushKeys } from '../src/index.js';
import { pushAuthorization, sealPush } from '../src/web-push.js';

const VAULT = Buffer.alloc(32, 7).toString('base64');
const HERE = 'https://archie.example';
const b64 = (v) => Buffer.from(v, 'base64url');

/** A browser: its keys, and what it reads of a body it gets. */
function browser(endpoint = 'https://fcm.googleapis.com/fcm/send/abc') {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return { endpoint, p256dh: ecdh.getPublicKey('base64url'), auth: auth.toString('base64url'), read(body) {
    const [salt, theirs, sealed] = [body.subarray(0, 16), body.subarray(21, 86), body.subarray(86)];
    const ikm = hkdfSync('sha256', ecdh.computeSecret(theirs), auth, Buffer.concat([Buffer.from('WebPush: info\0'), ecdh.getPublicKey(), theirs]), 32);
    const part = (info, n) => Buffer.from(hkdfSync('sha256', ikm, salt, `Content-Encoding: ${info}\0`, n));
    const d = createDecipheriv('aes-128-gcm', part('aes128gcm', 16), part('nonce', 12));
    d.setAuthTag(sealed.subarray(-16));
    const plain = Buffer.concat([d.update(sealed.subarray(0, -16)), d.final()]);
    assert.equal(plain.at(-1), 2);
    return JSON.parse(plain.subarray(0, -1));
  } };
}

test('a notification is encrypted as in the example of RFC 8291', () => {
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(b64('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'));
  const body = sealPush({ p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' },
    'When I grow up, I want to be a watermelon', { ecdh, salt: b64('DGv6ra1nlYgDCS1FRnbzlw') });
  assert.equal(body.toString('base64url'), 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
  assert.throws(() => sealPush(browser(), 'x'.repeat(3001)), RangeError);
});

test('the signing key comes from the vault key, always the same one, and there is none without it', () => {
  const [a, b] = [pushKeys(VAULT), pushKeys(`${VAULT}\n`)];
  assert.equal(a.publicKey, b.publicKey);
  assert.equal(b64(a.publicKey).length, 65);
  assert.notEqual(a.publicKey, pushKeys(Buffer.alloc(32, 8).toString('base64')).publicKey);
  for (const no of [undefined, '', 'short']) assert.equal(pushKeys(no), null);
  const [t, k] = /^vapid t=(.+), k=(.+)$/.exec(pushAuthorization(a, 'https://web.push.apple.com/x', HERE, 1_000_000)).slice(1);
  const [head, claims, signature] = t.split('.');
  assert.deepEqual([k, JSON.parse(b64(claims))], [a.publicKey, { aud: 'https://web.push.apple.com', exp: 1000 + 12 * 3600, sub: HERE }]);
  const point = b64(k);
  const key = createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') } });
  assert.ok(verify('sha256', Buffer.from(`${head}.${claims}`), { key, dsaEncoding: 'ieee-p1363' }, b64(signature)));
});

test('only a browser\'s own push service is written to', () => {
  const ok = browser();
  const { endpoint, p256dh, auth } = ok;
  assert.deepEqual(pushDevice(ok), { endpoint, p256dh, auth });
  for (const good of ['https://updates.push.services.mozilla.com/wpush/v2/x', 'https://web.push.apple.com/x', 'https://wns2-par02p.notify.windows.com/w/?token=x']) assert.ok(pushDevice({ ...ok, endpoint: good }), good);
  for (const bad of ['http://fcm.googleapis.com/x', 'https://fcm.googleapis.com.evil.example/x', 'https://evilpush.apple.com/x', 'https://notify.windows.com/x', 'https://fcm.googleapis.com:8443/x', 'https://a@fcm.googleapis.com/x',
    'https://127.0.0.1/x', 'https://evil.example/fcm.googleapis.com', `https://fcm.googleapis.com/${'x'.repeat(1000)}`, 'x', null, 7]) assert.equal(pushDevice({ ...ok, endpoint: bad }), null, String(bad));
  for (const bad of [{ p256dh: 'A'.repeat(87) }, { p256dh: `${p256dh}A` }, { p256dh: null }, { auth: 'x' }, { auth: undefined }]) assert.equal(pushDevice({ ...ok, ...bad }), null, JSON.stringify(bad));
  assert.equal(pushDevice(), null);
});

test('sending: what the browser reads, what the service is told, and what its answer means', async () => {
  const at = browser();
  const asked = [];
  let status = 201;
  const push = createPush({ keys: pushKeys(VAULT), contact: HERE, fetch: async (url, o) => { asked.push([url, o]); return { status, headers: {}, text: '' }; } });
  const notice = { title: 'Fin 🐟', body: 'Needs your OK' };
  assert.equal(await push(at, notice, { ttl: 61.7, urgent: true }), 'sent');
  const [url, { method, headers, body }] = asked[0];
  assert.deepEqual([url, method, headers.ttl, headers.urgency, headers['content-encoding']], [at.endpoint, 'POST', '61', 'high', 'aes128gcm']);
  assert.deepEqual(at.read(body), notice);
  assert.ok(!JSON.stringify(headers).includes('Fin'));
  for (const [code, what] of [[404, 'gone'], [410, 'gone'], [400, 'refused'], [403, 'refused'], [500, 'refused'], [301, 'refused']]) { status = code; assert.equal(await push(at, notice, { ttl: 1 }), what, String(code)); }
  for (const code of [429, 503]) { status = code; await assert.rejects(push(at, notice, { ttl: 1 }), { name: 'PushBusy' }); }
  const before = asked.length;
  assert.equal(await push({ ...at, endpoint: 'https://evil.example/' }, notice, { ttl: 1 }), 'gone', 'also one that got into the table');
  assert.equal(asked.length, before);
  for (const o of [{ keys: null, contact: HERE }, { keys: pushKeys(VAULT), contact: 'http://localhost:1' }, { keys: pushKeys(VAULT) }]) assert.equal(createPush(o), null);
});
