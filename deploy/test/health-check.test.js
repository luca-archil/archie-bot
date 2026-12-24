import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PRE_MIGRATION_LIMITS, PRE_MIGRATION_WORST_CASE_MS } from '../pre-migration-backup.js';
import { checkHealth, HEALTH_MARGIN_MS, HEALTH_WINDOW_MS, readIsolation, readOwnBackup, readSecretsState } from '../health-check.js';
import { MIGRATION_LIMITS, MIGRATION_WORST_CASE_MS } from '../migrate-on-start.js';
import { LOGIN_LIMITS, LOGIN_WORST_CASE_MS } from '../runtime-logins.js';

// A clock that only moves when the check waits or a request takes its time.
function service({ healthyAfterMs = Infinity, requestMs = 4000 } = {}) {
  let clock = 0;
  const seen = [];
  return {
    seen, elapsed: () => clock,
    options: {
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      async fetchHealth(url, options) {
        seen.push(url);
        assert.equal(options.redirect, 'error');
        if (clock < healthyAfterMs) { clock += requestMs; throw new Error('not listening yet'); }
        return new Response(JSON.stringify({ ok: true }), { headers: { 'x-archie-release': 'build-1' } });
      },
    },
  };
}

test('the health window outlasts the slowest pre-migration backup and start migration with a margin', () => {
  const { attempts, connectTimeoutMs, migrateTimeoutMs, closeTimeoutMs, waitMs } = MIGRATION_LIMITS;
  assert.equal(MIGRATION_WORST_CASE_MS, attempts * (connectTimeoutMs + migrateTimeoutMs + closeTimeoutMs) + (attempts - 1) * waitMs);
  assert.ok(HEALTH_MARGIN_MS >= 60_000);
  const b = PRE_MIGRATION_LIMITS;
  assert.equal(PRE_MIGRATION_WORST_CASE_MS, b.connectTimeoutMs + b.checkTimeoutMs + b.backupTimeoutMs);
  const l = LOGIN_LIMITS;
  assert.equal(LOGIN_WORST_CASE_MS, l.attempts * (l.connectTimeoutMs + l.workTimeoutMs + l.closeTimeoutMs) + (l.attempts - 1) * l.waitMs);
  assert.equal(HEALTH_WINDOW_MS, PRE_MIGRATION_WORST_CASE_MS + MIGRATION_WORST_CASE_MS + LOGIN_WORST_CASE_MS + HEALTH_MARGIN_MS);
});

test('a service that only answers once its slowest migration is done still counts as healthy', async () => {
  const s = service({ healthyAfterMs: MIGRATION_WORST_CASE_MS + 30_000 });
  assert.equal(await checkHealth('https://app.example', 'build-1', s.options), true);
  assert.ok(s.seen.every((url) => url === 'https://app.example/healthz'));
});

test('a service that never answers fails once the window has passed, and not long after', async () => {
  const s = service();
  assert.equal(await checkHealth('https://app.example', 'build-1', s.options), false);
  assert.ok(s.elapsed() >= HEALTH_WINDOW_MS);
  assert.ok(s.elapsed() < HEALTH_WINDOW_MS + 10_000);
});

test('an answer from another release is not healthy', async () => {
  const s = service({ healthyAfterMs: 0 });
  assert.equal(await checkHealth('https://app.example', 'build-2', { ...s.options, windowMs: 20_000 }), false);
});

test('an image step without the Discord key is healthy only when the answer itself names its launch and the key as absent', async () => {
  const keyless = 'a'.repeat(32);
  const ask = (headers, more = {}) => {
    const s = service({ healthyAfterMs: 0 });
    const fetchHealth = async () => new Response(JSON.stringify({ ok: true }), { headers: { 'x-archie-release': 'build-1', ...headers } });
    return checkHealth('https://app.example', 'build-1', { ...s.options, fetchHealth, windowMs: 20_000, keyless, ...more });
  };
  assert.equal(await ask({ 'x-archie-launch': keyless, 'x-archie-discord-key': 'absent' }), true);
  for (const headers of [{}, { 'x-archie-launch': keyless }, { 'x-archie-discord-key': 'absent' }, { 'x-archie-launch': 'b'.repeat(32), 'x-archie-discord-key': 'absent' },
    { 'x-archie-launch': keyless, 'x-archie-discord-key': 'present' }]) assert.equal(await ask(headers), false, JSON.stringify(headers));
});

test('that launch is heard in an answer that is not healthy yet too, and no other is', async () => {
  const keyless = 'a'.repeat(32);
  const right = { 'x-archie-release': 'build-1', 'x-archie-launch': keyless, 'x-archie-discord-key': 'absent' };
  const heard = async (headers) => {
    let times = 0;
    const fetchHealth = async () => new Response('{"ok":false}', { status: 503, headers });
    assert.equal(await checkHealth('https://app.example', 'build-1', { ...service().options, fetchHealth, windowMs: 3000, keyless, heard: async () => { times += 1; } }), false);
    return times > 0;
  };
  assert.equal(await heard(right), true);
  for (const wrong of [{ 'x-archie-release': 'build-2' }, { 'x-archie-launch': 'b'.repeat(32) }, { 'x-archie-discord-key': 'present' }]) assert.equal(await heard({ ...right, ...wrong }), false);
});

test('the wait ends early when the start is known to have stopped for good, and never because of that counts as healthy', async () => {
  const s = service();
  let asked = 0;
  assert.equal(await checkHealth('https://app.example', 'build-1', { ...s.options, stopped: async () => { asked += 1; return asked === 3; } }), false);
  assert.equal(asked, 3);
  assert.ok(s.elapsed() < 120_000);
});

test('a start\'s own word on its programs counts only in a fresh, healthy answer of this release with these settings', async () => {
  const nonce = 'd'.repeat(32);
  const good = { 'x-archie-release': 'r', 'x-archie-isolation': 'proven', 'x-archie-startup': 'a'.repeat(32), 'x-archie-logins': 'b'.repeat(64), 'x-archie-discord-key': 'absent', 'x-archie-settings': 'c'.repeat(64), 'x-archie-nonce': nonce };
  const read = (headers = {}, { status = 200, body = { ok: true }, settings = 'c'.repeat(64) } = {}) => readIsolation('https://a.example', 'r', { settings, nonce,
    fetchHealth: async (url, options) => { assert.deepEqual([url, options.cache, options.headers['x-archie-nonce']], ['https://a.example/healthz', 'no-store', nonce]); return Response.json(body, { status, headers: Object.fromEntries(Object.entries({ ...good, ...headers }).filter(([, v]) => v !== undefined)) }); } });
  assert.deepEqual(await read(), { startup: 'a'.repeat(32), logins: 'b'.repeat(64), discordKey: 'absent' });
  for (const name of Object.keys(good)) for (const value of [undefined, 'other']) assert.equal(await read({ [name]: value }), undefined, `${name} ${value}`);
  assert.equal(await read({}, { status: 503 }), undefined);
  assert.equal(await read({}, { body: { ok: false } }), undefined);
  assert.equal(await read({}, { settings: null }), undefined);
  assert.equal(await readIsolation('https://a.example', 'r', { settings: 'c'.repeat(64), fetchHealth: async () => { throw new Error('down'); } }), undefined);
});

test('the word on a start\'s own backup counts only from a fresh, healthy answer of this release with its programs apart', async () => {
  const nonce = 'd'.repeat(32);
  const taken = { createdAt: '2026-12-23T06:54:31.061Z', dump: 'e'.repeat(64), vault: 'f'.repeat(64) };
  const good = { 'x-archie-release': 'r', 'x-archie-isolation': 'proven', 'x-archie-nonce': nonce, 'x-archie-backup': `${taken.createdAt} ${taken.dump} ${taken.vault}` };
  let asked;
  const read = (headers = {}, { status = 200, ok = true } = {}) => { asked = 0; return readOwnBackup('https://a.example', 'r', { nonces: () => nonce, sleep: async () => {}, tries: 3,
    fetchHealth: async (url, options) => { asked++; assert.deepEqual([url, options.cache, options.headers['x-archie-nonce']], ['https://a.example/healthz', 'no-store', nonce]);
      return Response.json({ ok }, { status, headers: Object.fromEntries(Object.entries({ ...good, ...headers }).filter(([, v]) => v !== undefined)) }); } }); };
  assert.deepEqual([await read(), asked], [taken, 1]);
  assert.equal(await read({ 'x-archie-backup': 'none' }), null);
  assert.deepEqual([await read({ 'x-archie-backup': undefined }), asked], [undefined, 1], 'an image that does not say it is not asked again');
  for (const name of ['x-archie-release', 'x-archie-isolation', 'x-archie-nonce']) for (const value of [undefined, 'other']) assert.deepEqual([await read({ [name]: value }), asked], [undefined, 3], name);
  for (const answer of [{ status: 503 }, { ok: false }]) assert.equal(await read({}, answer), undefined);
});

test('the secrets key is taken only from a healthy answer of this release to this very question', async () => {
  const [key, use, nonce] = ['A'.repeat(43), `${'c'.repeat(64)}:${'e'.repeat(32)}`, 'b'.repeat(32)];
  const good = { 'x-archie-release': 'build-1', 'x-archie-nonce': nonce, 'x-archie-secrets-key': key, 'x-archie-secrets-file': use };
  const ask = (change = {}, status = 200) => readSecretsState('https://app.example', 'build-1', { nonce, fetchHealth: async (url, { headers }) => {
    assert.deepEqual([url, headers['x-archie-nonce']], ['https://app.example/healthz', nonce]);
    return new Response(JSON.stringify({ ok: true }), { status, headers: Object.fromEntries(Object.entries({ ...good, ...change }).filter(([, value]) => value)) });
  } });
  assert.deepEqual(await ask(), { key, use });
  assert.deepEqual(await ask({ 'x-archie-secrets-file': 'none' }), { key, use: undefined });
  for (const change of [{ 'x-archie-release': 'build-2' }, { 'x-archie-nonce': 'd'.repeat(32) }, { 'x-archie-secrets-key': 'short' }, { 'x-archie-secrets-key': undefined }, { 'x-archie-secrets-file': undefined }, { 'x-archie-secrets-file': 'c'.repeat(64) }, { 'x-archie-secrets-file': `x:${'e'.repeat(32)}` }]) assert.equal(await ask(change), undefined);
  assert.equal(await ask({}, 503), undefined);
});
