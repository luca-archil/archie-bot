// Acceptance tests written ahead of form reduction (option B), from Lead's request and Red Team's review
// (notes/security/2026-12-21-form-reduction-design.md), against the names on PR 142 (deploy/live-settings.js:
// withLiveSettings, prepareEnv, liveSettingsProblem, SETTING_NAMES). They skip, visibly, until that file exists.
// FORM_REDUCTION_ROOT points them at another checkout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const root = process.env.FORM_REDUCTION_ROOT ?? fileURLToPath(new URL('../..', import.meta.url));
const file = join(root, 'deploy/live-settings.js');
const skip = existsSync(file) ? false : 'waiting for deploy/live-settings.js (form reduction, option B)';
const mod = skip ? {} : await import(pathToFileURL(file).href);
const { withLiveSettings, prepareEnv, liveSettingsProblem, SETTING_NAMES } = mod;

const GOOD_IMAGE = '1881511b117a5fe67ca7e72ba9be856dbb9d5082c13de241466c151994cd6109'; // GATE_PASSED_IMAGE_ID in deploy/archil-plan.js
const settings = (env) => JSON.stringify({ version: 1, env });
const read = (env) => () => settings(env);
const SECRETS = ['ARCHIL_API_KEY', 'ARCHIE_VAULT_KEY', 'SLACK_SIGNING_SECRET', 'SLACK_CLIENT_SECRET', 'SLACK_BOT_TOKEN', 'DISCORD_CLIENT_SECRET', 'DISCORD_BOT_TOKEN', 'ARCHIE_DISCORD_KEY'];

// ---- what the file may hold
test('the file accepts only plain settings: no secret name, ever', { skip }, () => {
  for (const name of SECRETS) {
    assert.ok(!SETTING_NAMES.includes(name), `${name} must not be an allowed setting`);
    assert.throws(() => withLiveSettings({}, { read: read({ [name]: 'abc' }) }), { code: 'LIVE_SETTINGS' }, name);
  }
});

test('unknown names, a wrong version, extra top-level keys and a non-object env are refused', { skip }, () => {
  for (const bad of [{ SOMETHING_ELSE: 'x' }, { ARCHIE_PROBE: '1' }, { PATH: '/x' }]) {
    assert.throws(() => withLiveSettings({}, { read: read(bad) }), { code: 'LIVE_SETTINGS' }, JSON.stringify(bad));
  }
  for (const raw of [JSON.stringify({ version: 2, env: {} }), JSON.stringify({ version: 1, env: {}, extra: 1 }), JSON.stringify({ version: 1, env: [] }), '{', '', 'null']) {
    assert.throws(() => withLiveSettings({}, { read: () => raw }), { code: 'LIVE_SETTINGS' }, raw);
  }
});

test('a key-shaped value in a plain setting is refused, and the refusal never prints the value', { skip }, () => {
  const planted = ['xo', 'xb-1234567890-abcdefghijklmnop'].join(''); // assembled, so no token-shaped literal is committed
  for (const name of ['SLACK_APP_ID', 'SLACK_TEAM_ID', 'SLACK_CLIENT_ID', 'DISCORD_APP_ID']) {
    let error;
    try { withLiveSettings({}, { read: read({ [name]: planted }) }); } catch (e) { error = e; }
    assert.equal(error?.code, 'LIVE_SETTINGS', name);
    assert.ok(!String(error.message).includes(planted) && !JSON.stringify(error).includes(planted));
  }
  assert.throws(() => withLiveSettings({}, { read: read({ SLACK_CLIENT_ID: 'key-abcdefghijklmnopqrstuvwxyz0123456789ABCD' }) }), { code: 'LIVE_SETTINGS' });
});

test('a value with a newline or a NUL byte is refused (no way to smuggle a second variable)', { skip }, () => {
  for (const v of ['a\nARCHIL_API_KEY=x', 'a\0b', 'a\rb']) assert.throws(() => withLiveSettings({}, { read: read({ SLACK_APP_ID: v }) }), { code: 'LIVE_SETTINGS' });
});

test('live accepts only the gate-passed sandbox image, and both image names must agree', { skip }, () => {
  assert.equal(liveSettingsProblem({ version: 1, env: { ARCHIE_SANDBOX_IMAGE_ID: GOOD_IMAGE, ARCHIE_GATE_PASSED_IMAGE_ID: GOOD_IMAGE } }), null);
  const other = 'f'.repeat(64);
  for (const env of [
    { ARCHIE_SANDBOX_IMAGE_ID: other, ARCHIE_GATE_PASSED_IMAGE_ID: other },
    { ARCHIE_SANDBOX_IMAGE_ID: GOOD_IMAGE, ARCHIE_GATE_PASSED_IMAGE_ID: other },
    { ARCHIE_SANDBOX_IMAGE_ID: GOOD_IMAGE },
    { ARCHIE_GATE_PASSED_IMAGE_ID: GOOD_IMAGE },
  ]) assert.ok(liveSettingsProblem({ version: 1, env }), JSON.stringify(env));
});

test('the value checks: pool size and separate users', { skip }, () => {
  assert.ok(liveSettingsProblem({ version: 1, env: { ARCHIE_SEPARATE_USERS: 'yes' } }));
  assert.ok(liveSettingsProblem({ version: 1, env: { ARCHIE_DB_POOL_MAX: '0' } }));
  assert.ok(liveSettingsProblem({ version: 1, env: { ARCHIE_DB_POOL_MAX: 'many' } }));
  assert.equal(liveSettingsProblem({ version: 1, env: { ARCHIE_SEPARATE_USERS: 'on' } }), null);
});

// ---- Lead's trim after Red Team: no people ids in the release file (images are publicly pullable)
test('people lists are not accepted in the file (they stay in the environment for this release)', { skip }, () => {
  assert.ok(!SETTING_NAMES.includes('ARCHIE_ALLOWED_PEOPLE'));
  assert.ok(!SETTING_NAMES.includes('ARCHIE_TOOLS_PEOPLE'));
  for (const name of ['ARCHIE_ALLOWED_PEOPLE', 'ARCHIE_TOOLS_PEOPLE']) {
    assert.throws(() => withLiveSettings({}, { read: read({ [name]: 'slack:U01ABCDEF' }) }), { code: 'LIVE_SETTINGS' }, name);
  }
  const env = withLiveSettings({ ARCHIE_ALLOWED_PEOPLE: 'slack:U01ABCDEF' }, { read: read({}) });
  assert.equal(env.ARCHIE_ALLOWED_PEOPLE, 'slack:U01ABCDEF', 'the environment value passes through untouched');
});

// ---- the launcher
test('live refuses ARCHIE_PROBE when the release has a settings file, and changes nothing', { skip }, () => {
  const target = { ARCHIE_PROBE: '1', ARCHIE_VAULT_KEY: 'k' };
  const before = { ...target };
  assert.throws(() => prepareEnv(target, { read: read({}) }), { code: 'LIVE_SETTINGS' });
  assert.deepEqual(target, before);
});

test('an invalid file stops the start and leaves the environment untouched', { skip }, () => {
  const target = { SLACK_APP_ID: 'A111', ARCHIE_VAULT_KEY: 'k' };
  const before = { ...target };
  assert.throws(() => prepareEnv(target, { read: read({ SLACK_APP_ID: 'ok-id', NOT_A_SETTING: 'x' }) }), { code: 'LIVE_SETTINGS' });
  assert.deepEqual(target, before);
});

test('file values win over the old environment copy; secrets in the environment are never replaced', { skip }, () => {
  const env = withLiveSettings({ SLACK_APP_ID: 'A_OLD', ARCHIE_SEPARATE_USERS: 'on', ARCHIE_VAULT_KEY: 'v', SLACK_SIGNING_SECRET: 's' },
    { read: read({ SLACK_APP_ID: 'A_NEW', ARCHIE_SEPARATE_USERS: 'off' }) });
  assert.equal(env.SLACK_APP_ID, 'A_NEW');
  assert.equal(env.ARCHIE_SEPARATE_USERS, 'off', 'a setting the file turns off stays off even if an old environment still says on');
  assert.equal(env.ARCHIE_VAULT_KEY, 'v');
  assert.equal(env.SLACK_SIGNING_SECRET, 's');
});

test('the old environment alone still starts: no file, an empty file, and ARCHIE_SETTINGS=env', { skip }, () => {
  const old = { SLACK_APP_ID: 'A1', ARCHIE_SEPARATE_USERS: 'on', ARCHIE_VAULT_KEY: 'v' };
  assert.deepEqual(withLiveSettings(old, { read: () => null }), old);
  assert.deepEqual(withLiveSettings(old, { read: read({}) }), old);
  // A rehearsal keeps its own settings and its probes, even with a file in the image.
  const rehearsal = { ...old, ARCHIE_SETTINGS: 'env', ARCHIE_PROBE: '1' };
  assert.deepEqual(withLiveSettings(rehearsal, { read: read({ SLACK_APP_ID: 'FILE' }) }), rehearsal);
});

test('withLiveSettings returns a copy and never writes into the input', { skip }, () => {
  const input = { SLACK_APP_ID: 'A111' };
  const out = withLiveSettings(input, { read: read({ SLACK_APP_ID: 'A222' }) });
  assert.equal(input.SLACK_APP_ID, 'A111');
  assert.notEqual(out, input);
});

// ---- Lead's trim: the Discord vault key stays an independent typed key
test('the launcher never invents ARCHIE_DISCORD_KEY (no derivation from the vault key)', { skip }, () => {
  const target = { ARCHIE_VAULT_KEY: Buffer.alloc(32, 7).toString('base64') };
  prepareEnv(target, { read: read({}) });
  assert.equal(target.ARCHIE_DISCORD_KEY, undefined);
  const typed = { ARCHIE_VAULT_KEY: target.ARCHIE_VAULT_KEY, ARCHIE_DISCORD_KEY: 'typed-value' };
  prepareEnv(typed, { read: read({}) });
  assert.equal(typed.ARCHIE_DISCORD_KEY, 'typed-value');
});

// ---- rollback must not quietly turn a revoked setting back on
test('a setting removed from the file does not come back from a stale environment value for a file-controlled switch', { skip }, () => {
  // The file turns separate users off. A rollback target (older image, no file) would read the environment, so the
  // environment must not still say "on" once a release has turned it off: the release plan has to clear it. Here we
  // pin the launcher's half: with a file present, the file's value is what runs.
  const env = withLiveSettings({ ARCHIE_SEPARATE_USERS: 'on' }, { read: read({ ARCHIE_SEPARATE_USERS: 'off' }) });
  assert.equal(env.ARCHIE_SEPARATE_USERS, 'off');
});

// ---- nothing secret in the shipped file or in errors
test('the shipped file holds no secret name and no key-shaped value', { skip }, async () => {
  const { readFileSync } = await import('node:fs');
  const text = readFileSync(join(root, 'deploy/live-settings.json'), 'utf8');
  const parsed = JSON.parse(text);
  assert.equal(liveSettingsProblem(parsed), null);
  for (const name of SECRETS) assert.ok(!text.includes(name), name);
  for (const person of ['slack:U', 'discord:']) assert.ok(!text.includes(person), 'no people ids in a publicly pullable image');
});
