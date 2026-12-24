import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { checkImageFloor, checkImageSettings, LOGINS_LABEL, LOGINS_VALUE, PEOPLE_LABEL, PEOPLE_VALUE, READS_LABEL, READS_VALUE, readImageSettingsHash, SECRETS_LABEL, SECRETS_VALUE, SETTINGS_LABEL } from '../image-label.js';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const hash = 'a'.repeat(64);

// A stand-in registry: serves the token, the manifests and the config blob, by digest, from local bytes.
function registry({ label = hash, logins = LOGINS_VALUE, reads = READS_VALUE, secrets = null, people = null, index = true, tamper = false, status = 200 } = {}) {
  const config = Buffer.from(JSON.stringify({ config: { Labels: { ...(label === null ? {} : { [SETTINGS_LABEL]: label }), ...(logins === null ? {} : { [LOGINS_LABEL]: logins }), ...(reads === null ? {} : { [READS_LABEL]: reads }), ...(people === null ? {} : { [PEOPLE_LABEL]: people }), ...(secrets === null ? {} : { [SECRETS_LABEL]: secrets }) } } }));
  const child = Buffer.from(JSON.stringify({ config: { digest: `sha256:${sha(config)}` } }));
  const top = index
    ? Buffer.from(JSON.stringify({ manifests: [{ platform: { os: 'linux', architecture: 'arm64' }, digest: `sha256:${'1'.repeat(64)}` }, { platform: { os: 'linux', architecture: 'amd64' }, digest: `sha256:${sha(child)}` }] }))
    : child;
  const parts = new Map([[`sha256:${sha(top)}`, top], [`sha256:${sha(child)}`, child], [`sha256:${sha(config)}`, config]]);
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (status !== 200) return { ok: false };
    if (url.startsWith('https://ghcr.io/token')) return { ok: true, arrayBuffer: async () => Buffer.from('{"token":"t"}') };
    const bytes = parts.get(url.split('/').at(-1));
    if (!bytes) return { ok: false };
    return { ok: true, arrayBuffer: async () => (tamper ? Buffer.from('{}') : bytes) };
  };
  return { fetchImpl, calls, source: `ghcr.io/o/r/archie-host@sha256:${sha(top)}` };
}

test('reads the label through the index, the amd64 manifest and the config blob, verifying every digest', async () => {
  for (const index of [true, false]) {
    const r = registry({ index });
    assert.equal(await readImageSettingsHash(r.source, { fetchImpl: r.fetchImpl }), hash);
  }
});

test('refuses bytes that do not match their digest, a failing registry, and sources it cannot check', async () => {
  const bad = registry({ tamper: true });
  await assert.rejects(readImageSettingsHash(bad.source, { fetchImpl: bad.fetchImpl }), { reason: 'IMAGE_LABEL' });
  const down = registry({ status: 500 });
  await assert.rejects(readImageSettingsHash(down.source, { fetchImpl: down.fetchImpl }), { reason: 'IMAGE_LABEL' });
  await assert.rejects(readImageSettingsHash(`registry.example/o/r@sha256:${'1'.repeat(64)}`, { fetchImpl: async () => assert.fail('no call') }), { reason: 'IMAGE_LABEL' });
  await assert.rejects(readImageSettingsHash('ghcr.io/o/r:latest', { fetchImpl: async () => assert.fail('no call') }), { reason: 'IMAGE_LABEL' });
});

test('the plan\'s file hash must equal the image\'s label; no label (an older image) and a different label refuse', async () => {
  const r = registry();
  await checkImageSettings({ releaseSettings: hash, source: r.source }, { fetchImpl: r.fetchImpl });
  const other = registry({ label: 'b'.repeat(64) });
  await assert.rejects(checkImageSettings({ releaseSettings: hash, source: other.source }, { fetchImpl: other.fetchImpl }), { reason: 'SETTINGS_MISMATCH' });
  const none = registry({ label: null });
  await assert.rejects(checkImageSettings({ releaseSettings: hash, source: none.source }, { fetchImpl: none.fetchImpl }), { reason: 'SETTINGS_MISMATCH' });
  // The right file, but an image whose programs would run on the admin database login.
  for (const logins of [null, 'admin']) {
    const old = registry({ logins });
    await assert.rejects(checkImageSettings({ releaseSettings: hash, source: old.source }, { fetchImpl: old.fetchImpl }), { reason: 'LOGINS_MISSING' });
  }
  // Or one from before the gateway read by name.
  for (const reads of [null, 'all']) {
    const old = registry({ reads });
    await assert.rejects(checkImageSettings({ releaseSettings: hash, source: old.source }, { fetchImpl: old.fetchImpl }), { reason: 'READS_MISSING' });
  }
  // Test mode and health-only plans carry no release file: nothing to compare, no network.
  await checkImageSettings({ source: r.source }, { fetchImpl: async () => assert.fail('no call') });
  await checkImageSettings({ releaseSettings: hash, healthOnly: true, source: r.source }, { fetchImpl: async () => assert.fail('no call') });
});

test('the login and read labels alone are read the same way, with no release file', async () => {
  const good = registry({ label: null });
  await checkImageFloor(good.source, { fetchImpl: good.fetchImpl });
  const old = registry({ label: null, logins: null });
  await assert.rejects(checkImageFloor(old.source, { fetchImpl: old.fetchImpl }), { reason: 'LOGINS_MISSING' });
  const wide = registry({ label: null, reads: null });
  await assert.rejects(checkImageFloor(wide.source, { fetchImpl: wide.fetchImpl }), { reason: 'READS_MISSING' });
  const down = registry({ status: 500 });
  await assert.rejects(checkImageFloor(down.source, { fetchImpl: down.fetchImpl }), { reason: 'IMAGE_LABEL' });
});

test('for a start that goes by the list the image must say that it goes by the list of people in the database', async () => {
  const run = (people, on) => {
    const r = registry({ people });
    return Promise.all([
      checkImageFloor(r.source, { fetchImpl: r.fetchImpl, people: on }),
      checkImageSettings({ releaseSettings: hash, source: r.source }, { fetchImpl: r.fetchImpl, people: on }),
    ]);
  };
  await run(PEOPLE_VALUE, true);
  await run(null, false);
  for (const people of [null, 'environment', '']) {
    const r = registry({ people });
    await assert.rejects(checkImageFloor(r.source, { fetchImpl: r.fetchImpl, people: true }), { reason: 'PEOPLE_MISSING' });
    await assert.rejects(checkImageSettings({ releaseSettings: hash, source: r.source }, { fetchImpl: r.fetchImpl, people: true }), { reason: 'PEOPLE_MISSING' });
  }
});

test('only while a secrets file is in use must the image say that it knows one', async () => {
  const [old, other, good] = [null, 'x', SECRETS_VALUE].map((secrets) => registry({ secrets }));
  for (const check of [(r, options) => checkImageFloor(r.source, options), (r, options) => checkImageSettings({ releaseSettings: hash, source: r.source }, options)]) {
    await check(old, { fetchImpl: old.fetchImpl });
    for (const r of [old, other]) await assert.rejects(check(r, { fetchImpl: r.fetchImpl, secretsFile: true }), { reason: 'SECRETS_LABEL' });
    await check(good, { fetchImpl: good.fetchImpl, secretsFile: true });
  }
});
