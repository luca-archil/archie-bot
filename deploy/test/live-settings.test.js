import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { GATE_PASSED_IMAGE_IDS, PRE_LOADER_HOST_IMAGES } from '../archil-plan.js';
import { liveSettingsProblem, prepareEnv, withLiveSettings, SETTING_NAMES } from '../live-settings.js';

const [IMAGE, OLD_IMAGE] = GATE_PASSED_IMAGE_IDS;
const file = (env) => JSON.stringify({ version: 1, env });
const read = (env) => () => file(env);
const good = { SLACK_APP_ID: 'A01ABCDEFGH', SLACK_TEAM_ID: 'T01ABCDEFGH',
  SLACK_CLIENT_ID: '1234567890.1234567890', DISCORD_APP_ID: '', DISCORD_PUBLIC_KEY: '', ARCHIE_SANDBOX_IMAGE_ID: IMAGE, ARCHIE_GATE_PASSED_IMAGE_ID: IMAGE, ARCHIE_DB_POOL_MAX: '10', ARCHIE_SEPARATE_USERS: 'off' };

test('the example release settings file is complete and valid; main ships no live file of its own', () => {
  const settings = JSON.parse(readFileSync(new URL('../live-settings.example.json', import.meta.url), 'utf8'));
  assert.equal(liveSettingsProblem(settings), null);
  assert.deepEqual(Object.keys(settings).sort(), ['env', 'version']);
  assert.deepEqual(Object.keys(settings.env).sort(), [...SETTING_NAMES].sort(), 'every name the loader knows is in it');
  assert.equal(existsSync(new URL('../live-settings.json', import.meta.url)), false, 'a release branch adds the real file');
});

test('release settings: the file wins for plain settings, the environment alone holds secrets', () => {
  const env = { ARCHIE_VAULT_KEY: 'vault', SLACK_BOT_TOKEN: 'xoxb-typed', ARCHIE_SANDBOX_IMAGE_ID: OLD_IMAGE, ARCHIE_GATE_PASSED_IMAGE_ID: OLD_IMAGE, ARCHIE_ALLOWED_PEOPLE: 'slack:UOLD' };
  const out = withLiveSettings(env, { read: read(good) });
  assert.equal(out.ARCHIE_SANDBOX_IMAGE_ID, IMAGE);
  assert.equal(out.ARCHIE_ALLOWED_PEOPLE, 'slack:UOLD', 'the people lists stay in the environment');
  assert.equal(out.ARCHIE_SEPARATE_USERS, 'off');
  assert.equal(out.ARCHIE_VAULT_KEY, 'vault');
  assert.equal(out.SLACK_BOT_TOKEN, 'xoxb-typed');
  assert.equal(env.ARCHIE_SANDBOX_IMAGE_ID, OLD_IMAGE, 'the input is not changed');
});

test('release settings: no secret is accepted from the file, by name or by look', () => {
  for (const name of ['ARCHIE_VAULT_KEY', 'ARCHIE_DISCORD_KEY', 'ARCHIE_ALLOWED_PEOPLE', 'ARCHIE_TOOLS_PEOPLE', 'ARCHIL_API_KEY', 'SLACK_BOT_TOKEN', 'SLACK_SIGNING_SECRET', 'SLACK_CLIENT_SECRET', 'DISCORD_BOT_TOKEN', 'DISCORD_CLIENT_SECRET', 'DATABASE_URL', 'ANTHROPIC_API_KEY', 'ARCHIE_PROBE', 'ARCHIE_SETTINGS']) {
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
  assert.throws(() => withLiveSettings({ ARCHIE_PROBE: 'slack-coloc' }, { read: read(good) }), { code: 'LIVE_SETTINGS' }, 'whatever the file holds');
  const other = 'f'.repeat(64);
  assert.equal(liveSettingsProblem({ version: 1, env: { ...good, ARCHIE_SANDBOX_IMAGE_ID: other, ARCHIE_GATE_PASSED_IMAGE_ID: other } }), 'ARCHIE_SANDBOX_IMAGE_ID');
  assert.equal(liveSettingsProblem({ version: 1, env: { ...good, ARCHIE_GATE_PASSED_IMAGE_ID: OLD_IMAGE } }), 'ARCHIE_SANDBOX_IMAGE_ID', 'the two must be the same');
  assert.equal(liveSettingsProblem({ version: 1, env: { ...good, ARCHIE_DB_POOL_MAX: '99' } }), 'ARCHIE_DB_POOL_MAX');
  assert.equal(liveSettingsProblem({ version: 1, env: { ...good, DISCORD_APP_ID: '123' } }), 'DISCORD_APP_ID', 'one of the Discord pair alone');
});

test('release settings: a rehearsal that says ARCHIE_SETTINGS=env keeps its environment; anything else needs the file', () => {
  const env = { ARCHIE_PROBE: 'isolation', ARCHIE_SANDBOX_IMAGE_ID: 'x', ARCHIE_ALLOWED_PEOPLE: 'slack:U01ABCDEFGH' };
  assert.throws(() => withLiveSettings(env, { read: () => null }), { code: 'LIVE_SETTINGS', message: /missing/ }, 'no file');
  assert.deepEqual(withLiveSettings({ ...env, ARCHIE_SETTINGS: 'env' }, { read: read(good) }), { ...env, ARCHIE_SETTINGS: 'env' });
  // prepareEnv changes the target only when it succeeds.
  const target = { ARCHIE_PROBE: 'isolation' };
  assert.throws(() => prepareEnv(target, { read: read(good) }), { code: 'LIVE_SETTINGS' });
  assert.deepEqual(target, { ARCHIE_PROBE: 'isolation' });
  const ok = {};
  prepareEnv(ok, { read: read(good) });
  assert.equal(ok.ARCHIE_SANDBOX_IMAGE_ID, IMAGE);
});

test('rollback and revival: a file must name every setting, so deleting a line cannot bring the environment\'s old copy back', () => {
  const env = { ARCHIE_SEPARATE_USERS: 'on', ARCHIE_DB_POOL_MAX: '40', ARCHIE_SANDBOX_IMAGE_ID: OLD_IMAGE, ARCHIE_GATE_PASSED_IMAGE_ID: OLD_IMAGE, SLACK_APP_ID: 'AOLD' };
  // A setting the file turns off beats the environment's old 'on'; the environment's other plain names are dropped, not merged.
  const out = withLiveSettings(env, { read: read({ ...good, ARCHIE_SEPARATE_USERS: 'off' }) });
  assert.equal(out.ARCHIE_SEPARATE_USERS, 'off');
  assert.equal(out.ARCHIE_DB_POOL_MAX, '10');
  assert.equal(out.SLACK_APP_ID, good.SLACK_APP_ID);
  // A name deleted from the file, an unknown name, an empty file and a partial file all stop the start, in codes only.
  for (const name of SETTING_NAMES) {
    const partial = { ...good }; delete partial[name];
    assert.equal(liveSettingsProblem({ version: 1, env: partial }), name, `missing ${name}`);
    assert.throws(() => withLiveSettings(env, { read: read(partial) }), { code: 'LIVE_SETTINGS', message: new RegExp(`\\(${name}\\)`) }, `missing ${name}`);
  }
  for (const text of [file({}), file({ ARCHIE_SEPARATE_USERS: 'off' }), file({ ...good, ARCHIE_NEW_THING: 'on' }), '', '{}']) {
    assert.throws(() => withLiveSettings(env, { read: () => text }), { code: 'LIVE_SETTINGS' }, text);
  }
  // The Discord pair empty means Discord is off, and the environment's old copy of it is dropped too.
  const discord = withLiveSettings({ DISCORD_APP_ID: '123456789012345678', DISCORD_PUBLIC_KEY: 'a'.repeat(64) }, { read: read(good) });
  assert.equal(discord.DISCORD_APP_ID, undefined);
  assert.equal(discord.DISCORD_PUBLIC_KEY, undefined);
});

test('the plan floor list is well formed', () => {
  assert.ok(PRE_LOADER_HOST_IMAGES.length > 10);
  assert.ok(PRE_LOADER_HOST_IMAGES.every((d) => /^[a-f0-9]{64}$/.test(d)));
  assert.equal(new Set(PRE_LOADER_HOST_IMAGES).size, PRE_LOADER_HOST_IMAGES.length);
});

test('the real launcher stops a live start with no release file, and says why in codes only', () => {
  const release = new URL('../release.js', import.meta.url).pathname;
  const run = spawnSync(process.execPath, [release, 'start', 'a'.repeat(64)], { env: { PATH: process.env.PATH, ARCHIE_PROBE: 'isolation', ARCHIE_VAULT_FILE: '/nonexistent/keys.json' }, encoding: 'utf8', timeout: 20000 });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /stopped before serving \(The release settings file is missing\)/);
});
