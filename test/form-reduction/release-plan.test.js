// A normal release (an image update with a release settings file) needs no secrets action and sends no environment.
// Written from Lead's request after PR 142 landed; uses the plan module's own API (deploy/archil-plan.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { hostingPlan, serviceEnv, confirmHostingPlan, LIVE_SECRETS } from '../../deploy/archil-plan.js';
import { withReleaseSettings as release } from '../../deploy/live-settings.js';

const IMAGE = '521871a2339c050c85b6fc95cd1bdc3105fafa11d2a990c8cd485d5ee06c9f3d';
const FILE = {
  version: 1, revision: 3,
  env: { SLACK_APP_ID: 'A0TESTAPP01', SLACK_TEAM_ID: 'T0TESTTEAM01', SLACK_CLIENT_ID: '1234567890.1234567890', DISCORD_APP_ID: '', DISCORD_PUBLIC_KEY: '',
    ARCHIE_SANDBOX_IMAGE_ID: IMAGE, ARCHIE_GATE_PASSED_IMAGE_ID: IMAGE, ARCHIE_DB_POOL_MAX: '10', ARCHIE_SEPARATE_USERS: 'off', ARCHIE_OWN_APPS: 'off', ARCHIE_MACHINE_MB: '', ARCHIE_RELAY: 'off', ARCHIE_SIGN_IN: 'off', ARCHIE_PAGE_CHAT: 'off', ARCHIE_HOOKS: 'off', ARCHIE_EVENTS: 'off', ARCHIE_CONTACT: '' },
};
const live = () => ({
  mode: 'live', deployment: 'live', region: 'aws-us-west-2', keeper: true, apiKey: 'fake-operator-key',
  source: `ghcr.io/luca-archil/archie-bot/archie-host@sha256:${'b'.repeat(64)}`, registryAuth: { username: 'fixture', password: 'fake-pull-token' },
  sealKey: randomBytes(32).toString('base64'), backupKey: randomBytes(32).toString('base64'), migrationPolicy: 'backward-compatible',
  env: { ARCHIE_TOOLS_PEOPLE: 'slack:U01ABCDEFGH' },
});
const base = { state: {}, recordFile: '/private/test.json', revision: 'fixture' };

test('a live image update with a release file is action update, with no secrets action and no secret in the plan', () => {
  const cfg = release(live(), JSON.stringify(FILE));
  const plan = hostingPlan({ ...base, action: 'update', cfg });
  assert.equal(plan.action, 'update');
  assert.equal(plan.secrets, undefined, 'only the secrets action lists secrets');
  const text = JSON.stringify(plan);
  for (const name of LIVE_SECRETS) assert.ok(!text.includes(`"${name}"`), `${name} must not be named as something to send`);
  assert.doesNotMatch(text, /fake-operator-key|fake-pull-token/);
});

test('the update plan sends no plain setting from the release file as environment, and no secret', () => {
  const cfg = release(live(), JSON.stringify(FILE));
  const env = serviceEnv(cfg);
  for (const name of Object.keys(FILE.env)) assert.equal(env[name], undefined, `${name} comes from the image's file, not from the request`);
  for (const name of LIVE_SECRETS) assert.equal(env[name], undefined, name);
  assert.equal(env.ARCHIE_TOOLS_PEOPLE, 'slack:U01ABCDEFGH', 'the people list is the one plain value still sent');
});

test('the plan names the file it read and binds it: another file or revision is another fingerprint', () => {
  const a = hostingPlan({ ...base, action: 'update', cfg: release(live(), JSON.stringify(FILE)) });
  assert.notEqual(a.releaseSettings, 'none');
  assert.equal(a.releaseRevision, 3);
  const cfg = live();
  const b = hostingPlan({ ...base, action: 'update', cfg: release(cfg, JSON.stringify({ ...FILE, revision: 4 })) });
  const c = hostingPlan({ ...base, action: 'update', cfg: release(cfg, JSON.stringify({ ...FILE, env: { ...FILE.env, ARCHIE_DB_POOL_MAX: '12' } })) });
  assert.equal(new Set([a.fingerprint, b.fingerprint, c.fingerprint]).size, 3);
  assert.throws(() => confirmHostingPlan(a, b.fingerprint), /confirmed fingerprint/);
});

test('a live plan whose private settings disagree with the file is refused before any plan exists', () => {
  const cfg = live();
  cfg.env.SLACK_APP_ID = 'A0OTHERAPP1';
  assert.throws(() => release(cfg, JSON.stringify(FILE)), { reason: 'RELEASE_SETTINGS_MISMATCH' });
});

test('the secrets action is still its own, separate thing and only for a configured service', () => {
  const cfg = release(live(), JSON.stringify(FILE));
  assert.throws(() => hostingPlan({ ...base, action: 'secrets', cfg }), /Secrets go only to a configured live service/);
});
