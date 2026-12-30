// Acceptance tests for form reduction (option B), from Lead's request, Red Team's review (notes/security/2026-12-21-form-reduction-design.md)
// and Builder's names on PR 142 (deploy/live-settings.js): liveSettingsProblem, withLiveSettings, prepareEnv, withReleaseSettings,
// SETTING_NAMES. They skip, visibly, until that file exists. FORM_REDUCTION_ROOT points them at another checkout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const root = process.env.FORM_REDUCTION_ROOT ?? fileURLToPath(new URL('../..', import.meta.url));
const file = join(root, 'deploy/live-settings.js');
const skip = existsSync(file) ? false : 'waiting for deploy/live-settings.js (form reduction, option B)';
const mod = skip ? {} : await import(pathToFileURL(file).href);
const { withLiveSettings, prepareEnv, liveSettingsProblem, withReleaseSettings, SETTING_NAMES } = mod;

const IMAGE = '521871a2339c050c85b6fc95cd1bdc3105fafa11d2a990c8cd485d5ee06c9f3d'; // a gate-passed sandbox image (GATE_PASSED_IMAGE_IDS)
const GOOD = Object.freeze({
  SLACK_APP_ID: 'A0TESTAPP01', SLACK_TEAM_ID: 'T0TESTTEAM01', SLACK_CLIENT_ID: '1234567890.1234567890', DISCORD_APP_ID: '', DISCORD_PUBLIC_KEY: '',
  ARCHIE_SANDBOX_IMAGE_ID: IMAGE, ARCHIE_GATE_PASSED_IMAGE_ID: IMAGE, ARCHIE_DB_POOL_MAX: '10', ARCHIE_SEPARATE_USERS: 'off', ARCHIE_OWN_APPS: 'off', ARCHIE_MACHINE_MB: '', ARCHIE_RELAY: 'off', ARCHIE_SIGN_IN: 'off', ARCHIE_PAGE_CHAT: 'off', ARCHIE_HOOKS: 'off', ARCHIE_EVENTS: 'off', ARCHIE_CONTACT: '',
});
const doc = (env = {}, extra = {}) => ({ version: 1, revision: 1, env: { ...GOOD, ...env }, ...extra });
const text = (env, extra) => JSON.stringify(doc(env, extra));
const read = (env, extra) => () => text(env, extra);
const SECRETS = ['ARCHIL_API_KEY', 'ARCHIE_VAULT_KEY', 'SLACK_SIGNING_SECRET', 'SLACK_CLIENT_SECRET', 'SLACK_BOT_TOKEN', 'DISCORD_CLIENT_SECRET', 'DISCORD_BOT_TOKEN', 'ARCHIE_DISCORD_KEY'];
const PEOPLE = ['ARCHIE_ALLOWED_PEOPLE', 'ARCHIE_TOOLS_PEOPLE'];
const without = (o, k) => Object.fromEntries(Object.entries(o).filter(([n]) => n !== k));
const thrown = (fn) => { try { fn(); } catch (e) { return e; } return null; };

// ---- the file's shape
test('a complete file with a revision is accepted', { skip }, () => assert.equal(liveSettingsProblem(doc()), null));

test('the name list holds no secret and no people list', { skip }, () => {
  for (const name of [...SECRETS, ...PEOPLE, 'ARCHIE_PROBE', 'ARCHIE_SETTINGS']) assert.ok(!SETTING_NAMES.includes(name), name);
});

test('the file is the whole truth: a missing name is refused, each one in turn', { skip }, () => {
  for (const name of SETTING_NAMES) assert.ok(liveSettingsProblem({ version: 1, revision: 1, env: without(GOOD, name) }), name);
});

test('a revision is required, and it is a whole number from 1 up', { skip }, () => {
  assert.ok(liveSettingsProblem({ version: 1, env: { ...GOOD } }));
  for (const revision of [0, -1, 1.5, '1', null, Number.NaN, 2 ** 60]) assert.ok(liveSettingsProblem({ version: 1, revision, env: { ...GOOD } }), String(revision));
  assert.equal(liveSettingsProblem(doc({}, { revision: 7 })), null);
});

test('a wrong version, an extra top-level key and a non-object env are refused', { skip }, () => {
  for (const bad of [{ ...doc(), version: 2 }, { ...doc(), extra: 1 }, { ...doc(), env: [] }, { ...doc(), env: null }, null, [], 'x']) assert.ok(liveSettingsProblem(bad), JSON.stringify(bad));
});

test('no secret, people list, probe or unknown name is accepted, and the refusal never echoes the name or value', { skip }, () => {
  const planted = 'planted-value-9f3a';
  for (const name of [...SECRETS, ...PEOPLE, 'ARCHIE_PROBE', 'SOMETHING_ELSE', 'PATH']) {
    const problem = liveSettingsProblem(doc({ [name]: planted }));
    assert.ok(problem, name);
    const error = thrown(() => withLiveSettings({}, { read: read({ [name]: planted }) }));
    assert.equal(error?.code, 'LIVE_SETTINGS', name);
    assert.ok(!String(error.message).includes(planted) && !String(error.message).includes(name), `${name}: the message must not echo it`);
  }
});

test('a key-shaped value in a plain setting is refused, and never printed', { skip }, () => {
  const planted = ['xo', 'xb-1234567890-abcdefghijklmnop'].join(''); // assembled: no token-shaped literal is committed
  for (const name of ['SLACK_APP_ID', 'SLACK_TEAM_ID', 'SLACK_CLIENT_ID', 'DISCORD_APP_ID']) {
    const error = thrown(() => withLiveSettings({}, { read: read({ [name]: planted }) }));
    assert.equal(error?.code, 'LIVE_SETTINGS', name);
    assert.ok(!String(error.message).includes(planted) && !JSON.stringify(error).includes(planted));
  }
  assert.ok(liveSettingsProblem(doc({ SLACK_CLIENT_ID: `key-${'a'.repeat(40)}` })));
});

test('a value with a newline, CR or NUL byte is refused (no way to smuggle a second variable)', { skip }, () => {
  for (const v of ['A0TESTAPP01\nARCHIL_API_KEY=x', 'A0TESTAPP01\0', 'A0TESTAPP01\r']) assert.ok(liveSettingsProblem(doc({ SLACK_APP_ID: v })), JSON.stringify(v));
});

test('Slack ids must look like Slack ids', { skip }, () => {
  for (const env of [{ SLACK_APP_ID: 'x' }, { SLACK_APP_ID: 'T0TESTTEAM01' }, { SLACK_TEAM_ID: 'A0TESTAPP01' }, { SLACK_CLIENT_ID: 'abc' }, { SLACK_APP_ID: '' }]) assert.ok(liveSettingsProblem(doc(env)), JSON.stringify(env));
});

test('live accepts only a gate-passed sandbox image, and both image names must be the same', { skip }, () => {
  const other = 'f'.repeat(64);
  for (const env of [
    { ARCHIE_SANDBOX_IMAGE_ID: other, ARCHIE_GATE_PASSED_IMAGE_ID: other },
    { ARCHIE_SANDBOX_IMAGE_ID: IMAGE, ARCHIE_GATE_PASSED_IMAGE_ID: other },
    { ARCHIE_SANDBOX_IMAGE_ID: other },
    { ARCHIE_GATE_PASSED_IMAGE_ID: other },
    { ARCHIE_SANDBOX_IMAGE_ID: '' },
  ]) assert.ok(liveSettingsProblem(doc(env)), JSON.stringify(env));
});

test('pool size and separate users are checked', { skip }, () => {
  for (const env of [{ ARCHIE_SEPARATE_USERS: 'yes' }, { ARCHIE_SEPARATE_USERS: '' }, { ARCHIE_DB_POOL_MAX: '0' }, { ARCHIE_DB_POOL_MAX: 'many' }, { ARCHIE_DB_POOL_MAX: '' }]) assert.ok(liveSettingsProblem(doc(env)), JSON.stringify(env));
  assert.equal(liveSettingsProblem(doc({ ARCHIE_SEPARATE_USERS: 'on' })), null);
});

test('the Discord pair is both set or both empty', { skip }, () => {
  assert.ok(liveSettingsProblem(doc({ DISCORD_APP_ID: '123456789012345678' })));
  assert.ok(liveSettingsProblem(doc({ DISCORD_PUBLIC_KEY: 'a'.repeat(64) })));
  assert.equal(liveSettingsProblem(doc({ DISCORD_APP_ID: '', DISCORD_PUBLIC_KEY: '' })), null);
});

// ---- the launcher
test('a live start needs the file: none, empty text, or garbage stops it', { skip }, () => {
  assert.equal(thrown(() => withLiveSettings({}, { read: () => null }))?.code, 'LIVE_SETTINGS');
  for (const raw of ['', '{', 'null', '[]', JSON.stringify({ version: 1, env: {} })]) assert.equal(thrown(() => withLiveSettings({}, { read: () => raw }))?.code, 'LIVE_SETTINGS', raw);
});

test('ARCHIE_SETTINGS=env (a rehearsal) keeps its environment as it is, probes included, and ignores the file', { skip }, () => {
  const rehearsal = { ARCHIE_SETTINGS: 'env', ARCHIE_PROBE: '1', SLACK_APP_ID: 'whatever', ARCHIE_VAULT_KEY: 'v' };
  assert.deepEqual(withLiveSettings(rehearsal, { read: read({ SLACK_APP_ID: 'A0OTHER0001' }) }), rehearsal);
  assert.deepEqual(withLiveSettings(rehearsal, { read: () => null }), rehearsal);
});

test('live with ARCHIE_PROBE stops the start, and changes nothing', { skip }, () => {
  const target = { ARCHIE_PROBE: '1', ARCHIE_VAULT_KEY: 'k' };
  const before = { ...target };
  assert.equal(thrown(() => prepareEnv(target, { read: read() }))?.code, 'LIVE_SETTINGS');
  assert.deepEqual(target, before);
});

test('an invalid file leaves the environment untouched', { skip }, () => {
  const target = { SLACK_APP_ID: 'A0OLD00001', ARCHIE_VAULT_KEY: 'k' };
  const before = { ...target };
  assert.equal(thrown(() => prepareEnv(target, { read: read({ NOT_A_SETTING: 'x' }) }))?.code, 'LIVE_SETTINGS');
  assert.deepEqual(target, before);
});

test('the file wins over the environment, and the environment copies of these names are dropped', { skip }, () => {
  const env = withLiveSettings({
    SLACK_APP_ID: 'A0OLDAPP001', ARCHIE_SEPARATE_USERS: 'off', DISCORD_APP_ID: '111111111111111111', DISCORD_PUBLIC_KEY: 'b'.repeat(64),
    ARCHIE_VAULT_KEY: 'v', SLACK_SIGNING_SECRET: 's', ARCHIE_ALLOWED_PEOPLE: 'slack:U01ABCDEF', ARCHIE_TOOLS_PEOPLE: 'slack:U01ABCDEF',
  }, { read: read({ SLACK_APP_ID: 'A0NEWAPP001' }) });
  assert.equal(env.SLACK_APP_ID, 'A0NEWAPP001');
  assert.ok(!env.DISCORD_APP_ID && !env.DISCORD_PUBLIC_KEY, 'an old Discord pair must not survive a file that turns Discord off');
  assert.equal(env.ARCHIE_VAULT_KEY, 'v');
  assert.equal(env.SLACK_SIGNING_SECRET, 's');
  assert.equal(env.ARCHIE_ALLOWED_PEOPLE, 'slack:U01ABCDEF', 'people lists stay in the environment');
  assert.equal(env.ARCHIE_TOOLS_PEOPLE, 'slack:U01ABCDEF');
});

test('a file cannot turn separate users off over a service that has them on', { skip }, () => {
  assert.equal(thrown(() => withLiveSettings({ ARCHIE_SEPARATE_USERS: 'on' }, { read: read({ ARCHIE_SEPARATE_USERS: 'off' }) }))?.code, 'LIVE_SETTINGS');
  assert.equal(withLiveSettings({ ARCHIE_SEPARATE_USERS: 'on' }, { read: read({ ARCHIE_SEPARATE_USERS: 'on' }) }).ARCHIE_SEPARATE_USERS, 'on');
  assert.equal(withLiveSettings({}, { read: read({ ARCHIE_SEPARATE_USERS: 'on' }) }).ARCHIE_SEPARATE_USERS, 'on');
});

test('withLiveSettings returns a copy and never writes into its input', { skip }, () => {
  const input = { SLACK_APP_ID: 'A0OLDAPP001' };
  const out = withLiveSettings(input, { read: read() });
  assert.deepEqual(input, { SLACK_APP_ID: 'A0OLDAPP001' });
  assert.notEqual(out, input);
});

test('prepareEnv applies the whole result to the target, dropping what the file replaced', { skip }, () => {
  const target = { SLACK_APP_ID: 'A0OLDAPP001', DISCORD_APP_ID: '111111111111111111', DISCORD_PUBLIC_KEY: 'b'.repeat(64), ARCHIE_VAULT_KEY: 'v' };
  prepareEnv(target, { read: read() });
  assert.equal(target.SLACK_APP_ID, GOOD.SLACK_APP_ID);
  assert.equal(target.DISCORD_APP_ID, undefined);
  assert.equal(target.ARCHIE_VAULT_KEY, 'v');
});

test('the launcher never invents ARCHIE_DISCORD_KEY (no derivation from the vault key)', { skip }, () => {
  const target = { ARCHIE_VAULT_KEY: Buffer.alloc(32, 7).toString('base64') };
  prepareEnv(target, { read: read() });
  assert.equal(target.ARCHIE_DISCORD_KEY, undefined);
  const typed = { ARCHIE_VAULT_KEY: target.ARCHIE_VAULT_KEY, ARCHIE_DISCORD_KEY: 'typed-value' };
  prepareEnv(typed, { read: read() });
  assert.equal(typed.ARCHIE_DISCORD_KEY, 'typed-value');
});

test('deleting a line from the file cannot bring an old environment value back (rollback to an older file)', { skip }, () => {
  const older = { SLACK_APP_ID: 'A0OLDAPP001', DISCORD_APP_ID: '111111111111111111', DISCORD_PUBLIC_KEY: 'b'.repeat(64) };
  const e = thrown(() => withLiveSettings(older, { read: () => JSON.stringify({ version: 1, revision: 2, env: without(GOOD, 'DISCORD_APP_ID') }) }));
  assert.equal(e?.code, 'LIVE_SETTINGS', 'a file missing a name is refused, not filled from the environment');
});

// ---- the plan side: the checkout's file, merged into the private settings before anything is sent
const cfg = (env = {}) => ({ mode: 'live', deployment: 'live', env });
test('withReleaseSettings: a non-live or health-only plan is returned as it is', { skip }, () => {
  const rehearsal = { mode: 'test', env: { SLACK_APP_ID: 'x' } };
  assert.equal(withReleaseSettings(rehearsal, null), rehearsal);
  const health = { mode: 'live', healthOnly: true, env: {} };
  assert.equal(withReleaseSettings(health, null), health);
});

test('withReleaseSettings: a live plan needs a valid file', { skip }, () => {
  for (const bad of [null, '{', JSON.stringify({ version: 1, revision: 1, env: {} }), text({ NOPE: 'x' })]) {
    assert.equal(thrown(() => withReleaseSettings(cfg(), bad))?.reason, 'RELEASE_SETTINGS', String(bad));
  }
});

test('withReleaseSettings: a private plain setting that differs from the file is refused; an equal one is fine', { skip }, () => {
  assert.equal(thrown(() => withReleaseSettings(cfg({ SLACK_APP_ID: 'A0OTHER0001' }), text()))?.reason, 'RELEASE_SETTINGS_MISMATCH');
  assert.equal(thrown(() => withReleaseSettings(cfg({ DISCORD_APP_ID: '111111111111111111' }), text()))?.reason, 'RELEASE_SETTINGS_MISMATCH', 'Discord set privately while the file turns it off');
  assert.equal(withReleaseSettings(cfg({ SLACK_APP_ID: GOOD.SLACK_APP_ID }), text()).env.SLACK_APP_ID, GOOD.SLACK_APP_ID);
});

test('withReleaseSettings: the result carries the revision and the file hash, and never the people lists or secrets', { skip }, () => {
  const t = text({}, { revision: 5 });
  const out = withReleaseSettings(cfg({ ARCHIE_ALLOWED_PEOPLE: 'slack:U01ABCDEF' }), t);
  assert.equal(out.releaseRevision, 5);
  assert.equal(out.releaseSettings, createHash('sha256').update(t).digest('hex'));
  assert.equal(out.env.ARCHIE_ALLOWED_PEOPLE, 'slack:U01ABCDEF');
  for (const name of SECRETS) assert.equal(out.env[name], undefined, name);
  assert.notEqual(withReleaseSettings(cfg(), text({}, { revision: 6 })).releaseSettings, out.releaseSettings, 'a different file gives a different hash');
});

// ---- nothing secret in what ships
test('the file the release ships (or its example) is valid, with no secret name and no people ids', { skip }, () => {
  const path = ['deploy/live-settings.json', 'deploy/live-settings.example.json'].map((p) => join(root, p)).find(existsSync);
  assert.ok(path, 'a settings file or its example must be in the checkout');
  const body = readFileSync(path, 'utf8');
  assert.equal(liveSettingsProblem(JSON.parse(body)), null);
  for (const name of [...SECRETS, ...PEOPLE]) assert.ok(!body.includes(name), name);
  for (const person of ['slack:U', 'discord:']) assert.ok(!body.includes(person), 'no people ids in a publicly pullable image');
});
