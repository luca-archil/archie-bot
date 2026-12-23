import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('../..', import.meta.url));
const source = (c) => `ghcr.io/luca-archil/archie-bot/archie-host@sha256:${c.repeat(64)}`;

// The operator's real entry point, run as for live: from a committed checkout with a release file, on a sealed record in a file, with the
// real registry check. Only the network is a stand-in: the registry is down, and Archil and the database are objects here.
async function live(t, { settings = {}, separateUsers = 'off' } = {}) {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'archie-operator-')));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const checkout = join(folder, 'checkout');
  const journal = join(folder, 'private');
  await mkdir(checkout);
  await mkdir(journal, { mode: 0o700 });
  await cp(join(root, 'deploy'), join(checkout, 'deploy'), { recursive: true, filter: (path) => !path.includes('/deploy/test') });
  await cp(join(root, 'package.json'), join(checkout, 'package.json'));
  await symlink(join(root, 'node_modules'), join(checkout, 'node_modules'));
  const release = JSON.parse(await readFile(join(root, 'deploy/live-settings.example.json'), 'utf8'));
  release.env.ARCHIE_SEPARATE_USERS = separateUsers;
  await writeFile(join(checkout, 'deploy/live-settings.json'), JSON.stringify(release));
  const git = (args) => execFileSync('git', args, { cwd: checkout, env: { PATH: process.env.PATH }, stdio: 'ignore' });
  git(['init', '--quiet']);
  git(['add', 'deploy', 'package.json']);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'fixture']);
  const from = (name) => import(pathToFileURL(join(checkout, 'deploy', name)));
  const [{ runHostingOperation }, { createArchilDeployment, deploymentRecord }, { authenticatedRecord, hostingPlan }, { withReleaseSettings }] = await Promise.all(
    ['archil-operator.js', 'archil.js', 'archil-plan.js', 'live-settings.js'].map(from));

  const image = release.env.ARCHIE_SANDBOX_IMAGE_ID;
  const cfg = { mode: 'live', deployment: 'live', region: 'aws-us-west-2', keeper: false, apiKey: 'fake-operator-key', sealKey: randomBytes(32).toString('base64'),
    backupKey: randomBytes(32).toString('base64'), source: source('b'), env: { ARCHIE_SANDBOX_IMAGE_ID: image, ARCHIE_GATE_PASSED_IMAGE_ID: image }, migrationPolicy: 'backward-compatible', ...settings };
  const settingsFile = join(journal, 'settings.json');
  const recordFile = join(journal, 'record.json');
  await writeFile(settingsFile, JSON.stringify(cfg), { mode: 0o600 });
  const record = () => authenticatedRecord(deploymentRecord(recordFile), cfg);
  const seal = async (state) => {
    const sealed = record();
    await sealed.read();
    Object.assign(sealed.entries, { image: { id: 'img-old', source: source('a') }, database: { id: 'db-1' }, ...(state.replacementImage ? { replacementImage: { id: 'img-new', source: source('b') } } : {}) });
    await sealed.write({ image: 'img-old', source: source('a'), database: 'db-1', data: 'disk-1', app: 'app-1', configured: true, ...state });
  };

  const asked = [];
  const registry = globalThis.fetch;
  globalThis.fetch = async (url) => { asked.push(String(url)); throw new Error('registry down'); };
  t.after(() => { globalThis.fetch = registry; });
  const log = console.log;
  console.log = () => {}; // the plan
  t.after(() => { console.log = log; });

  const app = { imageId: 'img-new', hostname: 'app.fixture.example' };
  const ended = [];
  let operated = 0;
  const update = async () => {
    const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: checkout, env: { PATH: process.env.PATH }, encoding: 'utf8' }).trim();
    const plan = hostingPlan({ action: 'update', cfg: withReleaseSettings(cfg, JSON.stringify(release), 'update'), state: await record().read(), recordFile, revision });
    const run = runHostingOperation({ action: 'update', settingsFile, recordFile, confirmed: plan.fingerprint,
      operate: ({ record: sealed, cfg: confirmed }) => {
        operated += 1;
        return createArchilDeployment({ record: sealed, region: confirmed.region, checkHealth: async () => true, maintenance: {},
          logins: { end: async ({ attempt }) => { ended.push(attempt); return { ended: 3 }; } },
          resources: { async preflight() {}, async getService() { return app; }, async getDatabase() { return { connectionString: 'postgres://stand-in' }; },
            async updateApp(options) { Object.assign(app, options); }, finishImage() {} } }).update(confirmed);
      } });
    return { plan, error: await run.then(() => null, (error) => error) };
  };
  const check = (operate) => runHostingOperation({ action: 'isolation-check', settingsFile, recordFile, operate }).then((result) => ({ result }), (error) => ({ error }));
  const preview = async (action) => {
    const shown = [];
    console.log = (text) => shown.push(text);
    await runHostingOperation({ action, planOnly: true, settingsFile, recordFile });
    return JSON.parse(shown[0]);
  };
  return { preview, check, seal, update, app, asked, ended, operated: () => operated, read: () => record().read() };
}
const attempt = 'c'.repeat(32);
const loginSwitch = { attempt, place: { system: '1', oid: '2', name: 'archie', schema: 'public' }, state: 'open' };

test('the operator takes an unfinished first switch back while the registry is down', async (t) => {
  const f = await live(t);
  await f.seal({ replacementImage: 'img-new', replacementSource: source('b'), launchAttempt: undefined, loginSwitch });
  // No word on the Discord key in that record: the old image, which would take one, stays down.
  assert.equal((await f.update()).error.reason, 'DISCORD_KEY_UNKNOWN');
  assert.deepEqual([f.app.imageId, f.ended], ['img-new', []]);
  await f.seal({ replacementImage: 'img-new', replacementSource: source('b'), launchAttempt: undefined, loginSwitch, keyAbsence: 'absent' });
  const { plan, error } = await f.update();
  assert.match(plan.unfinishedSwitch, /TAKEN BACK/);
  assert.equal(error.reason, 'SWITCH_INTERRUPTED', error.stack);
  assert.deepEqual([error.fallback.complete, error.fallback.restored], [true, true]);
  assert.deepEqual([f.app.imageId, f.ended, f.asked], ['img-old', [attempt], []]);
  const after = await f.read();
  assert.deepEqual([after.loginSwitch, after.replacementImage, after.image], [undefined, undefined, 'img-old']);
});

test('every update that starts the selected image still needs the registry\'s word first, also with an attempt left to settle', async (t) => {
  const f = await live(t);
  for (const state of [{}, { replacementImage: 'img-new', replacementSource: source('b') }, { loginSwitch: { ...loginSwitch, state: 'ending' } }]) {
    await f.seal(state);
    f.asked.length = 0;
    const { plan, error } = await f.update();
    assert.doesNotMatch(plan.unfinishedSwitch ?? '', /TAKEN BACK/);
    assert.match(error.message, /registry down/);
    assert.equal(f.asked.length, 1);
  }
  assert.deepEqual([f.operated(), f.app.imageId, f.ended], [0, 'img-new', []], 'nothing was started or changed');
});

test('isolation-check needs no confirmed plan, and does not start over an operation that is not finished', async (t) => {
  const f = await live(t);
  let ran = 0;
  const look = async () => { ran += 1; return { looked: true }; };
  await f.seal({});
  assert.deepEqual([(await f.check(look)).error, ran], [undefined, 1]);
  await f.seal({ pending: 'app' });
  assert.equal((await f.check(look)).error.reason, 'PENDING_OPERATION');
  await f.seal({ replacementImage: 'img-new', replacementSource: source('b') });
  assert.equal((await f.check(look)).error.reason, 'PENDING_OPERATION');
  assert.equal(ran, 1);
});

test('a rehearsal of live\'s update: its create names no release file, its update is held to the checkout\'s, by the registry too', async (t) => {
  const practice = { mode: 'test', deployment: 'livestep01', runtimeApiKey: 'fake-runtime-key', settingsFile: 'image', separateUsers: 'off', env: {} };
  const f = await live(t, { separateUsers: 'on', settings: practice });
  assert.equal((await f.preview('create')).releaseSettings, 'none', 'it is made on the image before');
  await f.seal({ programLogins: 'img-old' });
  const { plan, error } = await f.update();
  assert.match(plan.releaseSettings, /^[a-f0-9]{64}$/);
  assert.match(plan.separateUsers, /^not set in the service: .*this release's file says on$/, 'what the signers read is what the update does');
  assert.match(plan.fallback, /^ONLY IF THE NEW IMAGE'S OWN LAUNCH/, 'the Discord key rule is live\'s');
  assert.match(error.message, /registry down/);
  assert.deepEqual([f.asked.length > 0, f.operated()], [true, 0], 'the registry is asked first, as for live');
  // The control: an ordinary rehearsal reads no release file and is not held to one.
  const g = await live(t, { separateUsers: 'on', settings: { ...practice, settingsFile: undefined } });
  await g.seal({ programLogins: 'img-old' });
  const ordinary = await g.update();
  assert.deepEqual([ordinary.plan.releaseSettings, g.operated()], ['none', 1]);
});
