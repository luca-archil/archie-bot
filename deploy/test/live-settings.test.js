import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { GATE_PASSED_IMAGE_IDS, PRE_LOADER_HOST_IMAGES, serviceEnv } from '../archil-plan.js';
import { IMAGES_WITHOUT_RELAY } from '@archie/provision/image';
import { forApp } from '../start.js';
import { liveSettingsProblem, prepareEnv, withLiveSettings, withReleaseSettings, SETTING_NAMES } from '../live-settings.js';

const [IMAGE, OLD_IMAGE] = GATE_PASSED_IMAGE_IDS;
const doc = (env, revision = 1) => ({ version: 1, revision, env });
const file = (env) => JSON.stringify(doc(env));
const read = (env) => () => file(env);
const good = { SLACK_APP_ID: 'A01ABCDEFGH', SLACK_TEAM_ID: 'T01ABCDEFGH',
  SLACK_CLIENT_ID: '1234567890.1234567890', DISCORD_APP_ID: '', DISCORD_PUBLIC_KEY: '', ARCHIE_SANDBOX_IMAGE_ID: IMAGE, ARCHIE_GATE_PASSED_IMAGE_ID: IMAGE, ARCHIE_DB_POOL_MAX: '10', ARCHIE_SEPARATE_USERS: 'off', ARCHIE_OWN_APPS: 'off', ARCHIE_MACHINE_MB: '', ARCHIE_RELAY: 'off', ARCHIE_SIGN_IN: 'off', ARCHIE_PAGE_CHAT: 'off', ARCHIE_CONTACT: '', ARCHIE_HOOKS: 'off', ARCHIE_EVENTS: 'off' };

test('the example release settings file is complete and valid; main ships no live file of its own', () => {
  const settings = JSON.parse(readFileSync(new URL('../live-settings.example.json', import.meta.url), 'utf8'));
  assert.equal(liveSettingsProblem(settings), null);
  assert.deepEqual(Object.keys(settings).sort(), ['env', 'revision', 'version']);
  assert.deepEqual(Object.keys(settings.env).sort(), [...SETTING_NAMES].sort(), 'every name the loader knows is in it');
  // Main has no live file; a release branch adds the real one, which must then be complete, valid and revision 1 or higher.
  const live = new URL('../live-settings.json', import.meta.url);
  if (existsSync(live)) {
    const real = JSON.parse(readFileSync(live, 'utf8'));
    assert.equal(liveSettingsProblem(real), null);
    assert.ok(Number.isInteger(real.revision) && real.revision >= 1);
  }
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
    assert.equal(liveSettingsProblem(doc({ [name]: 'x'.repeat(8) })), 'UNKNOWN_NAME', name);
    assert.throws(() => withLiveSettings({}, { read: read({ [name]: 'x'.repeat(8) }) }), { code: 'LIVE_SETTINGS' });
  }
  const key = randomBytes(32).toString('base64');
  for (const value of [key, 'xoxb-1234-5678-abcdefgh', `key-${'a'.repeat(30)}`]) {
    assert.equal(liveSettingsProblem(doc({ ...good, SLACK_CLIENT_ID: value })), 'SLACK_CLIENT_ID');
    assert.equal(liveSettingsProblem(doc({ ...good, ARCHIE_SEPARATE_USERS: value })), 'ARCHIE_SEPARATE_USERS');
  }
  for (const text of ['x', '[]', '{"version":2,"env":{}}', '{"version":1,"revision":1}', '{"version":1,"revision":1,"env":[]}', '{"version":1,"revision":1,"env":{},"extra":1}']) {
    assert.throws(() => withLiveSettings({}, { read: () => text }), { code: 'LIVE_SETTINGS' }, text);
  }
  assert.ok(SETTING_NAMES.every((n) => !/KEY$|SECRET|TOKEN|DATABASE|PROBE/.test(n.replace('DISCORD_PUBLIC_KEY', ''))));
});

test('release settings: live refuses ARCHIE_PROBE and any image that did not pass the gate', () => {
  assert.throws(() => withLiveSettings({ ARCHIE_PROBE: 'isolation' }, { read: read(good) }), { code: 'LIVE_SETTINGS' });
  assert.throws(() => withLiveSettings({ ARCHIE_PROBE: 'slack-coloc' }, { read: read(good) }), { code: 'LIVE_SETTINGS' }, 'whatever the file holds');
  const other = 'f'.repeat(64);
  assert.equal(liveSettingsProblem(doc({ ...good, ARCHIE_SANDBOX_IMAGE_ID: other, ARCHIE_GATE_PASSED_IMAGE_ID: other })), 'ARCHIE_SANDBOX_IMAGE_ID');
  assert.equal(liveSettingsProblem(doc({ ...good, ARCHIE_GATE_PASSED_IMAGE_ID: OLD_IMAGE })), 'ARCHIE_SANDBOX_IMAGE_ID', 'the two must be the same');
  assert.equal(liveSettingsProblem(doc({ ...good, ARCHIE_DB_POOL_MAX: '99' })), 'ARCHIE_DB_POOL_MAX');
  assert.equal(liveSettingsProblem(doc({ ...good, DISCORD_APP_ID: '123' })), 'DISCORD_APP_ID', 'one of the Discord pair alone');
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
  const env = { ARCHIE_SEPARATE_USERS: 'off', ARCHIE_DB_POOL_MAX: '40', ARCHIE_SANDBOX_IMAGE_ID: OLD_IMAGE, ARCHIE_GATE_PASSED_IMAGE_ID: OLD_IMAGE, SLACK_APP_ID: 'AOLD' };
  // The file's value beats the environment's old copy; the environment's other plain names are dropped, not merged.
  const out = withLiveSettings(env, { read: read({ ...good, ARCHIE_SEPARATE_USERS: 'on' }) });
  assert.equal(out.ARCHIE_SEPARATE_USERS, 'on');
  assert.equal(out.ARCHIE_DB_POOL_MAX, '10');
  assert.equal(out.SLACK_APP_ID, good.SLACK_APP_ID);
  // A name deleted from the file, an unknown name, an empty file and a partial file all stop the start, in codes only.
  for (const name of SETTING_NAMES) {
    const partial = { ...good }; delete partial[name];
    assert.equal(liveSettingsProblem(doc(partial)), name, `missing ${name}`);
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
  // Run a copy of deploy/ without any live-settings.json, so the refusal is tested whether or not this checkout carries one.
  // The copy sits under node_modules (git-ignored) so its imports still resolve.
  const root = new URL('../../', import.meta.url).pathname;
  const dir = mkdtempSync(join(root, 'node_modules', '.release-copy-'));
  try {
    cpSync(join(root, 'deploy'), join(dir, 'deploy'), { recursive: true, filter: (src) => !/[\\/]live-settings\.json$/.test(src) });
    assert.equal(existsSync(join(dir, 'deploy', 'live-settings.json')), false);
    mkdirSync(join(dir, 'logs'));
    const run = spawnSync(process.execPath, [join(dir, 'deploy', 'release.js'), 'start', 'a'.repeat(64)], { env: { PATH: process.env.PATH, ARCHIE_PROBE: 'isolation', ARCHIE_VAULT_FILE: '/nonexistent/keys.json', ARCHIE_LOG_DIR: join(dir, 'logs') }, encoding: 'utf8', timeout: 20000 });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /stopped before serving \(The release settings file is missing\)/);
    const [day] = readdirSync(join(dir, 'logs'));
    assert.match(readFileSync(join(dir, 'logs', day), 'utf8'), /^\S+Z start: stopped before serving \(The release settings file is missing\)\n$/, 'the operator reads the same line in the day log');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('isolation is not a setting: the file can turn separate users on, never off over a service that has them on', () => {
  const on = { ARCHIE_SEPARATE_USERS: 'on' };
  assert.throws(() => withLiveSettings(on, { read: read({ ...good, ARCHIE_SEPARATE_USERS: 'off' }) }), { code: 'LIVE_SETTINGS', message: /\(ARCHIE_SEPARATE_USERS\)/ });
  assert.equal(withLiveSettings(on, { read: read({ ...good, ARCHIE_SEPARATE_USERS: 'on' }) }).ARCHIE_SEPARATE_USERS, 'on');
  assert.equal(withLiveSettings({}, { read: read({ ...good, ARCHIE_SEPARATE_USERS: 'on' }) }).ARCHIE_SEPARATE_USERS, 'on');
  assert.equal(withLiveSettings({}, { read: read({ ...good, ARCHIE_SEPARATE_USERS: 'off' }) }).ARCHIE_SEPARATE_USERS, 'off', 'a service without it may stay without it');
});

test('startup errors carry only fixed codes: an unknown or private-looking field name is never printed', () => {
  const name = 'my-private-note-for-luca';
  assert.throws(() => withLiveSettings({}, { read: read({ ...good, [name]: 'x' }) }), (error) => error.code === 'LIVE_SETTINGS' && !error.message.includes(name) && /UNKNOWN_NAME/.test(error.message));
});

test('Slack ids must have their real shape, not any short text', () => {
  for (const [name, bad] of [['SLACK_APP_ID', 'abc'], ['SLACK_APP_ID', 'T01ABCDEFGH'], ['SLACK_TEAM_ID', 'A01ABCDEFGH'], ['SLACK_TEAM_ID', 'my team'], ['SLACK_CLIENT_ID', 'client'], ['SLACK_CLIENT_ID', '123']]) {
    assert.equal(liveSettingsProblem(doc({ ...good, [name]: bad })), name, `${name} ${bad}`);
  }
  assert.equal(liveSettingsProblem(doc(good)), null);
  assert.equal(liveSettingsProblem({ ...doc(good), revision: 0 }), 'revision');
  assert.equal(liveSettingsProblem({ version: 1, env: good }), 'revision');
});

const cfgOf = (env = {}) => ({ mode: 'live', env });
test('the plan, the secret prompts and the start read one release file (withReleaseSettings)', () => {
  const text = JSON.stringify(doc({ ...good, DISCORD_APP_ID: '123456789012345678', DISCORD_PUBLIC_KEY: 'a'.repeat(64) }));
  const cfg = withReleaseSettings(cfgOf(), text);
  assert.equal(cfg.env.DISCORD_APP_ID, '123456789012345678', 'Discord on in the file alone turns its prompts on');
  assert.equal(cfg.env.ARCHIE_SANDBOX_IMAGE_ID, IMAGE, 'the preview shows the file\'s image');
  assert.match(cfg.releaseSettings, /^[a-f0-9]{64}$/);
  assert.equal(cfg.releaseRevision, 1);
  assert.notEqual(withReleaseSettings(cfgOf(), JSON.stringify(doc(good, 2))).releaseSettings, withReleaseSettings(cfgOf(), JSON.stringify(doc(good, 1))).releaseSettings);
  // A private setting that differs from the file is refused, in both directions, before any write.
  assert.throws(() => withReleaseSettings(cfgOf({ ARCHIE_SANDBOX_IMAGE_ID: OLD_IMAGE, ARCHIE_GATE_PASSED_IMAGE_ID: OLD_IMAGE }), file(good)), { reason: 'RELEASE_SETTINGS_MISMATCH' });
  assert.throws(() => withReleaseSettings(cfgOf({ DISCORD_APP_ID: '123456789012345678', DISCORD_PUBLIC_KEY: 'a'.repeat(64) }), file(good)), { reason: 'RELEASE_SETTINGS_MISMATCH' }, 'env on while the file turns it off');
  assert.equal(withReleaseSettings(cfgOf({ ARCHIE_SANDBOX_IMAGE_ID: IMAGE, ARCHIE_GATE_PASSED_IMAGE_ID: IMAGE }), file(good)).env.ARCHIE_SANDBOX_IMAGE_ID, IMAGE, 'the same value is fine');
  // A missing or invalid file refuses a live plan; a rehearsal and a health-only plan need none.
  assert.throws(() => withReleaseSettings(cfgOf(), null), { reason: 'RELEASE_SETTINGS' });
  assert.throws(() => withReleaseSettings(cfgOf(), '{'), { reason: 'RELEASE_SETTINGS' });
  assert.throws(() => withReleaseSettings(cfgOf(), file({})), { reason: 'RELEASE_SETTINGS' });
  const rehearsal = { mode: 'test', env: {} };
  assert.equal(withReleaseSettings(rehearsal, null), rehearsal);
  const health = { mode: 'live', healthOnly: true, env: {} };
  assert.equal(withReleaseSettings(health, null), health);
});

test('the start records the hash of the file it read, and nothing from the environment can stand in for it', async () => {
  const { createHash } = await import('node:crypto');
  const text = file(good);
  const out = withLiveSettings({ ARCHIE_RELEASE_SETTINGS: 'f'.repeat(64) }, { read: () => text });
  assert.equal(out.ARCHIE_RELEASE_SETTINGS, createHash('sha256').update(text).digest('hex'));
  assert.equal(withLiveSettings({ ARCHIE_SETTINGS: 'env' }, { read: () => text }).ARCHIE_RELEASE_SETTINGS, undefined, 'a rehearsal records env');
});

test('release settings: own Discord apps are named in every file, on or off, and on only with separate users', () => {
  const without = { ...good };
  delete without.ARCHIE_OWN_APPS;
  assert.equal(liveSettingsProblem(doc(without)), 'ARCHIE_OWN_APPS', 'a file must say');
  for (const value of ['', 'yes', 'ON']) assert.equal(liveSettingsProblem(doc({ ...good, ARCHIE_SEPARATE_USERS: 'on', ARCHIE_OWN_APPS: value })), 'ARCHIE_OWN_APPS');
  assert.equal(liveSettingsProblem(doc({ ...good, ARCHIE_OWN_APPS: 'on' })), 'ARCHIE_OWN_APPS', 'not without separate users');
  const both = { ...good, DISCORD_APP_ID: '1'.repeat(18), DISCORD_PUBLIC_KEY: 'a'.repeat(64), ARCHIE_SEPARATE_USERS: 'on', ARCHIE_OWN_APPS: 'on' };
  assert.equal(liveSettingsProblem(doc({ ...both, DISCORD_APP_ID: '', DISCORD_PUBLIC_KEY: '' })), 'ARCHIE_OWN_APPS', 'not without Discord: its key would never be asked for');
  assert.equal(withLiveSettings({}, { read: read(both) }).ARCHIE_OWN_APPS, 'on');
  // The way back: separate users stay on, own apps go off, whatever the service's environment says.
  const back = withLiveSettings({ ARCHIE_SEPARATE_USERS: 'on', ARCHIE_OWN_APPS: 'on' }, { read: read({ ...both, ARCHIE_OWN_APPS: 'off' }) });
  assert.deepEqual([back.ARCHIE_SEPARATE_USERS, back.ARCHIE_OWN_APPS], ['on', 'off']);
});

test("release settings: the machine's size is named in every file, empty (not counted on) or in MiB, and only the file can say it", () => {
  const without = { ...good };
  delete without.ARCHIE_MACHINE_MB;
  assert.equal(liveSettingsProblem(doc(without)), 'ARCHIE_MACHINE_MB', 'a file must say');
  for (const value of ['off', '0', '8', '999', '08192', '8192.0', ' 8192', '8GB', '-8192', '8589934592']) assert.equal(liveSettingsProblem(doc({ ...good, ARCHIE_MACHINE_MB: value })), 'ARCHIE_MACHINE_MB', value);
  const typed = { ARCHIE_MACHINE_MB: '16384' };
  assert.equal(withLiveSettings(typed, { read: read({ ...good, ARCHIE_MACHINE_MB: '8192' }) }).ARCHIE_MACHINE_MB, '8192');
  assert.equal('ARCHIE_MACHINE_MB' in withLiveSettings(typed, { read: read(good) }), false, 'empty: the old copy in the environment is dropped');
  // On live it goes only by the file: the operator never sends it as environment.
  const cfg = withReleaseSettings(cfgOf(), file({ ...good, ARCHIE_MACHINE_MB: '8192' }));
  assert.equal(cfg.env.ARCHIE_MACHINE_MB, '8192');
  assert.equal('ARCHIE_MACHINE_MB' in serviceEnv(cfg), false);
  assert.throws(() => withReleaseSettings(cfgOf({ ARCHIE_MACHINE_MB: '8192' }), file(good)), { reason: 'RELEASE_SETTINGS_MISMATCH' });
  // The web program, which makes the pictures, is told; the gateway, which faces the internet, is not.
  const env = { ARCHIE_MACHINE_MB: '8192' };
  assert.equal(forApp('web', env, [], true).ARCHIE_MACHINE_MB, '8192');
  assert.equal('ARCHIE_MACHINE_MB' in forApp('gateway', env, [], true), false);
});

test('release settings: the tool relay is said in every file, off, clean or on, and only off with an image from before it', () => {
  const without = { ...good };
  delete without.ARCHIE_RELAY;
  assert.equal(liveSettingsProblem(doc(without)), 'ARCHIE_RELAY', 'a file must say');
  for (const value of ['', 'yes', 'ON', ' on', 'Clean']) assert.equal(liveSettingsProblem(doc({ ...good, ARCHIE_RELAY: value })), 'ARCHIE_RELAY', value);
  for (const image of GATE_PASSED_IMAGE_IDS) {
    for (const value of ['clean', 'on']) {
      const file = doc({ ...good, ARCHIE_SANDBOX_IMAGE_ID: image, ARCHIE_GATE_PASSED_IMAGE_ID: image, ARCHIE_RELAY: value });
      assert.equal(liveSettingsProblem(file), IMAGES_WITHOUT_RELAY.includes(image) ? 'ARCHIE_RELAY' : null, `${value} ${image}`);
    }
  }
  // Only the file can turn it on: the environment's old copy is dropped, and the operator never sends one.
  assert.equal(withLiveSettings({ ARCHIE_RELAY: 'on' }, { read: read(good) }).ARCHIE_RELAY, 'off');
  assert.equal('ARCHIE_RELAY' in serviceEnv(withReleaseSettings(cfgOf(), file(good))), false);
  assert.throws(() => withReleaseSettings(cfgOf({ ARCHIE_RELAY: 'on' }), file(good)), { reason: 'RELEASE_SETTINGS_MISMATCH' });
  // The web program answers the relay and the worker makes the grants; the gateway has no part in it.
  for (const separate of [true, false]) {
    for (const name of ['web', 'worker']) assert.equal(forApp(name, { ARCHIE_RELAY: 'on' }, [], separate).ARCHIE_RELAY, 'on');
    assert.equal('ARCHIE_RELAY' in forApp('gateway', { ARCHIE_RELAY: 'on' }, [], separate), false);
    // It gets one word for its form with a bot's tools, from the launcher only, and never the contact in it.
    const word = (env) => forApp('gateway', { ARCHIE_TOOLS_HERE: 'from-outside', ...env }, [], separate).ARCHIE_TOOLS_HERE;
    assert.deepEqual([{}, { ARCHIE_RELAY: 'off' }, { ARCHIE_RELAY: 'clean' }, { ARCHIE_RELAY: 'on' }, { ARCHIE_RELAY: 'on', ARCHIE_CONTACT: 'ops@archie.example' }].map(word), [undefined, undefined, 'clean', 'on', 'everyday']);
  }
});

test('release settings: the chat on the page is said in every file, on or off, and all three programs turn on with it', () => {
  const without = { ...good };
  delete without.ARCHIE_PAGE_CHAT;
  assert.equal(liveSettingsProblem(doc(without)), 'ARCHIE_PAGE_CHAT', 'a file must say');
  for (const value of ['', 'yes', 'ON', ' on']) assert.equal(liveSettingsProblem(doc({ ...good, ARCHIE_PAGE_CHAT: value })), 'ARCHIE_PAGE_CHAT', value);
  assert.equal(liveSettingsProblem(doc({ ...good, ARCHIE_PAGE_CHAT: 'on' })), null);
  assert.equal(withLiveSettings({ ARCHIE_PAGE_CHAT: 'on' }, { read: read(good) }).ARCHIE_PAGE_CHAT, 'off', 'the environment\'s old copy counts for nothing');
  assert.throws(() => withReleaseSettings(cfgOf({ ARCHIE_PAGE_CHAT: 'on' }), file(good)), { reason: 'RELEASE_SETTINGS_MISMATCH' });
  for (const separate of [true, false]) for (const name of ['web', 'gateway', 'worker']) assert.equal(forApp(name, { ARCHIE_PAGE_CHAT: 'on' }, [], separate).ARCHIE_PAGE_CHAT, 'on', name);
});

test('release settings: the owner\'s sign-in is said in every file, on or off, and only the web program turns on with it', () => {
  const without = { ...good };
  delete without.ARCHIE_SIGN_IN;
  assert.equal(liveSettingsProblem(doc(without)), 'ARCHIE_SIGN_IN', 'a file must say');
  for (const value of ['', 'yes', 'ON', ' on']) assert.equal(liveSettingsProblem(doc({ ...good, ARCHIE_SIGN_IN: value })), 'ARCHIE_SIGN_IN', value);
  assert.equal(liveSettingsProblem(doc({ ...good, ARCHIE_SIGN_IN: 'on' })), null);
  assert.equal(withLiveSettings({ ARCHIE_SIGN_IN: 'on' }, { read: read(good) }).ARCHIE_SIGN_IN, 'off', 'the environment\'s old copy counts for nothing');
  assert.throws(() => withReleaseSettings(cfgOf({ ARCHIE_SIGN_IN: 'on' }), file(good)), { reason: 'RELEASE_SETTINGS_MISMATCH' });
  for (const separate of [true, false]) {
    assert.equal(forApp('web', { ARCHIE_SIGN_IN: 'on' }, [], separate).ARCHIE_SIGN_IN, 'on');
    assert.equal('ARCHIE_SIGN_IN' in forApp('gateway', { ARCHIE_SIGN_IN: 'on' }, [], separate), false);
  }
});

test('release settings: the links that wake a bot are said in every file, on or off, and the gateway hears nothing of them', () => {
  const without = { ...good };
  delete without.ARCHIE_HOOKS;
  assert.equal(liveSettingsProblem(doc(without)), 'ARCHIE_HOOKS', 'a file must say');
  for (const value of ['', 'yes', 'ON', ' on']) assert.equal(liveSettingsProblem(doc({ ...good, ARCHIE_HOOKS: value })), 'ARCHIE_HOOKS', value);
  for (const relay of ['off', 'clean']) assert.equal(liveSettingsProblem(doc({ ...good, ARCHIE_HOOKS: 'on', ARCHIE_RELAY: relay })), 'ARCHIE_HOOKS', 'only where a run can be kept from connected tools');
  assert.equal(liveSettingsProblem(doc({ ...good, ARCHIE_HOOKS: 'on', ARCHIE_RELAY: 'on' })), null);
  assert.equal(withLiveSettings({ ARCHIE_HOOKS: 'on' }, { read: read(good) }).ARCHIE_HOOKS, 'off', 'the environment\'s old copy counts for nothing');
  assert.throws(() => withReleaseSettings(cfgOf({ ARCHIE_HOOKS: 'on' }), file(good)), { reason: 'RELEASE_SETTINGS_MISMATCH' });
  for (const separate of [true, false]) {
    assert.equal(forApp('web', { ARCHIE_HOOKS: 'on' }, [], separate).ARCHIE_HOOKS, 'on');
    assert.equal('ARCHIE_HOOKS' in forApp('gateway', { ARCHIE_HOOKS: 'on' }, [], separate), false);
  }
});

test('release settings: waking on mail, reviews and meetings is said in every file, on or off, and the gateway hears nothing of it', () => {
  const without = { ...good };
  delete without.ARCHIE_EVENTS;
  assert.equal(liveSettingsProblem(doc(without)), 'ARCHIE_EVENTS', 'a file must say');
  for (const value of ['', 'yes', 'ON', ' on']) assert.equal(liveSettingsProblem(doc({ ...good, ARCHIE_EVENTS: value })), 'ARCHIE_EVENTS', value);
  for (const relay of ['off', 'clean']) assert.equal(liveSettingsProblem(doc({ ...good, ARCHIE_EVENTS: 'on', ARCHIE_RELAY: relay })), 'ARCHIE_EVENTS', 'only where a run can be kept from connected tools');
  assert.equal(liveSettingsProblem(doc({ ...good, ARCHIE_EVENTS: 'on', ARCHIE_RELAY: 'on' })), null);
  assert.equal(withLiveSettings({ ARCHIE_EVENTS: 'on' }, { read: read(good) }).ARCHIE_EVENTS, 'off', 'the environment\'s old copy counts for nothing');
  assert.throws(() => withReleaseSettings(cfgOf({ ARCHIE_EVENTS: 'on' }), file(good)), { reason: 'RELEASE_SETTINGS_MISMATCH' });
  for (const separate of [true, false]) {
    for (const app of ['web', 'worker']) assert.equal(forApp(app, { ARCHIE_EVENTS: 'on' }, [], separate).ARCHIE_EVENTS, 'on', app);
    assert.equal('ARCHIE_EVENTS' in forApp('gateway', { ARCHIE_EVENTS: 'on' }, [], separate), false);
  }
});

test('release settings: a contact is said in every file, empty or a page or an address, and the gateway never gets it', async () => {
  const { validContact } = await import('@archie/connectors');
  const without = { ...good };
  delete without.ARCHIE_CONTACT;
  assert.equal(liveSettingsProblem(doc(without)), 'ARCHIE_CONTACT', 'a file must say');
  assert.equal(liveSettingsProblem(doc(good)), null, 'empty is off');
  for (const value of ['https://archie.example/about', 'ops@archie.example']) {
    assert.equal(liveSettingsProblem(doc({ ...good, ARCHIE_CONTACT: value })), null, value);
    assert.equal(validContact(value), true, 'the app takes it too');
  }
  for (const value of ['yes', 'http://archie.example', 'ops@archie', 'a b@archie.example', 'https://archie.example/(x)', 'https://', 'https://sam:pw@archie.example/', 'https://archie.example/?key=1', 'https://archie.example/#key']) {
    assert.equal(liveSettingsProblem(doc({ ...good, ARCHIE_CONTACT: value })), 'ARCHIE_CONTACT', value);
    assert.equal(validContact(value), false, value);
  }
  assert.equal('ARCHIE_CONTACT' in withLiveSettings({ ARCHIE_CONTACT: 'old@archie.example' }, { read: read(good) }), false, 'the old copy in the environment is dropped');
  for (const separate of [true, false]) {
    for (const name of ['web', 'worker']) assert.equal(forApp(name, { ARCHIE_CONTACT: 'ops@archie.example' }, [], separate).ARCHIE_CONTACT, 'ops@archie.example');
    assert.equal('ARCHIE_CONTACT' in forApp('gateway', { ARCHIE_CONTACT: 'ops@archie.example' }, [], separate), false);
  }
});
