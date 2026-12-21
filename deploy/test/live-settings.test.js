import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { deriveKey, DISCORD_VAULT_LABEL } from '@archie/core';
import { GATE_PASSED_IMAGE_IDS } from '../archil-plan.js';
import { liveSettingsProblem, prepareEnv, withDerivedKeys, withLiveSettings, SETTING_NAMES } from '../live-settings.js';

const [IMAGE, OLD_IMAGE] = GATE_PASSED_IMAGE_IDS;
const file = (env) => JSON.stringify({ version: 1, env });
const read = (env) => () => file(env);
const good = { ARCHIE_ALLOWED_PEOPLE: 'slack:U01ABCDEFGH discord:123456789012345678', ARCHIE_TOOLS_PEOPLE: 'slack:U01ABCDEFGH', SLACK_APP_ID: 'A01ABCDEFGH', SLACK_TEAM_ID: 'T01ABCDEFGH',
  SLACK_CLIENT_ID: '1234567890.1234567890', ARCHIE_SANDBOX_IMAGE_ID: IMAGE, ARCHIE_GATE_PASSED_IMAGE_ID: IMAGE, ARCHIE_DB_POOL_MAX: '10', ARCHIE_SEPARATE_USERS: 'off' };

test('the committed release settings file is valid', () => {
  const settings = JSON.parse(readFileSync(new URL('../live-settings.json', import.meta.url), 'utf8'));
  assert.equal(liveSettingsProblem(settings), null);
  assert.deepEqual(Object.keys(settings).sort(), ['env', 'version']);
});

test('release settings: the file wins for plain settings, the environment alone holds secrets', () => {
  const env = { ARCHIE_VAULT_KEY: 'vault', SLACK_BOT_TOKEN: 'xoxb-typed', ARCHIE_SANDBOX_IMAGE_ID: OLD_IMAGE, ARCHIE_GATE_PASSED_IMAGE_ID: OLD_IMAGE, ARCHIE_ALLOWED_PEOPLE: 'slack:UOLD', ARCHIE_PROBE: undefined };
  delete env.ARCHIE_PROBE;
  const out = withLiveSettings(env, { read: read(good) });
  assert.equal(out.ARCHIE_SANDBOX_IMAGE_ID, IMAGE);
  assert.equal(out.ARCHIE_ALLOWED_PEOPLE, good.ARCHIE_ALLOWED_PEOPLE);
  assert.equal(out.ARCHIE_SEPARATE_USERS, 'off');
  assert.equal(out.ARCHIE_VAULT_KEY, 'vault');
  assert.equal(out.SLACK_BOT_TOKEN, 'xoxb-typed');
  assert.equal(env.ARCHIE_ALLOWED_PEOPLE, 'slack:UOLD', 'the input is not changed');
});

test('release settings: no secret is accepted from the file, by name or by look', () => {
  for (const name of ['ARCHIE_VAULT_KEY', 'ARCHIE_DISCORD_KEY', 'ARCHIL_API_KEY', 'SLACK_BOT_TOKEN', 'SLACK_SIGNING_SECRET', 'SLACK_CLIENT_SECRET', 'DISCORD_BOT_TOKEN', 'DISCORD_CLIENT_SECRET', 'DATABASE_URL', 'ANTHROPIC_API_KEY', 'ARCHIE_PROBE', 'ARCHIE_SETTINGS']) {
    assert.equal(liveSettingsProblem({ version: 1, env: { [name]: 'x'.repeat(8) } }), name, name);
    assert.throws(() => withLiveSettings({}, { read: read({ [name]: 'x'.repeat(8) }) }), { code: 'LIVE_SETTINGS' });
  }
  const key = randomBytes(32).toString('base64');
  for (const value of [key, 'xoxb-1234-5678-abcdefgh', `key-${'a'.repeat(30)}`]) {
    assert.equal(liveSettingsProblem({ version: 1, env: { ...good, SLACK_CLIENT_ID: value } }), 'SLACK_CLIENT_ID');
    assert.equal(liveSettingsProblem({ version: 1, env: { ...good, ARCHIE_SEPARATE_USERS: value } }), 'ARCHIE_SEPARATE_USERS');
  }
  for (const text of ['x', '[]', '{"version":2,"env":{}}', '{"version":1}', '{"version":1,"env":[]}', '{"version":1,"env":{},"extra":1}']) {
    assert.throws(() => withLiveSettings({}, { read: () => text }), { code: 'LIVE_SETTINGS' }, text);
  }
  assert.ok(SETTING_NAMES.every((n) => !/KEY$|SECRET|TOKEN|DATABASE|PROBE/.test(n.replace('DISCORD_PUBLIC_KEY', ''))));
});

test('release settings: live refuses ARCHIE_PROBE and any image that did not pass the gate', () => {
  assert.throws(() => withLiveSettings({ ARCHIE_PROBE: 'isolation' }, { read: read(good) }), { code: 'LIVE_SETTINGS' });
  assert.throws(() => withLiveSettings({ ARCHIE_PROBE: 'slack-coloc' }, { read: read({}) }), { code: 'LIVE_SETTINGS' }, 'even a file with no settings');
  const other = 'f'.repeat(64);
  assert.equal(liveSettingsProblem({ version: 1, env: { ...good, ARCHIE_SANDBOX_IMAGE_ID: other, ARCHIE_GATE_PASSED_IMAGE_ID: other } }), 'ARCHIE_SANDBOX_IMAGE_ID');
  assert.equal(liveSettingsProblem({ version: 1, env: { ...good, ARCHIE_GATE_PASSED_IMAGE_ID: OLD_IMAGE } }), 'ARCHIE_SANDBOX_IMAGE_ID', 'the two must be the same');
  assert.equal(liveSettingsProblem({ version: 1, env: { ARCHIE_SANDBOX_IMAGE_ID: IMAGE } }), 'ARCHIE_SANDBOX_IMAGE_ID', 'one without the other');
  assert.equal(liveSettingsProblem({ version: 1, env: { ...good, ARCHIE_DB_POOL_MAX: '99' } }), 'ARCHIE_DB_POOL_MAX');
  assert.equal(liveSettingsProblem({ version: 1, env: { ...good, ARCHIE_TOOLS_PEOPLE: 'slack:UNOTALLOWED1' } }), 'ARCHIE_TOOLS_PEOPLE', 'a tools person must be allowed');
  assert.equal(liveSettingsProblem({ version: 1, env: { DISCORD_APP_ID: '123' } }), 'DISCORD_APP_ID');
});

test('release settings: an image without the file, or a rehearsal that keeps its own settings, runs with the current environment', () => {
  const env = { ARCHIE_PROBE: 'isolation', ARCHIE_SANDBOX_IMAGE_ID: 'x', ARCHIE_ALLOWED_PEOPLE: 'slack:U01ABCDEFGH' };
  assert.deepEqual(withLiveSettings(env, { read: () => null }), env);
  assert.deepEqual(withLiveSettings({ ...env, ARCHIE_SETTINGS: 'env' }, { read: read(good) }), { ...env, ARCHIE_SETTINGS: 'env' });
  // prepareEnv changes the target only when it succeeds.
  const target = { ARCHIE_PROBE: 'isolation' };
  assert.throws(() => prepareEnv(target, { read: read(good) }), { code: 'LIVE_SETTINGS' });
  assert.deepEqual(target, { ARCHIE_PROBE: 'isolation' });
  const ok = {};
  prepareEnv(ok, { read: read(good) });
  assert.equal(ok.ARCHIE_SANDBOX_IMAGE_ID, IMAGE);
});

test('derived key: stable, different per label and from the root, and a typed key wins', () => {
  const root = randomBytes(32).toString('base64');
  const a = deriveKey(root, DISCORD_VAULT_LABEL);
  assert.equal(a, deriveKey(root, DISCORD_VAULT_LABEL));
  assert.notEqual(a, deriveKey(root, 'archie another vault v1'));
  assert.notEqual(a, root);
  assert.notEqual(a, deriveKey(randomBytes(32).toString('base64'), DISCORD_VAULT_LABEL));
  assert.match(a, /^[A-Za-z0-9+/]{43}=$/);
  assert.equal(Buffer.from(a, 'base64').length, 32);
  // A fixed answer (checked against an independent HKDF), so the label or the method cannot change unnoticed: the Discord vault could not be opened afterwards.
  assert.equal(deriveKey(Buffer.alloc(32, 1).toString('base64'), DISCORD_VAULT_LABEL), 'jWvmOep2JjWEDCGDar9jsmzAf31xMdjzLtgTR7dVJHs=');
  assert.throws(() => deriveKey('short', DISCORD_VAULT_LABEL), { code: 'DERIVE_ROOT' });
  assert.throws(() => deriveKey(root, 'X'), { code: 'DERIVE_LABEL' });
  assert.equal(withDerivedKeys({ ARCHIE_VAULT_KEY: root }).ARCHIE_DISCORD_KEY, a);
  assert.equal(withDerivedKeys({ ARCHIE_VAULT_KEY: root, ARCHIE_DISCORD_KEY: 'typed' }).ARCHIE_DISCORD_KEY, 'typed');
  assert.equal(withDerivedKeys({}).ARCHIE_DISCORD_KEY, undefined);
  assert.equal(withDerivedKeys({ ARCHIE_VAULT_KEY: 'not a key' }).ARCHIE_DISCORD_KEY, undefined, 'a bad vault key fails where the vault is opened, not here');
});

test('the launcher stops a start that has the release file and a probe, and says why in codes only', () => {
  const release = new URL('../release.js', import.meta.url).pathname;
  const run = spawnSync(process.execPath, [release, 'start', 'a'.repeat(64)], { env: { PATH: process.env.PATH, ARCHIE_PROBE: 'isolation', ARCHIE_VAULT_FILE: '/nonexistent/keys.json' }, encoding: 'utf8', timeout: 20000 });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /stopped before serving \(A release with settings of its own runs no probe\)/);
});
