import assert from 'node:assert/strict';
import { IMAGES_WITHOUT_RELAY } from '@archie/provision/image';
import { execFileSync } from 'node:child_process';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { vaultKeyRules } from '../archil-maintenance.js';
import { createArchilDeployment } from '../archil.js';
import { createDiskControl } from '../archil-disk-control.js';
import { createHostingGuard, leftAsideCommand, releaseBackupsCommand } from '../archil-guard.js';
import { verifyHostingCheckout } from '../archil-operator.js';
import { createImageControl } from '../archil-image-control.js';
import { withLiveSettings, withReleaseSettings } from '../live-settings.js';
import { addSecret, fingerprintOf, secretsFileName, secretsKeyOf } from '../secrets-file.js';
import { HostingRefusal, REASONS, describeFailure } from '../hosting-reason.js';
import { CONSOLE_SECRETS, GATE_PASSED_IMAGE_ID, GATE_PASSED_IMAGE_IDS, PRE_LOADER_HOST_IMAGES, RELEASE_1_RETURN, authenticatedRecord, confirmHostingPlan, hostingNames, hostingPlan, parseHostingSettings, peopleGeneration, peopleLaunch, serviceEnv } from '../archil-plan.js';

const FIXTURE = {
  mode: 'test', deployment: 'rehearsal24', region: 'aws-us-west-2', keeper: true,
  apiKey: 'fake-operator-key', runtimeApiKey: 'fake-runtime-key',
  source: `ghcr.io/luca-archil/archie-bot/archie-host@sha256:${'a'.repeat(64)}`,
  registryAuth: { username: 'fixture', password: 'fake-pull-token' },
  env: {}, migrationPolicy: 'backward-compatible',
};
const PEOPLE_ON = { owner: 'slack:UOWNER', workspace: 'T0000TEAM', app: 'A00000APP' };
const CREATED = '2026-12-16T00:00:00.000Z';
const notFound = () => Object.assign(new Error('not found'), { status: 404 });

// Seals a vault entry as apps/web/src/vault.js does.
function vaultWith(vaultKey, entries) {
  const out = {};
  for (const [name, value] of Object.entries(entries)) {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', Buffer.from(vaultKey, 'base64'), iv).setAAD(Buffer.from(name));
    out[name] = Buffer.concat([iv, c.update(value, 'utf8'), c.final(), c.getAuthTag()]).toString('base64');
  }
  return Buffer.from(JSON.stringify(out));
}

function fixture(overrides = {}) {
  const cfg = { ...FIXTURE, ...overrides };
  const names = hostingNames(cfg);
  const writes = [];
  const disks = new Map();
  const databases = new Map();
  const images = new Map();
  const services = new Map();
  let number = 0;
  let signed = {};
  let failAt = 0;
  let loseImagePoll = false;
  let refuseDiskCreate = false;
  const storage = {
    async read() { return structuredClone(signed); },
    async write(value) { signed = structuredClone(value); },
  };
  const record = authenticatedRecord(storage, cfg);
  const read = (map, id) => { if (!map.has(id)) throw notFound(); return map.get(id); };
  const identity = (id, name) => ({ id, name, createdAt: CREATED });
  const create = (kind, map, details) => {
    const item = { ...identity(`own-${++number}`, details.name), ...details };
    writes.push([`create:${kind}`, item.id]);
    map.set(item.id, item);
    if (writes.length === failAt) throw new Error('lost create response');
    return item;
  };
  const remove = (kind, map, id) => { writes.push([`delete:${kind}`, id]); map.delete(id); };
  function attach(diskInfo) {
    const attached = new Map();
    diskInfo.serviceRecords = () => [...attached.values()];
    diskInfo.services = {
      async list() { return [...attached.values()]; },
      async get(id) { return read(attached, id); },
      async install(options) {
        const details = { ...options, hostname: `${options.name}.fixture.example` };
        const item = create('service', attached, details);
        services.set(item.id, item);
        return item;
      },
      async update(id, options) { writes.push(['update:service', id]); Object.assign(read(attached, id), options); },
      async delete(id) { remove('service', attached, id); services.delete(id); },
    };
    diskInfo.delete = async () => remove('disk', disks, diskInfo.id);
    return diskInfo;
  }

  const neighbour = attach(identity('spindle-disk', 'af-neighbour'));
  disks.set(neighbour.id, neighbour);
  const databaseNeighbour = { ...identity('spindle-db', 'spindle-db'), connectionString: 'postgres://neighbour' };
  databases.set(databaseNeighbour.id, databaseNeighbour);
  images.set('spindle-image', { ...identity('spindle-image'), imageId: 'spindle-image', source: 'existing', status: 'ready' });
  const archil = { disks: {
    async list() { return [...disks.values()]; },
    async get(id) { return read(disks, id); },
  } };
  const files = new Map(); // what the data disk's files read as: absent means '{}', null means none (404)
  const top = { owner: '1000:1000' }; // of the data disk's own folder
  const fenced = [];
  const fence = { async hold(untilMs) { fenced.push(untilMs); } };
  const diskControl = {
    // Stands in for Archil's own list, read apart from the SDK's.
    async listServices(id) { return read(disks, id).serviceRecords().map((item) => ({ id: item.id, name: item.name })); },
    async readService(id, service) { return { disk: read(disks, id).id, service, writtenAt: '2026-12-23T06:54:31.061916Z' }; },
    // Files go through the control host, never S3: a read, and one exec per piece of a write (one for these).
    async readFile(id, key) {
      read(disks, id);
      if (!files.has(key)) return Buffer.from('{}');
      if (files.get(key) === null) throw Object.assign(new Error('Archil did not return the file (HTTP 404)'), { status: 404 });
      return files.get(key);
    },
    async exec(id, command) {
      read(disks, id);
      if (command === 'stat -c %u:%g /mnt/archil') return { exitCode: 0, stdout: `${top.owner}\n`, stderr: '' };
      const clock = `archie-clock ${Math.floor(Date.now() / 1000)}\n`;
      if (command === 'echo "archie-clock $(date +%s)"') return { exitCode: 0, stdout: clock, stderr: '' }; // writes nothing
      assert.ok(fenced.length > 0, 'the fence is raised before a piece leaves');
      assert.match(command, /^now=\$\(date \+%s\); echo "archie-clock \$now"\nif ! \[ "\$now" -le \d+ \] 2>\/dev\/null; then .*\nif \[ "\$\(id -u\):\$\(id -g\)" = '(1000:1000|10003:10020)' \]/);
      top.wrote = /= '(\d+:\d+)' \]/.exec(command)[1];
      writes.push(['put:disk', id]);
      return { exitCode: 0, stdout: clock, stderr: '' };
    },
    async create({ name }) {
      if (refuseDiskCreate) throw new Error('Archil did not confirm a newly created disk');
      return attach(create('disk', disks, { name })).id;
    },
  };
  const postgres = {
    async list() { return [...databases.values()]; },
    async get(id) { return read(databases, id); },
    async create({ name }) { return create('database', databases, { name, connectionString: 'postgres://fixture' }); },
    async delete(id) { remove('database', databases, id); },
  };
  const imageControl = {
    async build({ source, marker, onAccepted }) {
      const img = create('image', images, { source, marker, status: 'ready' });
      img.imageId = img.id;
      await onAccepted(img);
      if (loseImagePoll) throw new Error('lost image poll');
      return img;
    },
    async get(id) { return read(images, id); },
  };
  const deployment = (next = cfg, journal = record, controllerRecord = journal) => {
    const guard = createHostingGuard({ archil, postgres, diskControl, imageControl, record: journal, cfg: next, fence });
    const controller = createArchilDeployment({ ...noDatabase,
      resources: guard.deployment, record: controllerRecord, region: next.region, checkHealth: async () => true,
      maintenance: { async migrate() {}, async backup() {}, async checkBackup() {}, async restore() {} },
    });
    return { guard, controller };
  };

  return {
    cfg, names, disks, databases, images, services, writes, record, storage, imageControl, deployment, files, top,
    failOn: (write) => { failAt = write; },
    loseImagePoll() { loseImagePoll = true; },
    refuseDiskCreate() { refuseDiskCreate = true; },
    create: () => deployment().controller.create({ ...cfg, env: { ARCHIL_API_KEY: cfg.runtimeApiKey, ARCHIE_SETTINGS: 'env' } }),
  };
}

// The registry and the database side of a first switch, which have their own tests (image-label.test.js, switch-logins.test.js).
const noDatabase = { readBackup: async () => undefined, wakeWeb: async () => {}, checkFloor: async () => {}, logins: { inspect: async () => ({}), confirm: async () => {}, end: async () => ({ ended: 0 }) } };

test('the isolation probe switch is accepted on a test rehearsal only, with its one value', () => {
  const ok = { ...FIXTURE, env: { ARCHIE_PROBE: 'isolation' } };
  assert.deepEqual(parseHostingSettings(JSON.stringify(ok)), ok);
  for (const bad of [{ env: { ARCHIE_PROBE: 'yes' } }, { env: { ARCHIE_PROBE: '' } }, { env: { ARCHIE_PROBE: 'isolation' }, mode: 'live', deployment: 'live', sealKey: Buffer.alloc(32, 1).toString('base64') },
    { env: { ARCHIE_PROBE: 'isolation' }, healthOnly: true }]) {
    assert.throws(() => parseHostingSettings(JSON.stringify({ ...FIXTURE, ...bad })), /Invalid private hosting settings/, JSON.stringify(Object.keys(bad)));
  }
});

test('the slack-coloc probe switch is accepted on a test rehearsal only, with exactly that value', () => {
  const ok = { ...FIXTURE, env: { ARCHIE_PROBE: 'slack-coloc' } };
  assert.deepEqual(parseHostingSettings(JSON.stringify(ok)), ok);
  for (const value of ['Slack-coloc', 'slack-coloc ', 'slack_coloc', 'slack', 'isolation,slack-coloc', 'constructor', '__proto__', '']) {
    assert.throws(() => parseHostingSettings(JSON.stringify({ ...FIXTURE, env: { ARCHIE_PROBE: value } })), /Invalid private hosting settings/, value);
  }
  for (const bad of [{ mode: 'live', deployment: 'live', sealKey: Buffer.alloc(32, 1).toString('base64') }, { healthOnly: true }]) {
    assert.throws(() => parseHostingSettings(JSON.stringify({ ...FIXTURE, ...bad, env: { ARCHIE_PROBE: 'slack-coloc' } })), /Invalid private hosting settings/);
  }
});

test('hosting settings only admit pool limits that the service can start with', () => {
  const settings = (size) => JSON.stringify({ ...FIXTURE, env: { ...FIXTURE.env, ARCHIE_DB_POOL_MAX: size } });
  for (const size of ['1', '10', '50']) assert.equal(parseHostingSettings(settings(size)).env.ARCHIE_DB_POOL_MAX, size);
  for (const size of ['', '0', '01', '51', '1.5', '5 ', '5\n', 5]) {
    assert.throws(() => parseHostingSettings(settings(size)), /Invalid private hosting settings/);
  }
});

test("hosting settings take the machine's size in MiB only, so a rehearsal can try pictures", () => {
  const settings = (size) => JSON.stringify({ ...FIXTURE, env: { ...FIXTURE.env, ARCHIE_MACHINE_MB: size } });
  for (const size of ['1000', '8192', '999999']) assert.equal(serviceEnv(parseHostingSettings(settings(size))).ARCHIE_MACHINE_MB, size);
  for (const size of ['', '8', '999', '08192', '8192.0', '8192 ', '8GB', '-8192', '8e3', '8589934592', 8192]) {
    assert.throws(() => parseHostingSettings(settings(size)), /Invalid private hosting settings/, `size ${size}`);
  }
});

test('hosting settings take the tool relay as on or off only, and never on with an image from before it', () => {
  const parse = (env) => parseHostingSettings(JSON.stringify({ ...FIXTURE, env: { ...FIXTURE.env, ...env } }));
  assert.equal(serviceEnv(parse({ ARCHIE_RELAY: 'off' })).ARCHIE_RELAY, 'off');
  for (const value of ['', 'ON', 'yes']) assert.throws(() => parse({ ARCHIE_RELAY: value }), /Invalid private hosting settings/, value);
  for (const image of GATE_PASSED_IMAGE_IDS) {
    const on = () => parse({ ARCHIE_RELAY: 'on', ARCHIE_SANDBOX_IMAGE_ID: image, ARCHIE_GATE_PASSED_IMAGE_ID: image });
    if (IMAGES_WITHOUT_RELAY.includes(image)) assert.throws(on, /Invalid private hosting settings/, image);
    else assert.equal(serviceEnv(on()).ARCHIE_RELAY, 'on', image);
  }
});

test('the settings and plan keep operator and runtime credentials separate and redact invalid input', async () => {
  assert.deepEqual(parseHostingSettings(JSON.stringify(FIXTURE)), FIXTURE);
  const prefixed = { ...FIXTURE, apiKey: `key-${FIXTURE.apiKey}`, runtimeApiKey: `key-${FIXTURE.runtimeApiKey}` };
  assert.deepEqual(parseHostingSettings(JSON.stringify(prefixed)), prefixed);
  assert.throws(() => parseHostingSettings('{"apiKey":"fake-secret-from-parse" '), { message: 'Invalid private hosting settings' });
  for (const change of [
    { runtimeApiKey: FIXTURE.apiKey }, { runtimeApiKey: ` ${FIXTURE.apiKey}` }, { deployment: 'af-Spindle' },
    { env: { NODE_OPTIONS: '--import=fixture' } }, { env: { SLACK_SIGNING_SECRET: FIXTURE.apiKey } },
    { registryAuth: { username: 'fixture', password: FIXTURE.runtimeApiKey } },
    { runtimeApiKey: `key-${FIXTURE.apiKey}` },
    { apiKey: `key-${FIXTURE.runtimeApiKey}` },
    { apiKey: prefixed.apiKey, env: { SLACK_SIGNING_SECRET: FIXTURE.apiKey } },
    { runtimeApiKey: prefixed.runtimeApiKey, registryAuth: { username: 'fixture', password: FIXTURE.runtimeApiKey } },
  ]) {
    assert.throws(() => parseHostingSettings(JSON.stringify({ ...FIXTURE, ...change })), /Invalid private hosting settings/);
  }
  const args = { action: 'create', cfg: FIXTURE, state: {}, recordFile: '/private/test.json', revision: 'fixture' };
  const plan = hostingPlan(args);
  assert.doesNotMatch(JSON.stringify(plan), /fake-operator|fake-runtime|fake-pull/);
  assert.throws(() => confirmHostingPlan(plan, hostingPlan({ ...args, cfg: { ...FIXTURE, keeper: false } }).fingerprint), /confirmed fingerprint/);
  confirmHostingPlan(plan, plan.fingerprint);
});

test('release file values read for the plan are not sent as environment, and the plan shows which file it read', () => {
  const images = { ARCHIE_SANDBOX_IMAGE_ID: GATE_PASSED_IMAGE_ID, ARCHIE_GATE_PASSED_IMAGE_ID: GATE_PASSED_IMAGE_ID, ARCHIE_TOOLS_PEOPLE: 'slack:U01ABCDEFGH' };
  const live = { ...without(FIXTURE, 'runtimeApiKey'), mode: 'live', deployment: 'live', sealKey: randomBytes(32).toString('base64'), env: images };
  assert.deepEqual(serviceEnv({ ...live, releaseSettings: 'f'.repeat(64) }), { ARCHIE_TOOLS_PEOPLE: 'slack:U01ABCDEFGH', ARCHIL_REGION: FIXTURE.region }, 'only the people list stays');
  const base = { action: 'create', state: {}, recordFile: '/private/test.json', revision: 'fixture' };
  assert.equal(hostingPlan({ ...base, cfg: live }).releaseSettings, 'none');
  const withFile = hostingPlan({ ...base, cfg: { ...live, releaseSettings: 'f'.repeat(64), releaseRevision: 4 } });
  assert.equal(withFile.releaseSettings, 'f'.repeat(64));
  assert.equal(withFile.releaseRevision, 4);
  assert.notEqual(withFile.fingerprint, hostingPlan({ ...base, cfg: live }).fingerprint, 'the file is bound by the fingerprint');
});

test('an update plan names the image a failed update goes back to and which database login its programs get', () => {
  const live = { ...without(FIXTURE, 'runtimeApiKey'), mode: 'live', deployment: 'live', sealKey: randomBytes(32).toString('base64'), backupKey: randomBytes(32).toString('base64'), releaseSettings: 'f'.repeat(64), releaseRevision: 4 };
  const cfg = { ...live, env: { ...live.env, ARCHIE_SEPARATE_USERS: 'off' } };
  const state = { image: 'img-recorded', source: `ghcr.io/example/archie@sha256:${'9'.repeat(64)}` };
  const plan = (more, on = cfg) => hostingPlan({ action: 'update', cfg: on, state: { ...state, ...more }, recordFile: '/private/live.json', revision: 'fixture' });
  const first = plan({});
  assert.match(first.fallback, /img-recorded.*9{64}.*GET THE ADMIN DATABASE LOGIN/);
  const later = plan({ programLogins: 'img-recorded' });
  assert.match(later.fallback, /img-recorded.*9{64}.*its own database login/);
  assert.doesNotMatch(later.fallback, /ADMIN/);
  assert.notEqual(first.fingerprint, later.fingerprint);
  assert.notEqual(first.fingerprint, plan({ image: 'img-other' }).fingerprint, 'another image to go back to is another plan');
  // The exception is for a first switch with separate users off only.
  const separate = { ...cfg, env: { ...cfg.env, ARCHIE_SEPARATE_USERS: 'on' } };
  assert.throws(() => plan({}, separate), { reason: 'LOGIN_FLOOR' });
  plan({ programLogins: 'img-recorded' }, separate);
  assert.throws(() => plan({ programLogins: 'img-other' }), { reason: 'LOGIN_FLOOR' });
  // Nor does an update plan once another image was recorded as reading by name.
  plan({ programLogins: 'img-recorded', namedReads: 'img-recorded' }, separate);
  assert.throws(() => plan({ programLogins: 'img-recorded', namedReads: 'img-other' }), { reason: 'READS_FLOOR' });
  assert.equal(hostingPlan({ action: 'create', cfg, state: {}, recordFile: '/private/live.json', revision: 'fixture' }).fallback, undefined);
});

test('the list of people: its own signed step, and what every plan says of it', () => {
  const env = { SLACK_TEAM_ID: 'T0000TEAM', SLACK_APP_ID: 'A00000APP', DISCORD_APP_ID: '1'.repeat(18) };
  const settings = (peopleOwner) => parseHostingSettings(JSON.stringify({ ...FIXTURE, peopleOwner }));
  for (const wrong of ['', 'UOWNER', 'slack:', 'slack:uowner', 'slack:UOWNER slack:UANN', 'slack:UOWNER:T0000TEAM', 'discord:12', 7, null, ['slack:UOWNER']]) assert.throws(() => settings(wrong), /Invalid/, String(wrong));
  const base = { configured: true, image: 'img-recorded', source: FIXTURE.source, programLogins: 'img-recorded', namedReads: 'img-recorded', data: 'dsk-1', database: 'db-1' };
  const backupKey = randomBytes(32).toString('base64');
  const cfgOf = (peopleOwner, more) => ({ ...settings(peopleOwner), env, backupKey, ...more });
  const plan = (peopleOwner, state = {}, action = 'people', more = {}) => hostingPlan({ action, cfg: cfgOf(peopleOwner, more), state: { ...base, ...state }, recordFile: '/private/test.json', revision: 'fixture' });
  const first = plan('slack:UOWNER');
  assert.match(first.peopleList, /img-recorded .*no longer from the environment\. Only slack:UOWNER in workspace T0000TEAM, through app A00000APP, can change the list\. NO WAY BACK, and THE OWNER CANNOT BE CHANGED/);
  assert.match(plan('discord:12345').peopleList, /Only discord:12345, through app 1{18}, can/);
  assert.notEqual(first.fingerprint, plan('slack:UOTHER').fingerprint);
  const on = { peopleList: { ...PEOPLE_ON, image: 'img-recorded' } };
  assert.match(plan('slack:UOWNER', on).peopleList, /the same list of people\. Only slack:UOWNER in workspace /);
  for (const other of ['slack:UOTHER', 'discord:12345']) assert.throws(() => plan(other, on), { reason: 'PEOPLE_OWNER' });
  // Refused while anything else is open, or for another release than the accepted one.
  for (const open of [{ configured: undefined }, { pending: 'app' }, { replacementImage: 'i2' }, { loginSwitch: {} }, { discordKey: { state: 'started' } }]) assert.throws(() => plan('slack:UOWNER', open), { reason: 'PENDING_OPERATION' }, JSON.stringify(open));
  plan('slack:UOWNER', { discordKey: { state: 'set' } });
  // While its own start may still arrive, only the action itself and giving it up can be planned.
  const change = { from: null, to: `none:${'e'.repeat(32)}`, at: '2026-12-23T00:00:00.000Z' };
  const unseen = { ...on, secretsChange: { ...change, people: true } };
  assert.match(plan('slack:UOWNER', unseen).peopleList, /^SENDS NOTHING: only looks whether the start sent at 2026-12-23T/);
  assert.match(plan('slack:UOWNER', unseen, 'clear-pending').clear, /^give up the start that switches the list of people on, sent at 2026-12-23T.* image img-recorded and no secrets file in place/);
  assert.throws(() => plan('slack:UOWNER', { ...on, secretsChange: change }), { reason: 'PENDING_OPERATION' });
  for (const action of ['update', 'secret', 'secrets-file-off', 'secrets', 'discord-key']) {
    assert.throws(() => hostingPlan({ action, cfg: { ...cfgOf('slack:UOWNER'), mode: 'live' }, state: { ...base, ...unseen }, recordFile: '/private/test.json', revision: 'fixture', secret: 'SLACK_BOT_TOKEN' }), /run people again, or clear-pending/, action);
  }
  assert.throws(() => plan('slack:UOWNER', { keyAbsence: 'unknown' }), { reason: 'DISCORD_KEY_UNKNOWN' });
  assert.throws(() => plan('slack:UOWNER', { source: `ghcr.io/example/archie@sha256:${'9'.repeat(64)}` }), { reason: 'RECORD_MISMATCH' });
  assert.throws(() => plan('slack:UOWNER', { settingsDigest: 'f'.repeat(64) }), { reason: 'RELEASE_SETTINGS_CHANGED' });
  assert.throws(() => plan('slack:UOWNER', { programLogins: undefined }), { reason: 'LOGIN_FLOOR' });
  assert.throws(() => plan('slack:UOWNER', { namedReads: 'img-other' }), { reason: 'READS_FLOOR' });
  assert.throws(() => plan('slack:UOWNER', { peopleList: { ...PEOPLE_ON, image: 'img-other' } }), { reason: 'PEOPLE_FLOOR' });
  assert.throws(() => plan(undefined), { reason: 'PEOPLE_OWNER' });
  assert.throws(() => plan('slack:UOWNER', {}, 'people', { env: {} }), { reason: 'PEOPLE_OWNER' });
  // An update says whether the list is on, and takes no other owner.
  for (const field of ['peopleList', 'peopleGeneration']) assert.equal(field in plan(undefined, {}, 'update'), false);
  assert.match(plan('slack:UOWNER', {}, 'update').peopleList, /^STAYS OFF/);
  assert.match(plan('slack:UOWNER', on, 'update').peopleList, /^stays on, and only slack:UOWNER/);
  for (const other of [undefined, 'slack:UOTHER']) assert.throws(() => plan(other, on, 'update'), { reason: 'PEOPLE_OWNER' });
  assert.throws(() => plan('slack:UOWNER', { peopleList: { ...PEOPLE_ON, image: 'img-other' } }, 'update'), { reason: 'PEOPLE_FLOOR' });
  // The same disk and database are the same restore, whatever image runs; a backup brought back into others is another one.
  assert.match(first.peopleGeneration, /^[a-f0-9]{64}$/);
  assert.equal(plan('slack:UOWNER', on, 'update').peopleGeneration, first.peopleGeneration);
  const cfg = settings('slack:UOWNER');
  const all = [base, { ...base, data: 'dsk-2' }, { ...base, database: 'db-2' }].map((state) => peopleGeneration(state, cfg));
  all.push(peopleGeneration(base, { ...cfg, deployment: 'another1' }));
  assert.equal(new Set(all).size, 4);
  for (const slot of ['data', 'database']) assert.throws(() => peopleGeneration({ ...base, [slot]: undefined }, cfg), { reason: 'RECORD_MISMATCH' });
});

test('the guard sends no start that says other than the sealed record about the list of people, on any path', async () => {
  const live = discordLive({ DISCORD_APP_ID: DISCORD.appId, DISCORD_PUBLIC_KEY: DISCORD.publicKey, ARCHIE_SEPARATE_USERS: 'on', ARCHIE_OWN_APPS: 'on' });
  const f = fixture(live);
  await f.deployment().controller.create({ ...f.cfg, env: serviceEnv(f.cfg) });
  const { deployment } = f.deployment().guard;
  const app = [...f.services.values()].find(({ name }) => name === f.names.app);
  const [plain, attempt, keyless] = [app.command, 'a'.repeat(32), `no-discord-key:${'b'.repeat(32)}`];
  const start = (...more) => deployment.updateApp({ imageId: app.imageId, command: [...plain, ...more] });
  const secrets = {
    ARCHIL_API_KEY: `key-${'r'.repeat(40)}`, ARCHIE_VAULT_KEY: randomBytes(32).toString('base64'), SLACK_SIGNING_SECRET: 'a1'.repeat(16), SLACK_CLIENT_SECRET: 'b2'.repeat(16),
    SLACK_BOT_TOKEN: 'xoxb-1234-5678-fixture', DISCORD_BOT_TOKEN: DISCORD.botToken, DISCORD_CLIENT_SECRET: DISCORD.clientSecret,
  };
  assert.equal(f.record.peopleLaunch, undefined);
  // The first start of a service has none either: nothing is recorded yet.
  const fresh = fixture();
  const first = fresh.deployment();
  const said0 = `people:${'a'.repeat(64)}:slack:UOWNER:T0000TEAM:A00000APP`;
  const resources = { ...first.guard.deployment, installService: (slot, options) => first.guard.deployment.installService(slot, { ...options, command: [...options.command, said0] }) };
  const controller = createArchilDeployment({ ...noDatabase, resources, record: fresh.record, region: fresh.cfg.region, checkHealth: async () => true, maintenance: {} });
  await assert.rejects(controller.create({ ...fresh.cfg, env: { ARCHIL_API_KEY: fresh.cfg.runtimeApiKey, ARCHIE_SETTINGS: 'env' } }), { reason: 'PEOPLE_LAUNCH' });
  assert.equal(fresh.services.size, 0);
  const value = await f.record.read();
  const listed = { ...value, peopleList: { ...PEOPLE_ON, image: value.image } };
  const said = peopleLaunch(listed);
  await assert.rejects(start(said), { reason: 'PEOPLE_LAUNCH' }, 'not recorded yet');
  await f.record.write(listed);
  assert.equal(f.record.peopleLaunch, said);
  const other = peopleLaunch({ ...listed, database: 'another' });
  for (const more of [[], [attempt, keyless], [other], [said.replace('UOWNER', 'UOTHER')]]) await assert.rejects(start(...more), { reason: 'PEOPLE_LAUNCH' }, more.join(' '));
  for (const more of [[said, attempt], [keyless, said], [said, said], [`${said}:x`], [`${said} `]]) await assert.rejects(start(...more), { reason: 'RECORD_MISMATCH' }, more.join(' '));
  // The app still runs the start from before: a secrets update would send that again.
  await assert.rejects(deployment.setAppSecrets(secrets), { reason: 'PEOPLE_LAUNCH' });
  assert.deepEqual(app.command, plain);
  const file = `secrets:${'d'.repeat(64)}:${'f'.repeat(32)}`;
  await assert.rejects(start(attempt, file, said, keyless), { reason: 'RECORD_MISMATCH' }, 'the secrets file comes after the list');
  await start(attempt, said, file, keyless);
  assert.deepEqual(app.command, [...plain, attempt, said, file, keyless]);
  await start(attempt, said, keyless);
  await deployment.setAppSecrets({ ...secrets, ARCHIE_DISCORD_KEY: randomBytes(32).toString('base64') }, { discordKey: true });
  assert.deepEqual(app.command, [...plain, attempt, said], 'the Discord key step keeps it');
  await f.record.write({ ...listed, peopleList: { ...listed.peopleList, app: 'x:y' } });
  await assert.rejects(start(said), { reason: 'RECORD_MISMATCH' }, 'a record that is not whole starts nothing');
});

test('a first switch\'s plan: the way back, a rehearsed failure and an unfinished attempt are all shown and bound', () => {
  const state = { image: 'img-recorded', source: `ghcr.io/example/archie@sha256:${'9'.repeat(64)}` };
  const backupKey = randomBytes(32).toString('base64');
  const plan = (cfg = FIXTURE, more = {}, action = 'update') => hostingPlan({ action, cfg: { ...cfg, backupKey }, state: { ...state, ...more }, recordFile: '/private/test.json', revision: 'fixture' });
  const plain = plan();
  assert.match(plain.fallback, /first ends the new image's database logins/);
  for (const field of ['rehearseFailure', 'unfinishedSwitch']) assert.equal(field in plain, false);
  for (const rehearseFailure of ['after-ready', 'cleanup-unreachable']) {
    const cfg = parseHostingSettings(JSON.stringify({ ...FIXTURE, rehearseFailure }));
    assert.match(plan(cfg).rehearseFailure, new RegExp(`^${rehearseFailure} \\(test only\\).*ALWAYS REJECTED`));
    assert.notEqual(plan(cfg).fingerprint, plain.fingerprint);
  }
  assert.throws(() => parseHostingSettings(JSON.stringify({ ...FIXTURE, rehearseFailure: 'other' })), /Invalid/);
  const live = { ...without(FIXTURE, 'runtimeApiKey'), mode: 'live', deployment: 'live', sealKey: randomBytes(32).toString('base64'),
    env: { ARCHIE_SANDBOX_IMAGE_ID: GATE_PASSED_IMAGE_ID, ARCHIE_GATE_PASSED_IMAGE_ID: GATE_PASSED_IMAGE_ID } };
  parseHostingSettings(JSON.stringify(live));
  assert.throws(() => parseHostingSettings(JSON.stringify({ ...live, rehearseFailure: 'after-ready' })), /Invalid/, 'never live');
  const attempt = 'a'.repeat(32);
  const left = { loginSwitch: { attempt, state: 'ending', step: 'READY_TIMEOUT' } };
  assert.match(plan(FIXTURE, left).unfinishedSwitch, new RegExp(`first, .*${attempt} are ended in recorded database .*only when that is confirmed`));
  // With the new image still in the record, the update takes the switch back: both writes are in the plan, and no rehearsal is promised.
  const pending = plan({ ...FIXTURE, rehearseFailure: 'after-ready' }, { loginSwitch: { attempt, state: 'open' }, replacementImage: 'img-new', replacementSource: FIXTURE.source });
  assert.match(pending.unfinishedSwitch, /TAKEN BACK, never carried on: .*are ended in recorded database .*recorded image img-recorded starts again .*ALSO WHEN ENDING THE LOGINS IS NOT CONFIRMED/);
  assert.equal('rehearseFailure' in pending, false);
  assert.match(plan(FIXTURE, left, 'clear-pending').clear, new RegExp(`logins and sessions of attempt ${attempt} are ended in recorded database .*nothing else`));
  const drop = plan(FIXTURE, { ...left, entries: { image: { id: 'img-recorded' }, replacementImage: { id: 'img-new', source: FIXTURE.source } } }, 'clear-pending').clear;
  assert.match(drop, new RegExp(`drop pending image img-new.*before that, the database logins and sessions of attempt ${attempt} are ended.*nothing is dropped unless that is confirmed`));
  assert.throws(() => plan(FIXTURE, {}, 'clear-pending'), /No pending/);
});

test('the guard starts an app with one attempt id at most, and nothing else after the release', async () => {
  const f = fixture();
  await f.create();
  const { guard } = f.deployment();
  const app = [...f.services.values()].find(({ name }) => name === f.names.app);
  const base = app.command.slice(0, 4);
  await guard.deployment.updateApp({ command: [...base, 'a'.repeat(32)] });
  for (const extra of [['A'.repeat(32)], ['a'.repeat(31)], ['--inspect'], ['a'.repeat(32), 'a'.repeat(32)], [undefined]]) {
    await assert.rejects(guard.deployment.updateApp({ command: [...base, ...extra] }), /does not match/, String(extra));
  }
});

test('the exact time of the last write is read for the recorded service only, as the text that Archil sent', async () => {
  const f = fixture();
  await f.create();
  const { guard } = f.deployment();
  const app = [...f.services.values()].find(({ name }) => name === f.names.app);
  assert.deepEqual([(await guard.deployment.readServiceWrite('app', app.id)).service, (await guard.deployment.readServiceWrite('app', app.id)).writtenAt], [app.id, '2026-12-23T06:54:31.061916Z']);
  await assert.rejects(guard.deployment.readServiceWrite('app', 'svc-other'), /does not match/);

  const [disk, service] = ['dsk-0123456789abcdef', 'svc-b3c3-1'];
  const good = { success: true, data: { service_id: service, image_id: 'i1', command: ['a'], updated_at: '2026-12-23T06:54:31.061916Z' } };
  const asked = [];
  const ask = (body, status = 200) => createDiskControl({ apiKey: 'k', region: FIXTURE.region, fetchDisk: async (url, { method }) => { asked.push([method, new URL(url).pathname]); return { status, json: async () => body }; } }).readService(disk, service);
  assert.deepEqual(await ask(good), { imageId: 'i1', command: ['a'], writtenAt: '2026-12-23T06:54:31.061916Z' });
  assert.deepEqual(asked, [['GET', `/api/disks/${disk}/services/${service}`]]);
  for (const other of [{ ...good, success: false }, { success: true }, { ...good, data: { ...good.data, service_id: 'svc-2' } }, { ...good, data: { ...good.data, updated_at: undefined } }]) {
    await assert.rejects(ask(other), /did not return the service and the time/);
  }
  await assert.rejects(ask(good, 404), /did not return the service/);
  const never = createDiskControl({ apiKey: 'k', region: FIXTURE.region, fetchDisk: assert.fail });
  await assert.rejects(never.readService('../x', service), /Invalid recorded service/);
  await assert.rejects(never.readService(disk, 'svc-1/../..'), /Invalid recorded service/);
});

test('the last look of an update sees the service as it is after everything else was read, and can stop it', async () => {
  const f = fixture();
  await f.create();
  const { guard } = f.deployment();
  const app = [...f.services.values()].find(({ name }) => name === f.names.app);
  const [before, next] = [app.command, [...app.command.slice(0, 4), 'a'.repeat(32)]];
  const looks = [];
  await assert.rejects(guard.deployment.updateApp({ command: next }, { lastLook: async (service) => { looks.push(service.command); throw new Error('changed'); } }), /changed/);
  assert.deepEqual([looks, app.command], [[before], before], 'nothing sent');
  await guard.deployment.updateApp({ command: next }, { lastLook: async (service) => { looks.push(service.command); } });
  assert.deepEqual([looks.length, [...f.services.values()].find(({ name }) => name === f.names.app).command], [2, next]);
});

test('plan floor: a live plan refuses an image from before the settings loader, a rehearsal may use it', () => {
  const images = { ARCHIE_SANDBOX_IMAGE_ID: GATE_PASSED_IMAGE_ID, ARCHIE_GATE_PASSED_IMAGE_ID: GATE_PASSED_IMAGE_ID };
  const live = { ...without(FIXTURE, 'runtimeApiKey'), mode: 'live', deployment: 'live', sealKey: randomBytes(32).toString('base64'), env: images };
  const old = `ghcr.io/luca-archil/archie-bot/archie-host@sha256:${PRE_LOADER_HOST_IMAGES[0]}`;
  const next = `ghcr.io/luca-archil/archie-bot/archie-host@sha256:${'9'.repeat(64)}`;
  assert.ok(!PRE_LOADER_HOST_IMAGES.includes('9'.repeat(64)));
  assert.deepEqual(parseHostingSettings(JSON.stringify({ ...live, source: next })).source, next);
  for (const digest of PRE_LOADER_HOST_IMAGES) {
    assert.throws(() => parseHostingSettings(JSON.stringify({ ...live, source: `ghcr.io/luca-archil/archie-bot/archie-host@sha256:${digest}` })), /Invalid/, digest.slice(0, 12));
  }
  assert.equal(parseHostingSettings(JSON.stringify({ ...FIXTURE, source: old })).source, old, 'a rehearsal is not held to the floor');
});

test('live settings carry the gate-passed sandbox image and their own record seal (pre-live 5)', async () => {
  const sealKey = randomBytes(32).toString('base64');
  const images = { ARCHIE_SANDBOX_IMAGE_ID: GATE_PASSED_IMAGE_ID, ARCHIE_GATE_PASSED_IMAGE_ID: GATE_PASSED_IMAGE_ID };
  const live = { ...without(FIXTURE, 'runtimeApiKey'), mode: 'live', deployment: 'live', sealKey, env: images };
  assert.deepEqual(parseHostingSettings(JSON.stringify(live)), live);
  assert.deepEqual(serviceEnv(live), { ...images, ARCHIL_REGION: FIXTURE.region }, 'no secret and no seal reach the service from here');
  // Live secrets are typed in the Archil console: settings that carry any of them, or a runtime key, are refused.
  for (const name of CONSOLE_SECRETS) {
    assert.throws(() => parseHostingSettings(JSON.stringify({ ...live, env: { ...images, [name]: 'stand-in' } })), /Invalid/, name);
  }
  assert.throws(() => parseHostingSettings(JSON.stringify({ ...live, runtimeApiKey: FIXTURE.runtimeApiKey })), /Invalid/);
  const other = 'b'.repeat(64);
  // The gate list: any listed image is fine when both variables name the same one (so a rollback's settings still parse); a mix or a stranger is not.
  assert.equal(GATE_PASSED_IMAGE_IDS[0], GATE_PASSED_IMAGE_ID);
  for (const id of GATE_PASSED_IMAGE_IDS) {
    const same = { ARCHIE_SANDBOX_IMAGE_ID: id, ARCHIE_GATE_PASSED_IMAGE_ID: id };
    assert.deepEqual(serviceEnv(parseHostingSettings(JSON.stringify({ ...live, env: same }))), { ...same, ARCHIL_REGION: FIXTURE.region });
  }
  assert.ok(GATE_PASSED_IMAGE_IDS.length >= 2 && new Set(GATE_PASSED_IMAGE_IDS).size === GATE_PASSED_IMAGE_IDS.length);
  assert.throws(() => parseHostingSettings(JSON.stringify({ ...live, env: { ARCHIE_SANDBOX_IMAGE_ID: GATE_PASSED_IMAGE_IDS[0], ARCHIE_GATE_PASSED_IMAGE_ID: GATE_PASSED_IMAGE_IDS[1] } })), /Invalid/, 'two different listed images');
  for (const change of [
    { sealKey: undefined }, { env: {} },
    { env: { ...images, ARCHIE_SANDBOX_IMAGE_ID: other } }, { env: { ...images, ARCHIE_GATE_PASSED_IMAGE_ID: other } },
    { env: { ARCHIE_SANDBOX_IMAGE_ID: GATE_PASSED_IMAGE_ID } },
    { sealKey: 'short' }, { sealKey: randomBytes(31).toString('base64') }, { sealKey: FIXTURE.apiKey },
    { env: { ...images, SLACK_BOT_TOKEN: sealKey } },
    { registryAuth: { username: 'fixture', password: sealKey } },
  ]) {
    assert.throws(() => parseHostingSettings(JSON.stringify({ ...live, ...change })), /Invalid private hosting settings/, JSON.stringify(change));
  }
  // A test rehearsal may leave the image out (bots off) or pin it, but not to another image.
  assert.ok(parseHostingSettings(JSON.stringify({ ...FIXTURE, env: images })));
  assert.throws(() => parseHostingSettings(JSON.stringify({ ...FIXTURE, env: { ...images, ARCHIE_SANDBOX_IMAGE_ID: other } })), /Invalid/);

  // Sealed with its own key: the operator key alone can't forge or read it, and the plan never shows the key.
  let signed = {};
  const storage = { async read() { return structuredClone(signed); }, async write(value) { signed = structuredClone(value); } };
  const record = authenticatedRecord(storage, live);
  await record.read();
  await record.write({ marker: 1 });
  await authenticatedRecord(storage, live).read();
  await assert.rejects(authenticatedRecord(storage, { ...live, sealKey: randomBytes(32).toString('base64') }).read(), /does not match/);
  await assert.rejects(authenticatedRecord(storage, { ...live, sealKey: undefined }).read(), /does not match/);
  const plan = hostingPlan({ action: 'create', cfg: live, state: {}, recordFile: '/private/live.json', revision: 'fixture' });
  assert.equal(plan.sandboxImage, GATE_PASSED_IMAGE_ID);
  assert.equal(plan.recordSeal, 'its own secret');
  assert.ok(!JSON.stringify(plan).includes(sealKey));
});

const without = (entry, field) => Object.fromEntries(Object.entries(entry).filter(([name]) => name !== field));
const HEALTH_ONLY = { ...without(FIXTURE, 'runtimeApiKey'), healthOnly: true };

test('a health-only setup names no runtime key, and its plan shows and binds the mode', () => {
  assert.deepEqual(parseHostingSettings(JSON.stringify(HEALTH_ONLY)), HEALTH_ONLY);
  for (const bad of [
    { ...HEALTH_ONLY, runtimeApiKey: FIXTURE.runtimeApiKey }, // any runtime key is refused in this mode
    { ...HEALTH_ONLY, runtimeApiKey: '' },
    { ...HEALTH_ONLY, healthOnly: false }, { ...HEALTH_ONLY, healthOnly: 'yes' },
    without(FIXTURE, 'runtimeApiKey'), // without health-only mode the runtime key stays required
    { ...HEALTH_ONLY, env: { SLACK_BOT_TOKEN: FIXTURE.apiKey } },
    { ...HEALTH_ONLY, env: { SLACK_BOT_TOKEN: 'fake-slack-token' } }, { ...HEALTH_ONLY, env: { DISCORD_BOT_TOKEN: 'x' } },
    { ...HEALTH_ONLY, env: { ARCHIE_ALLOWED_PEOPLE: 'U1' } }, { ...HEALTH_ONLY, env: { ARCHIE_VAULT_KEY: 'fake-vault' } },
    without(HEALTH_ONLY, 'env'),
    { ...HEALTH_ONLY, env: { ARCHIL_API_KEY: 'fake-other-key' } },
  ]) {
    assert.throws(() => parseHostingSettings(JSON.stringify(bad)), /Invalid private hosting settings/);
  }
  assert.deepEqual(serviceEnv(HEALTH_ONLY), { ARCHIE_SETTINGS: 'env' });
  assert.deepEqual(serviceEnv(FIXTURE), { ARCHIL_API_KEY: FIXTURE.runtimeApiKey, ARCHIL_REGION: FIXTURE.region, ARCHIE_SETTINGS: 'env' }, 'a test rehearsal keeps its own settings');

  const args = { action: 'create', state: {}, recordFile: '/private/test.json', revision: 'fixture' };
  const health = hostingPlan({ ...args, cfg: HEALTH_ONLY });
  const full = hostingPlan({ ...args, cfg: FIXTURE });
  assert.match(health.runtime, /^health-only: no Archil key/);
  assert.doesNotMatch(full.runtime, /health-only/);
  assert.doesNotMatch(JSON.stringify(health), /fake-operator|fake-pull/);
  assert.throws(() => confirmHostingPlan(health, full.fingerprint), /confirmed fingerprint/);
  assert.throws(() => confirmHostingPlan(full, health.fingerprint), /confirmed fingerprint/);
  confirmHostingPlan(health, health.fingerprint);
});

test('a health-only setup installs the service with no Archil key and refuses one if it appears', async () => {
  const f = fixture(HEALTH_ONLY);
  const first = await f.deployment().controller.create({ ...f.cfg, env: serviceEnv(f.cfg) });
  for (const service of f.services.values()) {
    assert.ok(Object.keys(service.env ?? {}).every((name) => !/^ARCHIL_/.test(name)), service.name);
  }
  assert.equal([...f.services.values()].find(({ name }) => name === f.names.app).env.ARCHIE_WEB_URL, first.origin);
  assert.doesNotMatch(JSON.stringify([...f.services.values()]), /fake-operator|fake-runtime/);

  for (const env of [
    { ARCHIL_API_KEY: 'fake-runtime-key' }, { ARCHIL_API_KEY: FIXTURE.apiKey }, { ARCHIL_REGION: FIXTURE.region },
    { archil_api_key: 'fake-runtime-key' }, { SLACK_BOT_TOKEN: `x${FIXTURE.apiKey}` },
    { SLACK_BOT_TOKEN: 'fake-slack-token' }, { ARCHIE_VAULT_KEY: 'fake-vault' }, { ARCHIE_ALLOWED_PEOPLE: 'U1' },
    { SLACK_BOT_TOKEN: `key-${FIXTURE.apiKey}` },
  ]) {
    const g = fixture(HEALTH_ONLY);
    await assert.rejects(g.deployment().controller.create({ ...g.cfg, env }), /does not match its creation record/);
    const app = [...g.services.values()].find(({ name }) => name === g.names.app);
    assert.ok(Object.keys(app?.env ?? {}).every((name) => !/^ARCHIL_/i.test(name)));
    assert.doesNotMatch(JSON.stringify(app?.env ?? {}), /fake-operator|fake-runtime/);
    assert.ok(!g.writes.some(([kind]) => kind === 'update:service'));
  }
});

test('a health-only setup never adopts a record or service made with a runtime key', async () => {
  const keyed = fixture();
  await keyed.create();
  const app = [...keyed.services.values()].find(({ name }) => name === keyed.names.app);
  assert.equal(app.env.ARCHIL_API_KEY, FIXTURE.runtimeApiKey);
  // The same signed record, read with health-only settings, is refused before anything runs.
  await assert.rejects(authenticatedRecord(keyed.storage, HEALTH_ONLY).read(), /does not match/);
  // A record written before the mode existed carries no health-only mark, so it is refused too.
  const legacy = await keyed.storage.read();
  assert.equal(legacy.body.healthOnly, undefined);

  const health = fixture(HEALTH_ONLY);
  await health.deployment().controller.create({ ...health.cfg, env: serviceEnv(health.cfg) });
  assert.equal((await health.storage.read()).body.healthOnly, true);
  await authenticatedRecord(health.storage, HEALTH_ONLY).read();
  // And a health-only record cannot be picked up by keyed settings to add a key later without a new record.
  await assert.rejects(authenticatedRecord(health.storage, FIXTURE).read(), /does not match/);
});

test('the guard installs only the fields a service needs', async () => {
  for (const extra of [{ args: ['--inspect'] }, { params: { x: 1 } }]) {
    const f = fixture(HEALTH_ONLY);
    const { guard } = f.deployment();
    // A caller that adds an unchecked SDK field to an otherwise valid install request.
    const resources = { ...guard.deployment, installService: (slot, options) => guard.deployment.installService(slot, { ...options, ...extra }) };
    const controller = createArchilDeployment({ resources, record: f.record, region: f.cfg.region,
      maintenance: { migrate: async () => {}, backup: async () => {} }, checkHealth: async () => true });
    await assert.rejects(controller.create({ ...f.cfg, env: {} }), /does not match its creation record/);
    assert.ok(![...f.services.values()].some(({ name }) => name === f.names.app));
  }
});

test('exact collision and ambiguous create refusal leave neighbouring resources untouched', async () => {
  for (const kind of ['disk', 'database', 'service']) {
    const f = fixture();
    if (kind === 'disk') f.disks.get('spindle-disk').name = f.names.data;
    if (kind === 'database') f.databases.get('spindle-db').name = f.names.database;
    if (kind === 'service') {
      await f.disks.get('spindle-disk').services.install({ name: f.names.app });
      f.writes.length = 0;
    }
    await assert.rejects(f.create(), /name is already in use/);
    assert.deepEqual(f.writes, []);
  }
  for (let attempt = 1; attempt <= 7; attempt++) {
    const f = fixture();
    f.failOn(attempt);
    await assert.rejects(f.create(), /lost create response/);
    await assert.rejects(f.create(), /recorded incomplete/);
    assert.equal(f.writes.length, attempt);
    assert.ok(f.writes.every(([, id]) => id.startsWith('own-')));
  }
});

test('the guarded rehearsal records every resource and cleanup never mutates a neighbour', async () => {
  const f = fixture();
  const first = await f.create();
  assert.deepEqual(await f.create(), first);
  const keeper = [...f.services.values()].find(({ name }) => name === f.names.keeper);
  const app = [...f.services.values()].find(({ name }) => name === f.names.app);
  assert.deepEqual(keeper.env, { ARCHIE_HEALTH_URL: `${first.origin}/healthz` });
  assert.equal(app.env.ARCHIL_API_KEY, FIXTURE.runtimeApiKey);
  assert.doesNotMatch(JSON.stringify(await f.storage.read()), /fake-operator|fake-runtime|fake-pull/);
  const second = `ghcr.io/luca-archil/archie-bot/archie-host@sha256:${'b'.repeat(64)}`;
  const updateCfg = { ...f.cfg, source: second };
  const updated = createHostingGuard({ archil: { disks: { list: async () => [...f.disks.values()], get: async (id) => f.disks.get(id) } },
    postgres: { list: async () => [...f.databases.values()], get: async (id) => f.databases.get(id) },
    fence: { hold: async () => {} }, record: f.record, cfg: updateCfg, imageControl: f.imageControl, diskControl: {
      // The new image's start step left its marker (pre-migration-backup.js); the operator may read only that.
      async readFile(id, key) {
        read.push([id, key]);
        const app = [...f.services.values()].find(({ name }) => name === f.names.app);
        return Buffer.from(JSON.stringify({ release: app.command[3], pending: ['0042'], dump: true, dumpBytes: 4096, vault: true, logins: 'program' }));
      },
      async exec(id, command) { if (run) return run(id, command); assert.deepEqual([id, command], asked ?? [dataId, leftAsideCommand()]); return { exitCode: 0, stdout: listing }; },
    } });
  const read = [];
  let listing;
  let asked;
  let run;
  const deployment = createArchilDeployment({ ...noDatabase, resources: updated.deployment, record: f.record, region: f.cfg.region,
    checkHealth: async () => true, maintenance: {} });
  await deployment.update({ ...updateCfg, migrationPolicy: 'backward-compatible' });
  const dataId = (await f.record.read()).entries.data.id;
  assert.equal(read.length, 1);
  assert.equal(read[0][0], dataId);
  assert.match(read[0][1], /^backups\/pre-[a-f0-9]{16}\/complete\.json$/);
  // Never the dump, the vault copy or anything else on the data disk, and nothing written there.
  const data = await updated.deployment.getDisk('data', dataId);
  const prefix = read[0][1].slice(0, -'complete.json'.length);
  for (const key of [`${prefix}database.dump`, `${prefix}vault.json`, 'backups/pre-zz/complete.json', `../${read[0][1]}`, `${read[0][1]}/x`, 'logs/app.log']) {
    await assert.rejects(data.getObject(key), /does not match its creation record/, key);
  }
  await assert.rejects(data.putObject(read[0][1], Buffer.from('{}')), /does not match its creation record/);
  assert.equal(read.length, 1);
  // Only this reads the dumps, to copy them off the disk: the service's own backups, on the recorded data disk, and no way to write.
  const own = await updated.deployment.getOwnBackups(dataId);
  assert.deepEqual(Object.keys(own), ['getObject']);
  for (const file of ['complete.json', 'database.dump', 'vault.json', 'retry/complete.json', 'retry/database.dump', 'retry/vault.json']) await own.getObject(prefix + file);
  assert.deepEqual(read.slice(1).map(([id, key]) => [id, key.slice(prefix.length)]), ['complete.json', 'database.dump', 'vault.json', 'retry/complete.json', 'retry/database.dump', 'retry/vault.json'].map((file) => [dataId, file]));
  for (const key of ['keys.json', 'discord-keys.json', 'logs/2026-12-23.log', 'backups/pre-zz/database.dump', `${prefix}retry/retry/database.dump`, `${prefix}../keys.json`, `/${prefix}database.dump`, `${prefix}database.dump\n`]) {
    await assert.rejects(own.getObject(key), /does not match its creation record/, key);
  }
  await assert.rejects(updated.deployment.getOwnBackups((await f.record.read()).entries.backups.id), /does not match its creation record/);
  // The release check asks whether one was left aside: on the recorded data disk only, and an answer that was cut off is none.
  listing = 'listed\n';
  assert.equal(await updated.deployment.backupLeftAside(dataId), false);
  listing = 'aside\nlisted\n';
  assert.equal(await updated.deployment.backupLeftAside(dataId), true);
  for (listing of ['aside\n', '', 'other\nlisted\n']) await assert.rejects(updated.deployment.backupLeftAside(dataId), /did not list its backups/);
  const copiesId = (await f.record.read()).entries.backups.id;
  await assert.rejects(updated.deployment.backupLeftAside(copiesId), /does not match its creation record/);
  // Its list of backups: on the two recorded disks only, and an answer that is cut off or odd is none.
  asked = [dataId, releaseBackupsCommand('data')];
  listing = `pre-${'1'.repeat(16)} whole 100 5\n.pending-aB3dE6 partial 200 4\nlisted\n`;
  assert.deepEqual(await updated.deployment.listReleaseBackups('data', dataId), [{ name: `pre-${'1'.repeat(16)}`, whole: true, at: 100_000, bytes: 5 }, { name: '.pending-aB3dE6', whole: false, at: 200_000, bytes: 4 }]);
  for (listing of ['', `pre-${'1'.repeat(16)} whole 100 5\n`, 'other whole 1 2\nlisted\n', '2026-12-01T10-20-30-456Z whole 1 2\nlisted\n']) await assert.rejects(updated.deployment.listReleaseBackups('data', dataId), /did not list its backups/);
  asked = [copiesId, releaseBackupsCommand('backups')];
  for (const day of ['2026-02-30T10-20-30-456Z', '2026-13-01T10-20-30-456Z', '2026-12-01T24-00-00-000Z']) {
    listing = `${day} whole 300 6\nlisted\n`;
    await assert.rejects(updated.deployment.listReleaseBackups('backups', copiesId), /did not list its backups/, day);
  }
  listing = '2026-12-01T10-20-30-456Z whole 300 6\nlisted\n';
  assert.deepEqual(await updated.deployment.listReleaseBackups('backups', copiesId), [{ name: '2026-12-01T10-20-30-456Z', whole: true, at: Date.parse('2026-12-01T10:20:30.456Z'), bytes: 6 }]);
  for (const [slot, id] of [['data', copiesId], ['backups', dataId], ['keeperDisk', dataId]]) await assert.rejects(updated.deployment.listReleaseBackups(slot, id), /does not match its creation record/);
  // Deleting: the names of that disk's own backups only, as the disk's owner, or as archie's worker once the disk is root's.
  const old = { data: `pre-${'1'.repeat(16)}`, backups: '2026-12-01T10-20-30-456Z' };
  const sent = [];
  let rootOwner = '0:10020';
  run = async (id, command) => {
    sent.push([id, command]);
    return { exitCode: 0, stdout: command.startsWith('stat') ? `${rootOwner}\n` : `archie-clock ${Math.floor(Date.now() / 1000)}\n` };
  };
  for (const [slot, id, names] of [['data', copiesId, [old.data]], ['backups', dataId, [old.backups]], ['data', dataId, [old.backups]], ['backups', copiesId, [old.data]],
    ['data', dataId, ['../keys.json']], ['data', dataId, ['.pending-aB3dE6']], ['keeperDisk', dataId, []]]) await assert.rejects(updated.deployment.dropReleaseBackups(slot, id, names.map((name) => ({ name, at: 1000 }))), /does not match its creation record/);
  rootOwner = '0:0';
  await assert.rejects(updated.deployment.dropReleaseBackups('data', dataId, [{ name: old.data, at: 1000 }]), { reason: 'OWNER_DISK_CHECK' });
  assert.ok(sent.every(([, command]) => !command.includes('rm ')));
  for (const [slot, id, owner, as] of [['data', dataId, '0:10020', '10003:10020'], ['data', dataId, '1000:1000', '1000:1000'], ['backups', copiesId, 'unasked', '1000:1000']]) {
    rootOwner = owner;
    await updated.deployment.dropReleaseBackups(slot, id, [{ name: old[slot], at: 1000 }]);
    const [to, command] = sent.at(-1);
    assert.equal(to, id);
    assert.ok(command.includes(`= '${as}' ]`) && command.includes(`'${old[slot]}'`), slot);
    assert.equal(command.includes("cd -P 'backups'"), slot === 'data');
  }
  run = undefined;
  assert.equal(read.length, 7);
  await f.deployment().controller.restore('2026-12-16T12-00-00-000Z');

  for (const slot of Object.keys((await f.record.read()).entries)) {
    const state = await f.storage.read();
    const bad = structuredClone(state);
    bad.body.entries[slot].id = 'spindle-disk';
    await f.storage.write(bad);
    await assert.rejects(f.deployment().controller.status(), /deployment record does not match/);
    await f.storage.write(state);
  }
  const start = f.writes.length;
  const state = await f.record.read();
  await assert.rejects(f.deployment().guard.cleanup({ ...state, mode: 'live' }), /only|test record/);
  app.name = 'wrong-name';
  await assert.rejects(f.deployment().guard.cleanup(state), /does not match/);
  assert.equal(f.writes.length, start);
  app.name = f.names.app;
  const owner = f.disks.get(state.data);
  const unrelated = await owner.services.install({ name: 'foreign-fixture' });
  const beforeRefusal = f.writes.length;
  await assert.rejects(f.deployment().guard.cleanup(state), /unrecorded service/);
  assert.equal(f.writes.length, beforeRefusal);
  // The test owner, independently of cleanup, takes its fixture back out.
  await owner.services.delete(unrelated.id);
  f.writes.splice(start);
  const { retainedImageIds, retainedDisks, retainedDatabases } = await f.deployment().guard.cleanup(state);
  assert.equal(retainedImageIds.length, 2);
  assert.deepEqual(f.writes.slice(start, start + 2), [['delete:service', keeper.id], ['delete:service', app.id]]);
  assert.equal(retainedDisks.length, 4);
  assert.equal(retainedDatabases.length, 2);
  assert.equal(f.disks.size, 5);
  assert.equal(f.databases.size, 3);
  assert.ok(f.disks.has('spindle-disk'));
  assert.ok(f.databases.has('spindle-db'));
  assert.ok(!f.writes.some(([action]) => ['delete:disk', 'delete:database'].includes(action)));
  assert.ok(f.images.has('spindle-image'));
  assert.equal(f.writes.every(([, id]) => id.startsWith('own-')), true);
});

const ANONYMOUS = without(FIXTURE, 'registryAuth');

test('a public image can be pulled with no registry credentials, and the plan shows and binds it', () => {
  assert.deepEqual(parseHostingSettings(JSON.stringify(ANONYMOUS)), ANONYMOUS);
  assert.deepEqual(parseHostingSettings(JSON.stringify(without(HEALTH_ONLY, 'registryAuth'))), without(HEALTH_ONLY, 'registryAuth'));
  for (const registryAuth of [
    { username: 'fixture' }, { password: 'fake-pull-token' }, {}, null, 'fake-pull-token',
    { username: '', password: 'fake-pull-token' }, { username: 'fixture', password: '' },
    { username: 'fixture', password: 'fake-pull-token', extra: 'x' },
  ]) {
    assert.throws(() => parseHostingSettings(JSON.stringify({ ...FIXTURE, registryAuth })), /Invalid private hosting settings/);
  }
  const args = { action: 'create', state: {}, recordFile: '/private/test.json', revision: 'fixture' };
  const anonymous = hostingPlan({ ...args, cfg: ANONYMOUS });
  const credentialed = hostingPlan({ ...args, cfg: FIXTURE });
  assert.match(anonymous.pull, /^anonymous: public image/);
  assert.equal(credentialed.pull, 'registry credentials');
  assert.doesNotMatch(JSON.stringify([anonymous, credentialed]), /fake-operator|fake-runtime|fake-pull/);
  assert.throws(() => confirmHostingPlan(anonymous, credentialed.fingerprint), /confirmed fingerprint/);
  assert.throws(() => confirmHostingPlan(credentialed, anonymous.fingerprint), /confirmed fingerprint/);
  confirmHostingPlan(anonymous, anonymous.fingerprint);
});

test('an anonymous import sends no registry credentials, and a credentialed one sends them', async () => {
  const marker = 'f'.repeat(64);
  const imageId = 'd'.repeat(64);
  for (const registryAuth of [undefined, FIXTURE.registryAuth]) {
    const bodies = [];
    const control = createImageControl({ apiKey: FIXTURE.apiKey, region: FIXTURE.region, wait: async () => {},
      async fetchImage(path, options) {
        if (options.method === 'POST') bodies.push(JSON.parse(options.body));
        return new Response(JSON.stringify({ success: true, data: { image_id: imageId, private: true, status: 'ready',
          source: FIXTURE.source, start: { env: { ARCHIE_IMAGE_BUILD_NONCE: marker } }, created_at: CREATED } }));
      },
    });
    await control.build({ source: FIXTURE.source, registryAuth, marker, onAccepted() {} });
    assert.equal(bodies.length, 1);
    if (registryAuth) assert.deepEqual(bodies[0].registry_auth, registryAuth);
    else assert.ok(!('registry_auth' in bodies[0]));
  }
});

test('a guarded setup completes with an anonymous pull', async () => {
  const f = fixture({ registryAuth: undefined }); // the fixture spreads over FIXTURE, so clear the field
  await f.create();
  assert.ok(f.record.entries.image?.id);
  assert.ok([...f.services.values()].some(({ name }) => name === f.names.app));
});

test('the importing capability sends one build request and rejects an older image', async () => {
  let calls = [];
  const marker = 'f'.repeat(64);
  const imageId = 'd'.repeat(64);
  const image = (phase, nonce) => ({ success: true, data: { image_id: imageId, private: true,
    status: phase, source: FIXTURE.source, start: { env: { ARCHIE_IMAGE_BUILD_NONCE: nonce } }, created_at: CREATED } });
  const control = createImageControl({ apiKey: FIXTURE.apiKey, region: FIXTURE.region, wait: async () => {},
    async fetchImage(path, options) {
      calls.push([path, options.method]);
      const builder = options.method === 'POST';
      if (builder) assert.equal(JSON.parse(options.body).start.env.ARCHIE_IMAGE_BUILD_NONCE, marker);
      assert.equal(options.redirect, 'error');
      return new Response(JSON.stringify(image(builder ? 'building' : 'ready', marker)));
    },
  });
  assert.equal((await control.build({ source: FIXTURE.source, registryAuth: FIXTURE.registryAuth, marker, onAccepted() {} })).imageId, imageId);
  assert.deepEqual(calls.map(([, method]) => method), ['POST', 'GET']);

  calls = [];
  const wrong = createImageControl({ apiKey: FIXTURE.apiKey, region: FIXTURE.region,
    async fetchImage(path, options) { calls.push([path, options.method]); return new Response(JSON.stringify(image('ready', 'foreign'))); },
  });
  await assert.rejects(wrong.build({ source: FIXTURE.source, registryAuth: FIXTURE.registryAuth, marker, onAccepted() {} }), /confirmed request/);
  assert.deepEqual(calls.map(([, method]) => method), ['POST']);
});


test('a disk reuse response after preflight leaves no owned disk and no cleanup delete', async () => {
  const diskId = 'dsk-0123456789abcdef';
  const requests = [];
  const control = createDiskControl({ apiKey: FIXTURE.apiKey, region: FIXTURE.region,
    async fetchDisk(url, options) {
      requests.push([url, options.method]);
      return new Response(JSON.stringify({ success: true, data: { diskId } }), { status: 200 });
    },
  });
  await assert.rejects(control.create({ name: 'archie-test-rehearsal24-data' }), /newly created disk/);
  assert.equal(requests.length, 1);

  const f = fixture();
  f.refuseDiskCreate();
  await assert.rejects(f.create(), /newly created disk/);
  const state = await f.record.read();
  assert.equal(state.pending, 'data');
  assert.deepEqual(state.entries, {});
  await assert.rejects(f.deployment().guard.cleanup(state), /unambiguous test record/);
  assert.deepEqual(f.writes, []);
});

test('a confirmed image ID survives a lost poll and resuming setup never reimports it', async () => {
  const f = fixture();
  f.loseImagePoll();
  await assert.rejects(f.create(), /lost image poll/);
  const state = await f.record.read();
  assert.equal(state.pending, 'image');
  assert.equal(state.entries.image.id, f.writes.find(([action]) => action === 'create:image')[1]);
  assert.ok(!f.writes.some(([action]) => action === 'create:service'));
  await f.create();
  assert.equal(f.writes.filter(([action]) => action === 'create:image').length, 1);
  assert.ok(f.writes.some(([action]) => action === 'create:service'));
});


test('release verification ignores inherited Git directory and worktree overrides', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'archie-release-check-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const primary = join(folder, 'primary');
  const other = join(folder, 'other');
  for (const repo of [primary, other]) {
    await mkdir(repo);
    const git = (args) => execFileSync('git', args, { cwd: repo, env: { PATH: process.env.PATH }, stdio: 'ignore' });
    git(['init', '--quiet']);
    await writeFile(join(repo, 'fixture.txt'), 'same tracked contents');
    git(['add', 'fixture.txt']);
    git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', repo]);
  }
  const ownHead = (await verifyHostingCheckout(primary)).revision;
  const foreignHead = (await verifyHostingCheckout(other)).revision;
  assert.notEqual(ownHead, foreignHead);
  const previous = Object.fromEntries(['GIT_DIR', 'GIT_WORK_TREE'].map((name) => [name, process.env[name]]));
  try {
    process.env.GIT_DIR = join(other, '.git');
    process.env.GIT_WORK_TREE = primary;
    assert.deepEqual(await verifyHostingCheckout(primary), { root: primary, revision: ownHead });
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('a setup that stopped before the service resumes on the recorded disks and database with a new image, and keeps the old one', async () => {
  const f = fixture({ registryAuth: undefined });
  const env = { ARCHIL_API_KEY: f.cfg.runtimeApiKey };
  // Stop where the first rehearsal stopped: everything recorded up to the image, no service, nothing pending.
  const stopping = { read: () => f.record.read(), write: (value) => value.pending === 'app' ? Promise.reject(new Error('stopped before the service')) : f.record.write(value) };
  await assert.rejects(f.deployment(f.cfg, f.record, stopping).controller.create({ ...f.cfg, env }), /stopped before the service/);
  const stopped = await f.record.read();
  assert.deepEqual(Object.keys(stopped.entries).sort(), ['backups', 'data', 'database', 'image']);
  assert.equal(stopped.pending, undefined);
  const before = structuredClone(stopped.entries);
  // The same source has nothing to set aside.
  assert.throws(() => f.deployment().guard.deployment.retireUnusedImage(), /creation record/);
  assert.equal(hostingPlan({ action: 'create', cfg: f.cfg, state: stopped, recordFile: 'record.json', revision: 'r' }).image, undefined);

  const next = { ...f.cfg, source: `ghcr.io/luca-archil/archie-bot/archie-host@sha256:${'b'.repeat(64)}` };
  const preview = hostingPlan({ action: 'create', cfg: next, state: stopped, recordFile: 'record.json', revision: 'r' });
  assert.match(preview.image, new RegExp(`recorded image ${before.image.id} runs nowhere and stays retained, never deleted`));
  // The preview never promises a set-aside that create would refuse.
  const midUpdate = { ...stopped, entries: { ...stopped.entries, replacementImage: before.image } };
  assert.equal(hostingPlan({ action: 'create', cfg: next, state: midUpdate, recordFile: 'record.json', revision: 'r' }).image, undefined);
  const journal = authenticatedRecord(f.storage, next);
  await f.deployment(next, journal).controller.create({ ...next, env });

  const done = await journal.read();
  for (const slot of ['data', 'backups', 'database']) assert.deepEqual(done.entries[slot], before[slot]);
  assert.equal(done.entries.image.source, next.source);
  assert.notEqual(done.entries.image.id, before.image.id);
  assert.deepEqual(done.retainedImages, [before.image]);
  assert.ok(f.images.has(before.image.id));
  const made = (kind) => f.writes.filter(([action]) => action === `create:${kind}`).length;
  assert.deepEqual([made('disk'), made('database'), made('image')], [3, 1, 2]); // the third disk is the keeper's
  assert.ok(!f.writes.some(([action]) => action.startsWith('delete:')));
  assert.ok([...f.services.values()].some(({ name, imageId }) => name === f.names.app && imageId === done.entries.image.id));

  // Once a service runs an image, another source goes through update, never create.
  const later = { ...next, source: `ghcr.io/luca-archil/archie-bot/archie-host@sha256:${'c'.repeat(64)}` };
  await assert.rejects(f.deployment(later, authenticatedRecord(f.storage, later)).controller.create({ ...later, env }), /Use update/);
  assert.equal(made('image'), 2);
});

test('a practice run starts without ARCHIE_DISCORD_FILE, as live does, and with separate users on', async () => {
  for (const about of [HEALTH_ONLY, {}]) {
    const f = fixture(about);
    await f.deployment().controller.create({ ...f.cfg, env: serviceEnv(f.cfg) });
    const { env } = [...f.services.values()].find(({ name }) => name === f.names.app);
    assert.equal(env.ARCHIE_VAULT_FILE, '/mnt/archil/keys.json');
    assert.equal(env.ARCHIE_SEPARATE_USERS, 'on');
    assert.ok(!('ARCHIE_DISCORD_FILE' in env));
  }
  // A live service made from nothing still gets it: only the one that exists is from before the name.
  const f = fixture({ ...HEALTH_ONLY, mode: 'live', deployment: 'live', sealKey: randomBytes(32).toString('base64') });
  await f.deployment().controller.create({ ...f.cfg, env: serviceEnv(f.cfg) });
  assert.equal([...f.services.values()].find(({ name }) => name === f.names.app).env.ARCHIE_DISCORD_FILE, '/mnt/archil/discord-keys.json');
});

// A controller whose install step can be changed just before the guard checks it, as one rehearsal run would see it.
function installingWith(f, before, cfg = f.cfg, journal = f.record) {
  const { guard } = f.deployment(cfg, journal);
  const resources = { ...guard.deployment, async installService(slot, options) {
    return guard.deployment.installService(slot, (await before(slot, options)) ?? options);
  } };
  return createArchilDeployment({ resources, record: journal, region: cfg.region, checkHealth: async () => true,
    maintenance: { async migrate() {}, async backup() {}, async checkBackup() {}, async restore() {} } });
}
const archilAnswer = (status, code) => Object.assign(
  new Error('install refused: disk dsk-0000feed at svc-postgres-x.example.com, key fake-operator-key'), { status, code });
const appOnly = (run) => async (current, options) => (current === 'app' ? run(options) : options);

test('each refused app install names its step with a code from the fixed list', async () => {
  const cases = [
    ['INSTALL_FIELDS', () => (options) => ({ ...options, args: ['--inspect'] })],
    ['INSTALL_SETTINGS', () => (options) => ({ ...options, port: 9090 })],
    ['IMAGE_CHECK', (f) => () => { f.images.get(f.record.entries.image.id).status = 'building'; }],
    ['HEALTH_ENV_KEY', () => (options) => ({ ...options, env: { ...options.env, ARCHIL_REGION: 'aws-us-west-2' } })],
    ['HEALTH_ENV_NAMES', () => (options) => ({ ...options, env: { ...options.env, NODE_OPTIONS: '--inspect' } })],
    ['HEALTH_ENV_FILES', () => (options) => ({ ...options, env: { ...options.env, ARCHIE_LOG_DIR: '/tmp' } })],
    // Live has no such name, so a practice run may not have it either: it would hide what an image does without it.
    ['HEALTH_ENV_NAMES', () => (options) => ({ ...options, env: { ...options.env, ARCHIE_DISCORD_FILE: '/mnt/archil/discord-keys.json' } })],
    // A rehearsal's marker is exactly 'env' and always present; a missing or other marker is refused.
    ['HEALTH_ENV_SETTINGS', () => (options) => ({ ...options, env: { ...options.env, ARCHIE_SETTINGS: 'file' } })],
    ['HEALTH_ENV_SETTINGS', () => (options) => ({ ...options, env: Object.fromEntries(Object.entries(options.env).filter(([name]) => name !== 'ARCHIE_SETTINGS')) })],
    ['HEALTH_ENV_FILES', () => (options) => ({ ...options, env: { ...options.env, ARCHIE_SEPARATE_USERS: 'off' } })],
    // The address the service gets differs from a fresh read of the recorded database.
    ['HEALTH_ENV_DATABASE_URL', (f) => () => { f.databases.get(f.record.entries.database.id).connectionString = 'postgres://moved'; }],
    ['DATABASE_CHECK', (f) => () => { f.databases.delete(f.record.entries.database.id); }],
    ['SERVICE_NAME_IN_USE', (f) => async () => { await f.disks.get(f.record.entries.data.id).services.install({ name: f.names.app }); }],
    ['MOUNTS', () => (options) => ({ ...options, mounts: [{ path: '/mnt/archil' }] })],
    ['INSTALL_REFUSED', (f) => () => { f.disks.get(f.record.entries.data.id).services.install = async () => { throw archilAnswer(400, 'bad_request'); }; }],
    ['INSTALL_RESULT', (f) => () => {
      const services = f.disks.get(f.record.entries.data.id).services;
      const install = services.install;
      services.install = async (options) => ({ ...await install(options), name: 'renamed' });
    }],
  ];
  for (const [reason, change] of cases) {
    const f = fixture(HEALTH_ONLY);
    const run = installingWith(f, appOnly(change(f)));
    const error = await run.create({ ...f.cfg, env: serviceEnv(f.cfg) }).then(() => null, (caught) => caught);
    assert.ok(error instanceof HostingRefusal, reason);
    assert.equal(error.reason, reason);
    assert.ok(REASONS.includes(describeFailure(error).match(/^Reason: ([A-Z_]+)/)[1]), reason);
    assert.equal((await f.record.read()).pending, 'app', reason);
    assert.equal(f.record.entries.app, undefined, reason);
  }
});

test('the operator line carries a code, status and known Archil code only, never the message', () => {
  const refused = new HostingRefusal('INSTALL_REFUSED', { cause: archilAnswer(400, 'bad_request') });
  assert.equal(describeFailure(refused), 'Reason: INSTALL_REFUSED (HTTP 400, bad_request)');
  assert.equal(describeFailure(new HostingRefusal('INSTALL_REFUSED', { cause: archilAnswer(422, 'disk dsk-1 at host.example') })),
    'Reason: INSTALL_REFUSED (HTTP 422)');
  assert.equal(describeFailure(new HostingRefusal('INSTALL_REFUSED', { cause: archilAnswer(200, 'bad_request') })), 'Reason: INSTALL_REFUSED');
  assert.equal(describeFailure(new HostingRefusal('a reason from elsewhere')), 'Reason: RECORD_MISMATCH');
  assert.equal(describeFailure(archilAnswer(500, 'internal_server_error')), 'Reason: UNCODED (HTTP 500, internal_server_error)');
  assert.equal(describeFailure(new Error('postgresql://user:secret@host.example/db')), 'Reason: UNCODED');
  assert.equal(describeFailure(undefined), 'Reason: UNCODED');
  for (const line of [refused, archilAnswer(400, 'fake-operator-key')].map(describeFailure)) {
    assert.doesNotMatch(line, /dsk-|example|fake-operator|secret/);
  }
});

test('the resume run as recorded: Archil refusing the install leaves pending app, and the CLI line names it', async () => {
  const f = fixture({ ...HEALTH_ONLY, registryAuth: undefined });
  // Stop where the first rehearsal stopped, with the old image recorded and nothing pending.
  const stopping = { read: () => f.record.read(), write: (value) => value.pending === 'app' ? Promise.reject(new Error('stopped')) : f.record.write(value) };
  await assert.rejects(f.deployment(f.cfg, f.record, stopping).controller.create({ ...f.cfg, env: serviceEnv(f.cfg) }), /stopped/);
  const next = { ...f.cfg, source: `ghcr.io/luca-archil/archie-bot/archie-host@sha256:${'b'.repeat(64)}` };
  const journal = authenticatedRecord(f.storage, next);
  const run = installingWith(f, appOnly(() => {
    f.disks.get(f.record.entries.data.id).services.install = async () => { throw archilAnswer(400, 'bad_request'); };
  }), next, journal);
  const error = await run.create({ ...next, env: serviceEnv(next) }).then(() => null, (caught) => caught);
  assert.equal(describeFailure(error), 'Reason: INSTALL_REFUSED (HTTP 400, bad_request)');
  const after = await journal.read();
  assert.equal(after.pending, 'app');
  assert.equal(after.entries.image.source, next.source);
  assert.equal(after.retainedImages.length, 1);
  assert.ok(![...f.services.values()].some(({ name }) => name === f.names.app));
});

// A controller over the guard with some of its operations changed.
const over = (f, change) => createArchilDeployment({ resources: change(f.deployment().guard.deployment), record: f.record, region: f.cfg.region, checkHealth: async () => true, maintenance: {} });

test('separate users: on unless a test rehearsal\'s settings say off, and live never takes the choice', () => {
  const live = { ...without(FIXTURE, 'runtimeApiKey'), mode: 'live', deployment: 'live', sealKey: randomBytes(32).toString('base64'),
    env: { ARCHIE_SANDBOX_IMAGE_ID: GATE_PASSED_IMAGE_ID, ARCHIE_GATE_PASSED_IMAGE_ID: GATE_PASSED_IMAGE_ID } };
  const parse = (cfg) => parseHostingSettings(JSON.stringify(cfg));
  assert.equal(parse({ ...FIXTURE, separateUsers: 'off' }).separateUsers, 'off');
  assert.equal(parse({ ...HEALTH_ONLY, separateUsers: 'off' }).separateUsers, 'off');
  assert.ok(parse(live));
  for (const cfg of [{ ...live, separateUsers: 'off' }, { ...live, separateUsers: 'on' }, ...['on', '', 'OFF', false, true, null].map((separateUsers) => ({ ...FIXTURE, separateUsers })),
    { ...FIXTURE, env: { ARCHIE_SEPARATE_USERS: 'off' } }]) assert.throws(() => parse(cfg), /Invalid private hosting settings/);
  // The preview says it only when it is off, and the fingerprint binds it.
  const plan = (cfg) => hostingPlan({ action: 'create', cfg, state: {}, recordFile: '/private/test.json', revision: 'fixture' });
  assert.equal('separateUsers' in plan(FIXTURE), false);
  assert.match(plan({ ...FIXTURE, separateUsers: 'off' }).separateUsers, /^off/);
  assert.notEqual(plan(FIXTURE).fingerprint, plan({ ...FIXTURE, separateUsers: 'off' }).fingerprint);
});

test('separate users off: the service never gets the name, from the first install on, on live\'s old image too; the default sends on', async () => {
  const OLD = 'ghcr.io/luca-archil/archie-bot/archie-host@sha256:30f867abf39592c71addbf85d62884659e57dac080f6696e1d3308cc37528196';
  for (const mode of [{}, HEALTH_ONLY]) {
    for (const [choice, expected] of [[{}, 'on'], [{ separateUsers: 'off' }, undefined]]) {
      const f = fixture({ ...mode, ...choice, source: OLD, backupKey: randomBytes(32).toString('base64'), migrationPolicy: 'backward-compatible' });
      parseHostingSettings(JSON.stringify(f.cfg.healthOnly ? without(f.cfg, 'runtimeApiKey') : f.cfg)); // settings the operator would accept
      const sent = [];
      const run = over(f, (deployment) => ({ ...deployment,
        installService: (slot, options) => { if (slot === 'app') sent.push(options.env); return deployment.installService(slot, options); },
        updateApp: (options) => { sent.push(options.env); return deployment.updateApp(options); } }));
      await run.create({ ...f.cfg, env: serviceEnv(f.cfg) });
      assert.deepEqual(sent.map((env) => env.ARCHIE_SEPARATE_USERS), [expected, expected]);
      assert.equal(sent.some((env) => 'ARCHIE_SEPARATE_USERS' in env), expected === 'on');
      assert.equal((await f.record.read()).separateUsers, choice.separateUsers);
    }
  }
});

test('separate users: the guard refuses an app whose environment is not the plan\'s choice, at the install and at the update', async () => {
  const flip = (options) => ({ ...options, env: options.env.ARCHIE_SEPARATE_USERS === 'on' ? without(options.env, 'ARCHIE_SEPARATE_USERS') : { ...options.env, ARCHIE_SEPARATE_USERS: 'on' } });
  for (const mode of [{}, HEALTH_ONLY]) {
    for (const choice of [{}, { separateUsers: 'off' }]) {
      const f = fixture({ ...mode, ...choice });
      const run = over(f, (deployment) => ({ ...deployment, installService: (slot, options) => deployment.installService(slot, slot === 'app' ? flip(options) : options) }));
      await assert.rejects(run.create({ ...f.cfg, env: serviceEnv(f.cfg) }), HostingRefusal);
      assert.equal(f.services.size, 0);
      const g = fixture({ ...mode, ...choice });
      const later = over(g, (deployment) => ({ ...deployment, updateApp: (options) => deployment.updateApp(flip(options)) }));
      await assert.rejects(later.create({ ...g.cfg, env: serviceEnv(g.cfg) }), HostingRefusal);
      assert.equal(g.writes.some(([kind]) => kind === 'update:service'), false);
    }
  }
});

test('separate users: a record keeps the choice it was made with, so neither settings run on the other\'s record', async () => {
  for (const [made, other] of [[{}, { separateUsers: 'off' }], [{ separateUsers: 'off' }, {}]]) {
    const f = fixture(made);
    await f.deployment().controller.create({ ...f.cfg, env: serviceEnv(f.cfg) });
    await assert.rejects(authenticatedRecord(f.storage, { ...FIXTURE, ...other }).read(), /does not match/);
    assert.ok(await authenticatedRecord(f.storage, f.cfg).read());
  }
});

test('secrets: the update leaves separate users to the release file: off there sends no name, on there sends on', async () => {
  for (const [value, expected] of [['off', undefined], ['on', 'on']]) {
    const file = JSON.stringify({ version: 1, revision: 1, env: { SLACK_APP_ID: 'A0FIXTURE1', SLACK_TEAM_ID: 'T0FIXTURE1', SLACK_CLIENT_ID: '1234567890.1234567890', DISCORD_APP_ID: '', DISCORD_PUBLIC_KEY: '',
      ARCHIE_SANDBOX_IMAGE_ID: GATE_PASSED_IMAGE_ID, ARCHIE_GATE_PASSED_IMAGE_ID: GATE_PASSED_IMAGE_ID, ARCHIE_DB_POOL_MAX: '5', ARCHIE_SEPARATE_USERS: value, ARCHIE_OWN_APPS: 'off', ARCHIE_MACHINE_MB: '', ARCHIE_RELAY: 'off', ARCHIE_SIGN_IN: 'off', ARCHIE_PAGE_CHAT: 'off', ARCHIE_CONTACT: '', ARCHIE_HOOKS: 'off', ARCHIE_EVENTS: 'off' } });
    const cfg = withReleaseSettings({ ...without(FIXTURE, 'runtimeApiKey'), mode: 'live', deployment: 'live', sealKey: randomBytes(32).toString('base64'), env: {} }, file);
    const f = fixture(cfg);
    await f.deployment().controller.create({ ...f.cfg, env: serviceEnv(f.cfg) });
    const app = [...f.services.values()].find(({ name }) => name === f.names.app);
    app.env = without(app.env, 'ARCHIE_SEPARATE_USERS'); // live was made before the name existed
    await f.deployment().controller.setSecrets({
      ARCHIL_API_KEY: `key-${'r'.repeat(40)}`, ARCHIE_VAULT_KEY: randomBytes(32).toString('base64'),
      SLACK_SIGNING_SECRET: 'a1'.repeat(16), SLACK_CLIENT_SECRET: 'b2'.repeat(16), SLACK_BOT_TOKEN: 'xoxb-1234-5678-fixture',
    }, { releaseSettings: cfg.releaseSettings });
    assert.equal(app.env.ARCHIE_SEPARATE_USERS, expected);
    assert.equal('ARCHIE_SEPARATE_USERS' in app.env, value === 'on');
    // What the image does with it at its next start: the release file's value, not a refusal.
    assert.equal(withLiveSettings(app.env, { read: () => file }).ARCHIE_SEPARATE_USERS, value);
  }
});

test('diagnose reads only a recorded image\'s marker, failure and day logs, scrubbed, and changes nothing', async () => {
  const f = fixture();
  await f.create();
  const reads = [];
  const files = new Map();
  const guard = createHostingGuard({ archil: { disks: { list: async () => [...f.disks.values()], get: async (id) => f.disks.get(id) } },
    postgres: { list: async () => [...f.databases.values()], get: async (id) => f.databases.get(id) },
    record: f.record, cfg: f.cfg, imageControl: f.imageControl, diskControl: {
      async readFile(id, key) {
        reads.push([id, key]);
        if (!files.has(key)) throw Object.assign(new Error('missing'), { status: 404 });
        return Buffer.from(files.get(key));
      },
    } });
  const controller = createArchilDeployment({ resources: guard.deployment, record: f.record, region: f.cfg.region,
    checkHealth: async () => true, maintenance: {} });
  const recorded = await f.record.read();
  const { id: imageId, createdAt } = recorded.entries.image;
  const release = createHash('sha256').update(imageId).update(':').update('app').digest('hex');
  const day = createdAt.slice(0, 10);
  files.set(`backups/pre-${release.slice(0, 16)}/failed.json`, JSON.stringify({ release, step: 'backup', reason: 'ERROR',
    detail: 'pg_dump exit 1, version-mismatch', at: '2026-12-19T07:02:00.000Z', extra: 'postgres://u:pw-secret@db:5432/x' }));
  const log = [...Array.from({ length: 249 }, (_, n) => `line ${n}`), 'connect postgres://archie:pw-secret@db.internal:5432/archie failed xoxb-1-2-3'];
  files.set(`logs/${day}.log`, `${log.join('\n')}\n`);

  const writes = f.writes.length;
  const result = await controller.diagnose(imageId);
  assert.equal(f.writes.length, writes); // reads only: nothing on Archil changed
  assert.equal(result.release, release);
  assert.equal(result.marker, null);
  assert.deepEqual(result.failed, { release: 'this release', step: 'backup', reason: 'ERROR', detail: 'pg_dump exit 1, version-mismatch', facts: null,
    at: '2026-12-19T07:02:00.000Z' });
  // Facts: a record in the fixed format shows; a forged one with a bare host name or a synthetic secret reads as null.
  const key = `backups/pre-${release.slice(0, 16)}/failed.json`;
  const good = 'installed libpq 19.1-1.pgdg13+1; installed openssl 3.5.1-1+deb13u1; bundle ok; service certenv none; sslmode verify-full; root system; port 443';
  for (const [facts, want] of [[good, good], [good.replace('19.1-1.pgdg13+1', 'db-host.example.test'), null], [good.replace('bundle ok', 'bundle hunter2-synthetic'), null]]) {
    files.set(key, JSON.stringify({ release, step: 'backup', reason: 'PG_DUMP', detail: 'pg_dump exit 1, tls', facts, at: '2026-12-19T07:02:00.000Z' }));
    const again = await controller.diagnose(imageId);
    assert.equal(again.failed.facts, want);
    assert.doesNotMatch(JSON.stringify(again), /db-host\.example|hunter2/);
  }
  const found = result.logs.find((entry) => entry.day === day);
  assert.equal(found.lines.length, 200);
  assert.equal(found.lines[0], 'line 50');
  assert.equal(found.redacted, 1);
  assert.doesNotMatch(JSON.stringify(result), /pw-secret|db\.internal|xoxb-/);
  const dataId = recorded.entries.data.id;
  assert.ok(reads.every(([id, key]) => id === dataId && /^(backups\/pre-[a-f0-9]{16}\/(complete|failed)\.json|logs\/\d{4}-\d{2}-\d{2}\.log)$/.test(key)));

  await assert.rejects(controller.diagnose('f'.repeat(64)), /image recorded for this deployment/);
  const data = await guard.deployment.getDisk('data', dataId);
  for (const key of [`backups/pre-${release.slice(0, 16)}/database.dump`, `backups/pre-${release.slice(0, 16)}/vault.json`,
    'logs/app.log', 'logs/../keys2.json', `logs/${day}.log/x`]) {
    await assert.rejects(data.getObject(key), /does not match its creation record/, key);
  }
  await assert.rejects(data.putObject(`logs/${day}.log`, Buffer.from('x')), /does not match its creation record/);
});

const refusedBeforeRequest = async (f) => {
  await assert.rejects(installingWith(f, appOnly((options) => ({ ...options, port: 9090 }))).create({ ...f.cfg, env: serviceEnv(f.cfg) }));
  return f.record.read();
};
const clearPlan = (f, state) => hostingPlan({ action: 'clear-pending', cfg: f.cfg, state, recordFile: 'r.json', revision: 'r' });
const refusedWith = async (promise) => (await promise.then(() => null, (caught) => caught))?.reason;

test('once the install request has left, the pending marker can never be cleared', async () => {
  for (const answer of [() => { throw archilAnswer(400, 'bad_request'); }, null]) {
    const f = fixture(HEALTH_ONLY);
    await assert.rejects(installingWith(f, appOnly(() => {
      const services = f.disks.get(f.record.entries.data.id).services;
      const install = services.install;
      // Refused by Archil, or made by Archil with the answer lost on the way back.
      services.install = answer ?? (async (options) => { await install(options); throw new Error('lost install response'); });
    })).create({ ...f.cfg, env: serviceEnv(f.cfg) }));
    const pending = await f.record.read();
    assert.deepEqual([pending.pending, pending.install.slot, pending.install.sent], ['app', 'app', true]);
    assert.throws(() => clearPlan(f, pending), /may have been sent/);
    const writes = f.writes.length;
    assert.equal(await refusedWith(f.deployment().controller.clearPending()), 'REQUEST_SENT');
    assert.deepEqual(await f.record.read(), pending);
    assert.equal(f.writes.length, writes);
  }
});

test('clear-pending drops a pending image that never ran, keeps it retained, and changes nothing else on Archil', async () => {
  const f = fixture();
  await f.create();
  const source = (c) => `ghcr.io/luca-archil/archie-bot/archie-host@sha256:${c.repeat(64)}`;
  // An update that built its replacement and stopped before the switch (as the live run of Dec 19 did).
  // The operator stops after building the image and before the switch: every service update fails, the rollback's too.
  const stopping = (cfg) => createArchilDeployment({ ...noDatabase,
    resources: { ...f.deployment(cfg).guard.deployment, async updateApp() { throw new Error('stand-in stop'); } },
    record: f.record, region: cfg.region, checkHealth: async () => true, maintenance: {} });
  const b = { ...f.cfg, source: source('b') };
  await assert.rejects(stopping(b).update({ ...b, migrationPolicy: 'backward-compatible' }), /stand-in stop/);
  const pending = await f.record.read();
  const dropped = pending.entries.replacementImage;
  assert.ok(dropped && !pending.pending);
  const c = { ...f.cfg, source: source('c') };
  await assert.rejects(stopping(c).update({ ...c, migrationPolicy: 'backward-compatible' }), /Finish the recorded update/);

  const plan = clearPlan(f, pending);
  assert.equal(plan.clear, `drop pending image ${dropped.id} (source ${dropped.source}) from the record only if the recorded app service runs recorded image ${pending.entries.image.id}; it stays retained, never deleted; before that, the database logins and sessions of attempt ${pending.loginSwitch.attempt} are ended in recorded database ${pending.entries.database.id}, and a role that blocks its late start is made there, and nothing is dropped unless that is confirmed; no other change on Archil`);
  assert.match(clearPlan(f, { ...pending, loginSwitch: undefined }).clear, /never deleted; changes nothing on Archil$/, 'without an attempt');
  assert.equal(plan.installRequest, undefined);
  assert.notEqual(plan.fingerprint, clearPlan(f, { ...pending, entries: { ...pending.entries, replacementImage: { ...dropped, id: 'img-other' } } }).fingerprint);

  // Refused while the app runs the replacement: then it did run.
  const app = [...f.services.values()].find(({ name }) => name === f.names.app);
  const running = app.imageId;
  app.imageId = dropped.id;
  assert.equal(await refusedWith(f.deployment().controller.clearPending()), 'PENDING_SLOT');
  assert.deepEqual(await f.record.read(), pending);
  app.imageId = running;

  const before = f.writes.length;
  const images = f.images.size;
  const { cleared } = await f.deployment().controller.clearPending();
  assert.equal(f.writes.length, before);
  assert.equal(f.images.size, images);
  assert.deepEqual(cleared, { droppedImage: dropped.id, source: source('b'), appImage: pending.entries.image.id });
  const after = await f.record.read();
  assert.equal(after.entries.replacementImage, undefined);
  assert.equal(after.replacementSource, undefined);
  assert.equal(after.entries.image.id, pending.entries.image.id);
  assert.ok(after.retainedImages.some(({ id }) => id === dropped.id));
  assert.deepEqual(after.clearedPending, [cleared]);
  assert.throws(() => clearPlan(f, after), /No pending service/);
  // The next update may choose another source again.
  await assert.rejects(stopping(c).update({ ...c, migrationPolicy: 'backward-compatible' }), /stand-in stop/);
});

test('a marker left by a guard refusal before the request is cleared on the list Archil returns, with the evidence kept', async () => {
  const f = fixture(HEALTH_ONLY);
  const pending = await refusedBeforeRequest(f);
  assert.deepEqual([pending.pending, pending.install.sent], ['app', false]);
  const plan = clearPlan(f, pending);
  assert.equal(plan.clear, `remove the pending app marker only if recorded disk ${pending.entries.data.id} lists no service named ${f.names.app}; changes nothing on Archil`);
  assert.equal(plan.installRequest, 'not sent: the guard refused before the request');
  assert.throws(() => clearPlan(f, {}), /No pending service/);
  assert.notEqual(plan.fingerprint, hostingPlan({ action: 'create', cfg: f.cfg, state: pending, recordFile: 'r.json', revision: 'r' }).fingerprint);

  const before = f.writes.length;
  const { cleared } = await f.deployment().controller.clearPending();
  assert.equal(f.writes.length, before); // reads only: nothing on Archil changed
  assert.deepEqual({ ...cleared, checkedAt: undefined },
    { slot: 'app', diskId: pending.entries.data.id, plannedName: f.names.app, servicesOnDisk: 0, checkedAt: undefined, requestSent: 'no' });
  const cleaned = await f.record.read();
  assert.deepEqual([cleaned.pending, cleaned.install], [undefined, undefined]);
  assert.deepEqual(cleaned.clearedPending, [cleared]);
  assert.deepEqual(cleaned.entries, pending.entries);
  assert.equal(await refusedWith(f.deployment().controller.clearPending()), 'PENDING_SLOT');
  await f.deployment().controller.create({ ...f.cfg, env: serviceEnv(f.cfg) });
  assert.ok([...f.services.values()].some(({ name, imageId }) => name === f.names.app && imageId === pending.entries.image.id));
  assert.equal((await f.record.read()).install, undefined);
});

test('a record without the pre-send mark is never cleared: older records, another slot, or an installSent mark', async () => {
  const f = fixture(HEALTH_ONLY);
  const { install, ...legacy } = await refusedBeforeRequest(f);
  assert.equal(install.sent, false);
  for (const variant of [
    legacy,
    { ...legacy, install: { slot: 'keeper', sent: false } },
    { ...legacy, install, installSent: { slot: 'app', at: new Date(0).toISOString() } },
    { ...legacy, installSent: { slot: 'app', at: new Date(0).toISOString() } },
    { ...legacy, install: { slot: 'app' } },
  ]) {
    await f.record.write(variant);
    assert.throws(() => clearPlan(f, variant), /may have been sent/);
    assert.equal(await refusedWith(f.deployment().controller.clearPending()), 'REQUEST_SENT');
    assert.equal((await f.record.read()).pending, 'app');
  }
  await f.record.write({ ...legacy, install });
  assert.equal((await f.deployment().controller.clearPending()).cleared.requestSent, 'no');
});

test('the absence evidence needs a service list Archil actually returned', async () => {
  const diskId = 'dsk-0123456789abcdef';
  const listing = (status, body) => createDiskControl({ apiKey: FIXTURE.apiKey, region: FIXTURE.region,
    async fetchDisk(url, options) {
      assert.equal(url, `https://control.green.us-west-2.aws.prod.archil.com/api/disks/${diskId}/services`);
      assert.equal(options.method, 'GET');
      return new Response(JSON.stringify(body), { status });
    } }).listServices(diskId);
  assert.deepEqual(await listing(200, { success: true, data: { services: [] } }), []);
  assert.deepEqual(await listing(200, { success: true, data: { services: [{ service_id: 's1', name: 'x' }] } }), [{ id: 's1', name: 'x' }]);
  for (const [status, body] of [
    [200, { success: true, data: {} }], [200, { success: true }], [200, { success: true, data: { services: null } }],
    [200, { success: false, data: { services: [] } }], [200, { success: true, data: { services: [{ name: 'x' }] } }],
    [404, { success: true, data: { services: [] } }], [500, {}],
  ]) {
    await assert.rejects(listing(status, body), /service list|list the disk services/, JSON.stringify(body));
  }
  await assert.rejects(createDiskControl({ apiKey: 'k', region: FIXTURE.region, fetchDisk: assert.fail }).listServices('../x'), /Invalid recorded disk ID/);

  // In the guard: an SDK list that reads as empty is not used as evidence.
  const f = fixture(HEALTH_ONLY);
  await refusedBeforeRequest(f);
  const { guard } = f.deployment();
  f.disks.get(f.record.entries.data.id).services.list = async () => [];
  await f.disks.get(f.record.entries.data.id).services.install({ name: f.names.app });
  assert.equal(await refusedWith(guard.deployment.pendingServiceAbsent('app')), 'SERVICE_EXISTS');
});

test('a keeper install with wrong settings is refused before any read', async () => {
  const f = fixture(HEALTH_ONLY);
  await f.deployment().controller.create({ ...f.cfg, env: serviceEnv(f.cfg) });
  const { guard } = f.deployment();
  let reads = 0;
  const disk = f.disks.get(f.record.entries.data.id);
  const get = disk.services.get;
  disk.services.get = async (id) => { reads++; return get(id); };
  const options = { imageId: f.record.entries.image.id, port: 8080, authMode: 'public', stopSignal: 'SIGTERM', stopTimeoutSeconds: 30,
    command: ['node', 'deploy/release.js', 'keeper', 'a'.repeat(64)], env: { OTHER: 'x' } };
  assert.ok(f.record.entries.keeper);
  assert.equal(await refusedWith(guard.deployment.installService('keeper', options)), 'INSTALL_SETTINGS');
  assert.equal(reads, 0);
});

// The stuck rehearsal record: Archil refused the app install, and the record predates the install mark.
const legacyStuck = async ({ recent = false } = {}) => {
  const f = fixture(HEALTH_ONLY);
  await assert.rejects(installingWith(f, appOnly(() => {
    const services = f.disks.get(f.record.entries.data.id).services;
    const install = services.install;
    services.install = () => { services.install = install; throw archilAnswer(400, 'bad_request'); };
  })).create({ ...f.cfg, env: serviceEnv(f.cfg) }));
  const { install, ...legacy } = await f.record.read();
  assert.equal(install.sent, true);
  // The stand-ins' creation times are long past; a recent run carries the last creation at about now.
  if (recent) {
    const now = new Date().toISOString();
    legacy.entries.image.createdAt = now;
    f.images.get(legacy.entries.image.id).createdAt = now;
  }
  await f.record.write(legacy);
  return { f, legacy: await f.record.read() };
};
const adoptPlan = (f, state) => hostingPlan({ action: 'adopt', cfg: f.cfg, state, recordFile: 'r.json', revision: 'r' });

test('adopt keeps an older stuck record and every recorded ID, drops only the pending marker, and changes nothing on Archil', async () => {
  const { f, legacy } = await legacyStuck();
  assert.equal(await refusedWith(f.deployment().controller.clearPending()), 'REQUEST_SENT');
  const plan = adoptPlan(f, legacy);
  assert.match(plan.adopt, new RegExp(`recorded disk ${legacy.entries.data.id} lists no service named ${f.names.app}; creates and deletes nothing`));
  assert.deepEqual(plan.recorded.map(([slot]) => slot).sort(), ['backups', 'data', 'database', 'image']);
  assert.match(plan.installRequest, /^unknown/);
  assert.notEqual(plan.fingerprint, hostingPlan({ action: 'create', cfg: f.cfg, state: legacy, recordFile: 'r.json', revision: 'r' }).fingerprint);

  const writes = f.writes.length;
  const { adopted } = await f.deployment().controller.adoptPending();
  assert.equal(f.writes.length, writes);
  const after = await f.record.read();
  assert.deepEqual([after.pending, after.entries, after.retainedImages], [undefined, legacy.entries, legacy.retainedImages]);
  assert.deepEqual(after.adoptedPending, [adopted]);
  assert.deepEqual(adopted.verified, Object.entries(legacy.entries).map(([slot, item]) => [slot, item.id]));
  assert.deepEqual([adopted.diskId, adopted.plannedName, adopted.servicesOnDisk], [legacy.entries.data.id, f.names.app, 0]);
  assert.equal(await refusedWith(f.deployment().controller.adoptPending()), 'PENDING_SLOT');
  assert.throws(() => adoptPlan(f, after), /predates the install mark/);

  await f.deployment().controller.create({ ...f.cfg, env: serviceEnv(f.cfg) });
  assert.ok([...f.services.values()].some(({ name, imageId }) => name === f.names.app && imageId === legacy.entries.image.id));
  // The resume makes the app first, reuses every recorded disk, database and image, and deletes nothing.
  const resumed = f.writes.slice(writes).map(([kind]) => kind);
  assert.equal(resumed[0], 'create:service');
  assert.ok(!resumed.some((kind) => kind.startsWith('delete:') || ['create:image', 'create:database'].includes(kind)));
  assert.deepEqual(Object.fromEntries(Object.entries((await f.record.read()).entries).filter(([slot]) => slot in legacy.entries)), legacy.entries);
});

test('adopt refuses when a planned service exists, a recorded resource no longer matches, is too recent, or the record has an install mark', async () => {
  {
    const { f, legacy } = await legacyStuck({ recent: true });
    const writes = f.writes.length;
    assert.equal(await refusedWith(f.deployment().controller.adoptPending()), 'ADOPT_TOO_RECENT');
    assert.deepEqual([await f.record.read(), f.writes.length], [legacy, writes]);
  }
  {
    const { f, legacy } = await legacyStuck();
    const data = f.disks.get(legacy.entries.data.id);
    const made = await data.services.install({ name: f.names.app });
    assert.ok(['SERVICE_NAME_IN_USE', 'SERVICE_EXISTS'].includes(await refusedWith(f.deployment().controller.adoptPending())));
    await data.services.delete(made.id);
    f.disks.get(legacy.entries.backups.id).name = 'someone-elses';
    assert.equal(await refusedWith(f.deployment().controller.adoptPending()), 'RECORD_MISMATCH');
    assert.deepEqual(await f.record.read(), legacy);
  }
  const f = fixture(HEALTH_ONLY);
  const sent = await refusedBeforeRequest(f);
  assert.throws(() => adoptPlan(f, sent), /predates the install mark/);
  assert.equal(await refusedWith(f.deployment().controller.adoptPending()), 'PENDING_SLOT');
  await f.record.write({ ...sent, install: { slot: 'app', sent: true, at: new Date(0).toISOString() } });
  assert.equal(await refusedWith(f.deployment().controller.adoptPending()), 'PENDING_SLOT');
  await f.record.write({ ...sent, install: undefined, installSent: { slot: 'app', at: new Date(0).toISOString() } });
  assert.equal(await refusedWith(f.deployment().controller.adoptPending()), 'PENDING_SLOT');
});

test('update and restore are refused before anything is made when ARCHIE_VAULT_KEY is missing or not 32 bytes', () => {
  const key = randomBytes(32).toString('base64');
  const base = { cfg: FIXTURE, state: {}, recordFile: '/private/test.json', revision: 'fixture' };
  for (const [action, backup] of [['update'], ['restore', '2026-12-18T05-20-41-000Z']]) {
    for (const env of [{}, { ARCHIE_VAULT_KEY: 'fake-vault' }, { ARCHIE_VAULT_KEY: randomBytes(16).toString('base64') }]) {
      assert.throws(() => hostingPlan({ ...base, action, backup, cfg: { ...FIXTURE, env } }), (error) => error.reason === 'BACKUP_KEY', action);
    }
    // Health-only holds no variables at all, so it can never update or restore: it is rebuilt.
    assert.throws(() => hostingPlan({ ...base, action, backup, cfg: HEALTH_ONLY }), (error) => error.reason === 'BACKUP_KEY');
    assert.equal(hostingPlan({ ...base, action, backup, cfg: { ...FIXTURE, env: { ARCHIE_VAULT_KEY: key } } }).action, action);
  }
  assert.equal(hostingPlan({ ...base, action: 'create', cfg: HEALTH_ONLY }).action, 'create');
});

test('copy-backups needs the backup key and both recorded disks, and the plan says that whole dumps are read and nothing is deleted', () => {
  const state = { data: 'dsk-data', backups: 'dsk-backups' };
  const env = { ARCHIE_VAULT_KEY: randomBytes(32).toString('base64') };
  const base = { action: 'copy-backups', cfg: { ...FIXTURE, env }, state, recordFile: '/private/test.json', revision: 'fixture' };
  const plan = hostingPlan(base);
  assert.match(plan.copyBackups, /^reads the database backups.* on data disk dsk-data, WHOLE DATABASE DUMPS INCLUDED, .* to backups disk dsk-backups\..*The copying deletes nothing.*starts nothing/);
  assert.equal(plan.backupSeal, 'ARCHIE_VAULT_KEY (test only)');
  assert.throws(() => hostingPlan({ ...base, cfg: { ...FIXTURE, env: {} } }), (error) => error.reason === 'BACKUP_KEY');
  for (const missing of ['data', 'backups']) assert.throws(() => hostingPlan({ ...base, state: { ...state, [missing]: undefined } }), /names no data disk and backups disk/);
  assert.match(hostingPlan({ ...base, action: 'update' }).copyBackups, /^once the release is recorded, .*if copying fails the release stays$/);
  assert.equal('copyBackups' in hostingPlan({ ...base, action: 'create' }), false);
  assert.match(hostingPlan({ ...base, action: 'update' }).expireBackups, /DELETES, on data disk dsk-data and backups disk dsk-backups, .* MORE THAN 7 DAYS AGO, but only those with a sealed copy that says so/);
  for (const action of ['copy-backups', 'create']) assert.equal('expireBackups' in hostingPlan({ ...base, action }), false);
});

test('live updates and restores need the settings\' own backup key, since ARCHIE_VAULT_KEY is only in the console (pre-live 19)', () => {
  const sealKey = randomBytes(32).toString('base64');
  const backupKey = randomBytes(32).toString('base64');
  const images = { ARCHIE_SANDBOX_IMAGE_ID: GATE_PASSED_IMAGE_ID, ARCHIE_GATE_PASSED_IMAGE_ID: GATE_PASSED_IMAGE_ID };
  const live = { ...without(FIXTURE, 'runtimeApiKey'), mode: 'live', deployment: 'live', sealKey, env: images };
  const base = { state: {}, recordFile: '/private/test.json', revision: 'fixture' };
  // Create needs none: the key blocks the first release, not create.
  assert.equal(hostingPlan({ ...base, action: 'create', cfg: parseHostingSettings(JSON.stringify(live)) }).action, 'create');
  assert.equal('backupSeal' in hostingPlan({ ...base, action: 'create', cfg: live }), false);
  for (const [action, backup] of [['update'], ['restore', '2026-12-18T05-20-41-000Z']]) {
    assert.throws(() => hostingPlan({ ...base, action, backup, cfg: live }), (error) => error.reason === 'BACKUP_KEY' && /backupKey/.test(error.message), action);
    const cfg = parseHostingSettings(JSON.stringify({ ...live, backupKey }));
    assert.equal(hostingPlan({ ...base, action, backup, cfg }).backupSeal, 'its own backup key');
    assert.doesNotMatch(JSON.stringify(hostingPlan({ ...base, action, backup, cfg })), new RegExp(backupKey.replace(/[+/=]/g, '.')));
    // A test rehearsal keeps using its ARCHIE_VAULT_KEY, or its own backup key when it has one.
    const vaultKey = randomBytes(32).toString('base64');
    assert.equal(hostingPlan({ ...base, action, backup, cfg: { ...FIXTURE, env: { ARCHIE_VAULT_KEY: vaultKey } } }).backupSeal, 'ARCHIE_VAULT_KEY (test only)');
    assert.equal(hostingPlan({ ...base, action, backup, cfg: { ...FIXTURE, backupKey } }).backupSeal, 'its own backup key');
  }
  // The fingerprint binds the key: a plan approved with one never runs with another.
  const plan = (k) => hostingPlan({ ...base, action: 'update', cfg: { ...live, backupKey: k } }).fingerprint;
  assert.notEqual(plan(backupKey), plan(randomBytes(32).toString('base64')));
  // 32 random bytes in canonical base64, distinct from the seal and not inside any other setting.
  for (const bad of [randomBytes(16).toString('base64'), backupKey.slice(0, -1), `${backupKey} `, sealKey, FIXTURE.apiKey, 7]) {
    assert.throws(() => parseHostingSettings(JSON.stringify({ ...live, backupKey: bad })), /Invalid/, String(bad));
  }
  assert.throws(() => parseHostingSettings(JSON.stringify({ ...live, backupKey, env: { ...images, SLACK_APP_ID: `A${backupKey}` } })), /Invalid/);
});

test('tools: ARCHIE_TOOLS_PEOPLE comes only from the settings, only for allowed people, is shown in the plan and resent by secrets', async () => {
  const { LIVE_SECRETS } = await import('../archil-plan.js');
  const images = { ARCHIE_SANDBOX_IMAGE_ID: GATE_PASSED_IMAGE_ID, ARCHIE_GATE_PASSED_IMAGE_ID: GATE_PASSED_IMAGE_ID };
  const base = { ...without(FIXTURE, 'runtimeApiKey'), mode: 'live', deployment: 'live', sealKey: randomBytes(32).toString('base64') };
  const env = (tools, allowed = 'slack:U0LUCA,slack:U0OTHER') => ({ ...images, ARCHIE_ALLOWED_PEOPLE: allowed, SLACK_APP_ID: 'A0FIXTURE',
    ...(tools === undefined ? {} : { ARCHIE_TOOLS_PEOPLE: tools }) });
  const parse = (e) => parseHostingSettings(JSON.stringify({ ...base, env: e }));
  const { loadConfig } = await import('../../packages/core/src/config.js');
  for (const tools of ['slack:U0LUCA', 'slack:U0LUCA,slack:U0OTHER', 'slack:U0LUCA, slack:U0OTHER', ' slack:U0LUCA,', '']) {
    assert.equal(parse(env(tools)).env.ARCHIE_TOOLS_PEOPLE, tools);
    // The plan shows exactly the list the app will use.
    assert.deepEqual(hostingPlan({ action: 'create', cfg: { ...base, env: env(tools) }, state: {}, recordFile: '/private/live.json', revision: 'fixture' }).toolsPeople,
      [...loadConfig({ ARCHIE_TOOLS_PEOPLE: tools }).toolsPeople], tools);
  }
  for (const [tools, allowed] of [['all', undefined], ['*', undefined], ['slack:U0STRANGER', undefined], ['slack:U0LUCA,slack:U0LUCA', undefined],
    ['slack:U0LUCA slack:U0LUCA', undefined], ['slack:U0LUCA;slack:U0OTHER', undefined], ['slack:U0LUCA', ''],
    ['slack:U0LUCA', 'slack:U0OTHER'], ['slack:u0luca', 'slack:u0luca'], ['U0LUCA', 'U0LUCA']]) {
    assert.throws(() => parse(env(tools, allowed)), /Invalid private hosting settings/, `${tools} / ${allowed}`);
  }
  assert.throws(() => parseHostingSettings(JSON.stringify({ ...FIXTURE, healthOnly: true, env: { ARCHIE_TOOLS_PEOPLE: '' } })), /Invalid/);

  const on = { ...base, env: env('slack:U0LUCA') };
  const f = fixture(on);
  const plan = (cfg, state = {}) => hostingPlan({ action: 'create', cfg, state, recordFile: '/private/live.json', revision: 'fixture' });
  assert.deepEqual(plan(on).toolsPeople, ['slack:U0LUCA'], 'approvers see who gets tools');
  assert.equal('toolsPeople' in plan({ ...base, env: env(undefined) }), false, 'a plan without it keeps its output');
  assert.deepEqual(plan({ ...base, env: env('') }).toolsPeople, [], 'empty is shown as nobody');
  assert.notEqual(plan(on).fingerprint, plan({ ...on, env: env('slack:U0LUCA,slack:U0OTHER') }).fingerprint);

  await f.deployment().controller.create({ ...f.cfg, env: serviceEnv(f.cfg) });
  const app = [...f.services.values()].find(({ name }) => name === f.names.app);
  assert.equal(app.env.ARCHIE_TOOLS_PEOPLE, 'slack:U0LUCA');
  const secrets = {
    ARCHIL_API_KEY: `key-${'r'.repeat(40)}`, ARCHIE_VAULT_KEY: randomBytes(32).toString('base64'),
    SLACK_SIGNING_SECRET: 'a1'.repeat(16), SLACK_CLIENT_SECRET: 'b2'.repeat(16), SLACK_BOT_TOKEN: 'xoxb-1234-5678-fixture',
  };
  assert.deepEqual(Object.keys(secrets).sort(), [...LIVE_SECRETS].sort());
  await f.deployment().controller.setSecrets(secrets);
  assert.equal(app.env.ARCHIE_TOOLS_PEOPLE, 'slack:U0LUCA', 'the secrets update resends it from the settings');
});

test('secrets: one update resends the full environment create set, plus the five typed secrets, on the running revision', async () => {
  const { LIVE_SECRETS, liveSecretProblem } = await import('../archil-plan.js');
  const sealKey = randomBytes(32).toString('base64');
  const images = { ARCHIE_SANDBOX_IMAGE_ID: GATE_PASSED_IMAGE_ID, ARCHIE_GATE_PASSED_IMAGE_ID: GATE_PASSED_IMAGE_ID };
  const live = { ...without(FIXTURE, 'runtimeApiKey'), mode: 'live', deployment: 'live', sealKey,
    env: { ...images, ARCHIE_ALLOWED_PEOPLE: 'slack:U0FIXTURE', SLACK_APP_ID: 'A0FIXTURE' } };
  const f = fixture(live);
  const before = { ...f.cfg, env: serviceEnv(f.cfg) };
  // Before create: nothing is configured, so neither the plan nor the deployment will send secrets.
  assert.throws(() => hostingPlan({ action: 'secrets', cfg: live, state: {}, recordFile: '/private/live.json', revision: 'fixture' }), /configured live service/);
  const { origin } = await f.deployment().controller.create(before);
  const app = [...f.services.values()].find(({ name }) => name === f.names.app);
  const created = structuredClone({ env: app.env, imageId: app.imageId, command: app.command });
  const secrets = {
    ARCHIL_API_KEY: `key-${'r'.repeat(40)}`, ARCHIE_VAULT_KEY: randomBytes(32).toString('base64'),
    SLACK_SIGNING_SECRET: 'a1'.repeat(16), SLACK_CLIENT_SECRET: 'b2'.repeat(16), SLACK_BOT_TOKEN: 'xoxb-1234-5678-fixture',
  };
  assert.deepEqual(Object.keys(secrets).sort(), [...LIVE_SECRETS].sort());
  assert.equal(liveSecretProblem(secrets, live), null);

  const plan = hostingPlan({ action: 'secrets', cfg: live, state: await f.record.read(), recordFile: '/private/live.json', revision: 'fixture' });
  assert.match(plan.secrets, /hidden prompts/);
  assert.ok(!JSON.stringify(plan).includes(sealKey));

  const writes = f.writes.length;
  const result = await f.deployment().controller.setSecrets(secrets);
  assert.deepEqual(result, { origin, set: [...LIVE_SECRETS].sort() });
  assert.deepEqual(f.writes.slice(writes), [['update:service', app.id]], 'one update of the recorded app, nothing else');
  assert.deepEqual(app.env, { ...created.env, ...secrets }, 'every variable create set is resent unchanged');
  assert.ok(app.env.DATABASE_URL && app.env.ARCHIE_WEB_URL === origin && app.env.ARCHIE_KEEPER_URL && app.env.ARCHIE_WATCH_PEOPLE === '');
  assert.equal(app.imageId, created.imageId);
  assert.deepEqual(app.command, created.command);

  // A vault file exists and the typed key doesn't open it: refused before any change at Archil.
  const sealed = vaultWith(secrets.ARCHIE_VAULT_KEY, { 'tool:1:linear': 'token' });
  f.files.set('keys.json', sealed);
  const other = { ...secrets, ARCHIE_VAULT_KEY: randomBytes(32).toString('base64') };
  const writesBefore = f.writes.length;
  await assert.rejects(f.deployment().controller.setSecrets(other), (error) => error.reason === 'SECRETS' && !error.message.includes(other.ARCHIE_VAULT_KEY));
  assert.equal(f.writes.length, writesBefore, 'no Archil change');
  assert.equal(app.env.ARCHIE_VAULT_KEY, secrets.ARCHIE_VAULT_KEY);
  assert.equal(await f.deployment().controller.readVault(), sealed);
  await f.deployment().controller.setSecrets(secrets);
  f.files.set('keys.json', null);
  assert.equal(await f.deployment().controller.readVault(), null, 'no vault file yet reads as none');
  await f.deployment().controller.setSecrets(other);
  assert.equal(app.env.ARCHIE_VAULT_KEY, other.ARCHIE_VAULT_KEY, 'with no vault file, any well-formed key');

  // Anything missing, malformed, reused, extra or the operator key is refused by name, and nothing is sent.
  const after = f.writes.length;
  for (const [change, name] of [
    [{ ARCHIL_API_KEY: undefined }, 'SECRET_NAMES'], [{ EXTRA: 'x' }, 'SECRET_NAMES'],
    [{ ARCHIL_API_KEY: 'short' }, 'ARCHIL_API_KEY'],
    [{ ARCHIE_VAULT_KEY: randomBytes(16).toString('base64') }, 'ARCHIE_VAULT_KEY'], [{ ARCHIE_VAULT_KEY: sealKey }, 'SECRET_REUSED'],
    [{ SLACK_BOT_TOKEN: 'xoxp-1234-5678-fixture' }, 'SLACK_BOT_TOKEN'], [{ SLACK_SIGNING_SECRET: 'has space in it 1234' }, 'SLACK_SIGNING_SECRET'],
    [{ SLACK_CLIENT_SECRET: secrets.SLACK_SIGNING_SECRET }, 'SECRET_REUSED'],
  ]) {
    const typed = Object.fromEntries(Object.entries({ ...secrets, ...change }).filter(([, v]) => v !== undefined));
    assert.equal(liveSecretProblem(typed, live), name, JSON.stringify(Object.keys(change)));
    await assert.rejects(f.deployment().guard.deployment.setAppSecrets(typed), (error) => error.reason === 'SECRETS');
  }
  assert.equal(f.writes.length, after);
  const longOperator = { ...live, apiKey: 'o'.repeat(30) };
  assert.equal(liveSecretProblem({ ...secrets, ARCHIL_API_KEY: `key-${'o'.repeat(30)}` }, longOperator), 'ARCHIL_API_KEY', 'never the operator key');
  // Archil refuses the update with an answer that echoes the request: nothing typed survives in the thrown error, its
  // printed reason, its inspection or the record.
  const { inspect } = await import('node:util');
  const owner = [...f.disks.values()].find((d) => d.serviceRecords?.().some((x) => x.id === app.id));
  const realUpdate = owner.services.update;
  for (const status of [422, 503]) {
    owner.services.update = async (id, options) => {
      throw Object.assign(new Error(`refused: ${JSON.stringify(options)}`), { status, code: status === 422 ? 'validation_error' : 'service_unavailable', body: options, request: { body: JSON.stringify(options) } });
    };
    const error = await f.deployment().controller.setSecrets(secrets).then(() => null, (caught) => caught);
    assert.equal(error?.reason, 'SECRETS_UPDATE');
    assert.equal(describeFailure(error), `Reason: SECRETS_UPDATE (HTTP ${status}, ${status === 422 ? 'validation_error' : 'service_unavailable'})`);
    const seen = [error.message, error.stack, inspect(error, { depth: 10 }), JSON.stringify(error.cause), describeFailure(error), JSON.stringify(f.storage ? await f.storage.read() : {})].join('\n');
    for (const value of Object.values(secrets)) assert.ok(!seen.includes(value), `a typed value leaked at HTTP ${status}`);
  }
  owner.services.update = realUpdate;
  // A test rehearsal carries its secrets in its settings: this path refuses it.
  const t = fixture();
  await t.create();
  await assert.rejects(t.deployment().guard.deployment.setAppSecrets(secrets), (error) => error.reason === 'SECRETS');
  const testState = await t.record.read();
  assert.throws(() => hostingPlan({ action: 'secrets', cfg: FIXTURE, state: testState, recordFile: '/private/t.json', revision: 'fixture' }), /configured live service/);
});

const DISCORD = {
  appId: '1234567890123456789', publicKey: 'ab12'.repeat(16),
  botToken: `${'M'.repeat(24)}.${'x'.repeat(6)}.${'y'.repeat(38)}`, clientSecret: 'Zz9_-'.repeat(6),
};
const discordLive = (env = {}) => {
  const images = { ARCHIE_SANDBOX_IMAGE_ID: GATE_PASSED_IMAGE_ID, ARCHIE_GATE_PASSED_IMAGE_ID: GATE_PASSED_IMAGE_ID };
  return { ...without(FIXTURE, 'runtimeApiKey'), mode: 'live', deployment: 'live', sealKey: randomBytes(32).toString('base64'),
    env: { ...images, ARCHIE_ALLOWED_PEOPLE: 'slack:U0FIXTURE', SLACK_APP_ID: 'A0FIXTURE', ...env } };
};

test('discord settings: the application id and public key are checked, only as a pair, and the secrets never belong in them', () => {
  const ok = discordLive({ DISCORD_APP_ID: DISCORD.appId, DISCORD_PUBLIC_KEY: DISCORD.publicKey });
  assert.deepEqual(parseHostingSettings(JSON.stringify(ok)), ok);
  for (const env of [
    { DISCORD_APP_ID: DISCORD.appId }, { DISCORD_PUBLIC_KEY: DISCORD.publicKey },
    { DISCORD_APP_ID: 'not-a-number', DISCORD_PUBLIC_KEY: DISCORD.publicKey },
    { DISCORD_APP_ID: DISCORD.appId, DISCORD_PUBLIC_KEY: 'AB12'.repeat(16) },
    { DISCORD_APP_ID: DISCORD.appId, DISCORD_PUBLIC_KEY: 'ab12'.repeat(15) },
    { DISCORD_APP_ID: DISCORD.appId, DISCORD_PUBLIC_KEY: DISCORD.publicKey, DISCORD_BOT_TOKEN: DISCORD.botToken },
    { DISCORD_APP_ID: DISCORD.appId, DISCORD_PUBLIC_KEY: DISCORD.publicKey, DISCORD_CLIENT_SECRET: DISCORD.clientSecret },
    { DISCORD_APP_ID: DISCORD.appId, DISCORD_PUBLIC_KEY: DISCORD.publicKey, DISCORD_GUILD_ID: '1' },
  ]) {
    assert.throws(() => parseHostingSettings(JSON.stringify(discordLive(env))), /Invalid private hosting settings/, JSON.stringify(Object.keys(env)));
  }
});

test('discord secrets: typed with the Slack set only when Discord is on, each checked by shape and never reused', async () => {
  const { LIVE_SECRETS, DISCORD_SECRETS, liveSecretNames, liveSecretProblem } = await import('../archil-plan.js');
  const slackOnly = discordLive();
  const both = discordLive({ DISCORD_APP_ID: DISCORD.appId, DISCORD_PUBLIC_KEY: DISCORD.publicKey });
  assert.deepEqual(liveSecretNames(slackOnly), [...LIVE_SECRETS]);
  assert.deepEqual(liveSecretNames(both), [...LIVE_SECRETS, ...DISCORD_SECRETS]);
  const slack = {
    ARCHIL_API_KEY: `key-${'r'.repeat(40)}`, ARCHIE_VAULT_KEY: randomBytes(32).toString('base64'),
    SLACK_SIGNING_SECRET: 'a1'.repeat(16), SLACK_CLIENT_SECRET: 'b2'.repeat(16), SLACK_BOT_TOKEN: 'xoxb-1234-5678-fixture',
  };
  const typed = { ...slack, DISCORD_BOT_TOKEN: DISCORD.botToken, DISCORD_CLIENT_SECRET: DISCORD.clientSecret, ARCHIE_DISCORD_KEY: randomBytes(32).toString('base64') };
  const withKey = { discordKey: true };
  assert.deepEqual(liveSecretNames(both, withKey), [...LIVE_SECRETS, ...DISCORD_SECRETS, 'ARCHIE_DISCORD_KEY']);
  assert.equal(liveSecretProblem(typed, both, withKey), null);
  assert.equal(liveSecretProblem(typed, both), 'SECRET_NAMES', 'the Discord key is not taken with the rest');
  assert.equal(liveSecretProblem(without(typed, 'ARCHIE_DISCORD_KEY'), both), null);
  assert.equal(liveSecretProblem(without(typed, 'ARCHIE_DISCORD_KEY'), both, withKey), 'SECRET_NAMES', 'nor left out once it is in');
  assert.equal(liveSecretProblem(slack, slackOnly), null, 'Slack only still needs the five');
  assert.equal(liveSecretProblem(typed, slackOnly), 'SECRET_NAMES', 'Discord secrets without Discord settings are refused');
  assert.equal(liveSecretProblem(slack, both), 'SECRET_NAMES', 'Discord settings without its secrets are refused');
  for (const [change, name] of [
    [{ DISCORD_BOT_TOKEN: 'short' }, 'DISCORD_BOT_TOKEN'], [{ DISCORD_BOT_TOKEN: DISCORD.botToken.replace(/\./g, '') }, 'DISCORD_BOT_TOKEN'],
    [{ DISCORD_BOT_TOKEN: `${DISCORD.botToken} x` }, 'DISCORD_BOT_TOKEN'], [{ DISCORD_CLIENT_SECRET: 'has space in it 1234567890' }, 'DISCORD_CLIENT_SECRET'],
    [{ DISCORD_CLIENT_SECRET: slack.SLACK_SIGNING_SECRET }, 'SECRET_REUSED'],
    [{ DISCORD_CLIENT_SECRET: DISCORD.botToken }, 'DISCORD_CLIENT_SECRET'],
    [{ ARCHIE_DISCORD_KEY: 'not a key' }, 'ARCHIE_DISCORD_KEY'], [{ ARCHIE_DISCORD_KEY: slack.ARCHIE_VAULT_KEY }, 'SECRET_REUSED'],
  ]) {
    assert.equal(liveSecretProblem({ ...typed, ...change }, both, withKey), name, JSON.stringify(Object.keys(change)));
  }
  // The plan lists the names and no value.
  const plan = hostingPlan({ action: 'secrets', cfg: both, state: { configured: true }, recordFile: '/private/live.json', revision: 'fixture' });
  assert.ok(Object.values(plan).join(' ').includes('DISCORD_BOT_TOKEN, DISCORD_CLIENT_SECRET on '));
  assert.ok(!JSON.stringify(plan).includes('ARCHIE_DISCORD_KEY'));
});

test('the start command keeps the refusal of the Discord key through a secrets update, and loses it only with the key', async () => {
  const live = discordLive({ DISCORD_APP_ID: DISCORD.appId, DISCORD_PUBLIC_KEY: DISCORD.publicKey, ARCHIE_SEPARATE_USERS: 'on', ARCHIE_OWN_APPS: 'on' });
  const f = fixture(live);
  await f.deployment().controller.create({ ...f.cfg, env: serviceEnv(f.cfg) });
  const app = [...f.services.values()].find(({ name }) => name === f.names.app);
  const { deployment } = f.deployment().guard;
  const [attempt, keyless] = ['a'.repeat(32), `no-discord-key:${'b'.repeat(32)}`];
  const plain = app.command;
  const start = (...more) => deployment.updateApp({ imageId: app.imageId, command: [...plain, ...more] });
  for (const more of [[keyless, attempt], [keyless, keyless], [attempt, attempt], [`${attempt} ${keyless}`], ['no-discord-key:'], [`${keyless}0`], [attempt, keyless, 'x'], [[keyless]], [undefined]]) {
    await assert.rejects(start(...more), { reason: 'RECORD_MISMATCH' }, JSON.stringify(more));
  }
  const secrets = {
    ARCHIL_API_KEY: `key-${'r'.repeat(40)}`, ARCHIE_VAULT_KEY: randomBytes(32).toString('base64'), SLACK_SIGNING_SECRET: 'a1'.repeat(16), SLACK_CLIENT_SECRET: 'b2'.repeat(16),
    SLACK_BOT_TOKEN: 'xoxb-1234-5678-fixture', DISCORD_BOT_TOKEN: DISCORD.botToken, DISCORD_CLIENT_SECRET: DISCORD.clientSecret,
  };
  for (const more of [[keyless], [attempt, keyless]]) {
    await start(...more);
    await deployment.setAppSecrets(secrets);
    assert.deepEqual(app.command, [...plain, ...more]);
    await deployment.setAppSecrets({ ...secrets, ARCHIE_DISCORD_KEY: randomBytes(32).toString('base64') }, { discordKey: true });
    assert.deepEqual(app.command, [...plain, ...more.filter((part) => part !== keyless)]);
    // The last look comes after everything the update is made of was read, and what it throws keeps the update from being sent.
    await start(...more);
    const parent = f.disks.get(app.diskId ?? [...f.disks.keys()].find((id) => f.disks.get(id).name === f.names.data));
    const { update } = parent.services;
    const order = [];
    parent.services.update = (...args) => { order.push('update'); return update.apply(parent.services, args); };
    const withKeyNow = { ...secrets, ARCHIE_DISCORD_KEY: randomBytes(32).toString('base64') };
    await assert.rejects(deployment.setAppSecrets(withKeyNow, { discordKey: true, lastLook: async () => { order.push('look'); throw new Error('another start'); } }), /another start/);
    assert.deepEqual([order, app.command], [['look'], [...plain, ...more]]);
    await deployment.setAppSecrets(withKeyNow, { discordKey: true, lastLook: async () => { order.push('look'); } });
    assert.deepEqual(order, ['look', 'look', 'update']);
    parent.services.update = update;
    // The key's removal: the same start with a new launch id, and an environment that does not name the key.
    await start(...more);
    await deployment.setAppSecrets(secrets, { keyless: 'c'.repeat(32) });
    assert.deepEqual(app.command, [...plain, ...more.filter((part) => part !== keyless), `no-discord-key:${'c'.repeat(32)}`]);
    assert.ok(!Object.hasOwn(app.env, 'ARCHIE_DISCORD_KEY') && Object.hasOwn(app.env, 'ARCHIE_VAULT_KEY'));
    for (const wrong of ['', 'C'.repeat(32), 'c'.repeat(31), null]) await assert.rejects(deployment.setAppSecrets(secrets, { keyless: wrong }), String(wrong));
    await assert.rejects(deployment.setAppSecrets({ ...secrets, ARCHIE_DISCORD_KEY: randomBytes(32).toString('base64') }, { keyless: 'c'.repeat(32) }));
    await assert.rejects(deployment.setAppSecrets(secrets, { discordKey: true, keyless: 'c'.repeat(32) }));
  }
});

test('the plan says when a failed update starts nothing again, and plans the removal only for the update that stopped so', () => {
  const settings = { releaseSettings: 'a'.repeat(64), releaseRevision: 2, backupKey: randomBytes(32).toString('base64') };
  const live = (more) => ({ ...discordLive({ DISCORD_APP_ID: DISCORD.appId, DISCORD_PUBLIC_KEY: DISCORD.publicKey, ARCHIE_SEPARATE_USERS: 'on', ARCHIE_OWN_APPS: 'on' }), ...settings, migrationPolicy: 'backward-compatible', ...more });
  const plan = (action, state, cfg = live()) => hostingPlan({ action, cfg, state, recordFile: '/private/live.json', revision: 'fixture' });
  const first = { configured: true, image: 'i1', source: 's1', programLogins: 'i1' };
  const down = /NOTHING STARTS AGAIN AND ARCHIE STAYS DOWN/;
  assert.match(plan('update', first).fallback, down);
  assert.match(plan('update', { ...first, replacementImage: 'i2', replacementLaunch: 'x', keyAbsence: 'unknown' }).fallback, down);
  assert.doesNotMatch(plan('update', { ...first, replacementImage: 'i2', replacementLaunch: 'x', keyAbsence: 'absent' }).fallback, down);
  assert.doesNotMatch(plan('update', { ...first, keylessLaunch: 'x' }).fallback, down, 'that image refuses the key itself');
  const cfg = live();
  const stopped = { ...first, replacementImage: 'i2', replacementSource: cfg.source, replacementLaunch: 'x', keyAbsence: 'unknown' };
  const removal = plan('discord-key-remove', stopped, cfg);
  assert.match(removal.discordKeyRemoval, /image i2 once more.*i1 is NOT started.*ARCHIE STAYS DOWN/);
  assert.match(removal.secrets, /ARCHIE_VAULT_KEY/);
  assert.doesNotMatch(removal.secrets, /ARCHIE_DISCORD_KEY/);
  for (const state of [first, { ...stopped, keyAbsence: 'absent' }, { ...stopped, replacementSource: 'other' }, { ...stopped, pending: 'app' }]) {
    assert.throws(() => plan('discord-key-remove', state, cfg), { reason: 'PENDING_OPERATION' });
  }
  assert.throws(() => plan('discord-key-remove', stopped, { ...cfg, releaseSettings: undefined }), /Only a live service/);
});

test('release-1-return is planned only for the live update it was made for, and its plan says what the approvers accept', () => {
  const [to, from] = [RELEASE_1_RETURN.to, RELEASE_1_RETURN.from].map((digest) => `ghcr.io/luca-archil/archie-bot/archie-host@sha256:${digest}`);
  const cfg = { ...discordLive({ ARCHIE_SEPARATE_USERS: 'on', ARCHIE_OWN_APPS: 'on' }), source: from, releaseSettings: 'f'.repeat(64) };
  const state = { configured: true, image: 'i1', source: to, programLogins: 'i1', replacementImage: 'i2', replacementSource: from, replacementLaunch: 'e'.repeat(32), keyAbsence: 'unknown' };
  const plan = (more = {}, on = cfg, writtenAt = '2026-12-23T06:54:31.061916Z') => hostingPlan({ action: 'release-1-return', cfg: on, state: { ...state, ...more }, recordFile: '/private/live.json', revision: 'fixture', writtenAt });
  assert.match(plan().release1Return, new RegExp(`starts recorded image i1 .*${RELEASE_1_RETURN.to}.*i2; sends the image and the command only, no environment.*WOULD TAKE A DISCORD KEY.*${state.replacementLaunch}.*06:54:31.061916Z.*a minute after.*migration 26.*NOT PROVEN BY THIS ACTION.*Dec 21 until this action has finished.*BOTH APPROVERS COMPARE THAT TIME WITH THE UPDATE'S WATCHER`));
  assert.equal(plan().secrets, undefined);
  assert.notEqual(plan().fingerprint, plan({ replacementLaunch: 'd'.repeat(32) }).fingerprint, 'signed for this launch only');
  assert.notEqual(plan().fingerprint, plan({}, cfg, '2026-12-23T06:54:31.062Z').fingerprint, 'and for this write only');
  for (const none of [null, '', 'now', '2026-12-23', '2026-13-23T06:54:31Z', '2026-12-23T06:54:31Z more']) assert.throws(() => plan({}, cfg, none), /Give the time/);
  for (const more of [{ source: from }, { replacementSource: to }, { keyAbsence: 'absent' }, { keyAbsence: undefined }, { replacementImage: undefined }, { pending: 'app' }, { discordKey: { state: 'started' } }]) {
    assert.throws(() => plan(more), { reason: 'PENDING_OPERATION' }, JSON.stringify(more));
  }
  for (const image of ['i1', 'i2']) assert.throws(() => plan({ peopleList: { image, owner: 'slack:UOWNER' } }), { reason: 'PEOPLE_FLOOR' }, 'release 1 goes by the environment');
  assert.throws(() => plan({ secretsFile: 'd'.repeat(64) }), { reason: 'SECRETS_LABEL' }, 'release 1 would run on the values from before');
  assert.throws(() => plan({}, { ...cfg, releaseSettings: undefined }), /Only the live service/);
  assert.throws(() => plan({}, { ...cfg, mode: 'test' }), /Only the live service/);
});

test('the Discord key has an action of its own, planned only for a recorded release that may have it', () => {
  const live = (env) => discordLive({ DISCORD_APP_ID: DISCORD.appId, DISCORD_PUBLIC_KEY: DISCORD.publicKey, ARCHIE_SEPARATE_USERS: 'on', ARCHIE_OWN_APPS: 'on', ...env });
  const ready = { configured: true, image: 'i2', withoutDiscordKey: 'i2', namedReads: 'i2', livePass: { image: 'i2', startup: 's2' } };
  const plan = (state, env = {}, action = 'discord-key') => hostingPlan({ action, cfg: live(env), state, recordFile: '/private/live.json', revision: 'fixture' });
  assert.match(plan(ready).secrets, /DISCORD_CLIENT_SECRET, ARCHIE_DISCORD_KEY on /);
  assert.match(plan(ready).discordKey, /recorded image i2; refused if .* NO WAY BACK/);
  assert.deepEqual([plan(ready).isolationPass.startup, /BOTH APPROVERS REVIEW/.test(plan(ready).isolationPass.review)], ['s2', true]);
  assert.notEqual(plan(ready).fingerprint, plan({ ...ready, livePass: { image: 'i2', startup: 's3' } }).fingerprint, 'signed for this pass only');
  const early = { reason: 'DISCORD_KEY_EARLY' };
  assert.throws(() => plan(without(ready, 'withoutDiscordKey')), early, 'accepted before images said so');
  assert.throws(() => plan({ ...ready, withoutDiscordKey: 'i1' }), early, 'another image was');
  assert.throws(() => plan(without(ready, 'namedReads')), early);
  assert.throws(() => plan({ ...ready, namedReads: 'i1' }), early);
  assert.throws(() => plan(without(ready, 'livePass')), early, 'no pass');
  for (const other of [{ image: 'i1' }, { settingsDigest: 'x' }, { service: 'other' }, { startup: undefined }]) assert.throws(() => plan({ ...ready, livePass: { ...ready.livePass, ...other } }), early);
  for (const action of ['discord-key', 'secrets']) assert.throws(() => plan({ ...ready, keyAbsence: 'unknown' }, {}, action), { reason: 'DISCORD_KEY_UNKNOWN' });
  assert.throws(() => plan(ready, { ARCHIE_OWN_APPS: 'off' }), early);
  assert.throws(() => plan(ready, { ARCHIE_SEPARATE_USERS: 'off' }), early);
  assert.throws(() => plan({ ...ready, replacementImage: 'i3' }), /no update in progress/);
  // Started: the same step again, and every secrets update, asks for the key.
  const started = { ...without(ready, 'withoutDiscordKey'), discordKey: { state: 'started', image: 'i2' } };
  assert.match(plan(started).discordKey, /started before and is sent again.*only when a new start proves/);
  assert.match(plan(started, {}, 'secrets').secrets, /ARCHIE_DISCORD_KEY on /);
  assert.throws(() => plan({ ...started, image: 'i3' }), early, 'a newer image without the named-read record');
});

test('the form makes a new Discord key only the first time, and a wrong one is refused by name', () => {
  const [vault, right, wrong] = [1, 2, 3].map(() => randomBytes(32).toString('base64'));
  const typed = { ARCHIE_VAULT_KEY: vault, ARCHIE_DISCORD_KEY: right };
  const connector = vaultWith(vault, { 'tool:1:linear': 'token' });
  const tokens = vaultWith(right, { 'discord/1/2/3/1': 'token' });
  const first = vaultKeyRules(connector, () => null, { discordKey: true });
  assert.equal(first.check(typed), null);
  assert.deepEqual(first.form.makeable, ['ARCHIE_DISCORD_KEY']);
  const later = vaultKeyRules(connector, () => null, { discordKey: true, discordStarted: true, discordVault: tokens });
  assert.equal(later.check(typed), null);
  assert.equal(later.check({ ...typed, ARCHIE_DISCORD_KEY: wrong }), 'ARCHIE_DISCORD_KEY');
  assert.equal(later.form.makeable, undefined);
  assert.match(later.form.hints.ARCHIE_DISCORD_KEY, /same Discord key/);
});

test('secrets input: hidden prompts re-ask a malformed value, and the one-time form needs the plan code and closes after use', async () => {
  const { secretsFromForm, secretsFromTerminal } = await import('../secret-input.js');
  const names = ['A', 'B'];
  const check = (s) => (s.A === 'good-a' ? (s.B === 'good-b' ? null : 'B') : 'A');
  const answers = ['good-a', 'bad', 'good-b'];
  const asked = [];
  const output = { text: '', write(t) { this.text += t; } };
  assert.deepEqual(await secretsFromTerminal(names, check, { ask: async (n) => { asked.push(n); return answers.shift(); }, output }), { A: 'good-a', B: 'good-b' });
  assert.deepEqual(asked, ['A', 'B', 'B']);
  assert.doesNotMatch(output.text, /good|bad/, 'only names are written');
  await assert.rejects(secretsFromTerminal(names, check, { ask: async () => 'bad', output }), /Secrets refused: A/);

  const lines = [];
  await assert.rejects(secretsFromForm(names, check, { port: 0, host: '127.0.0.1', code: 'short', log: () => {} }), /at least 10/);
  const pending = secretsFromForm(names, check, { port: 0, host: '127.0.0.1', code: 'abcd1234ef', log: (l) => lines.push(l) });
  await new Promise((r) => setTimeout(r, 50));
  const port = Number(/port (\d+)/.exec(lines[0])[1]);
  const post = (body) => fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body: new URLSearchParams(body) });
  const form = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(form.status, 200);
  assert.equal(form.headers.get('cache-control'), 'no-store');
  assert.match(await form.text(), /type="password" name="A"/);
  assert.equal((await post({ code: 'wrong', A: 'good-a', B: 'good-b' })).status, 403);
  const bad = await post({ code: 'abcd1234ef', A: 'good-a', B: 'bad' });
  assert.equal(bad.status, 400);
  assert.doesNotMatch(await bad.text(), /good-a|>bad</);
  assert.equal((await post({ code: ' abcd1234ef ', A: ' good-a ', B: 'good-b\n' })).status, 200);
  assert.deepEqual(await pending, { A: 'good-a', B: 'good-b' });
  assert.ok(lines.every((l) => !/good|bad/.test(l)), 'the log names fields only');
  await assert.rejects(fetch(`http://127.0.0.1:${port}/`), 'closed after one use');
  await assert.rejects(secretsFromForm(names, check, { port: 0, host: '127.0.0.1', code: 'abcd1234ef', timeoutMs: 20, log: () => {} }), /timed out/);

  // The page's script sends the form and stays put on a refusal: the answer names the field to type again, never a value.
  const kept = [];
  const keptForm = secretsFromForm(names, check, { port: 0, host: '127.0.0.1', code: 'abcd1234ef', makeable: ['A'], log: (l) => kept.push(l) });
  await new Promise((r) => setTimeout(r, 50));
  const keptAt = `http://127.0.0.1:${Number(/port (\d+)/.exec(kept[0])[1])}/`;
  const shown = await fetch(keptAt);
  const html = await shown.text();
  const nonce = /script-src 'nonce-([^']+)'/.exec(shown.headers.get('content-security-policy'))[1];
  assert.match(shown.headers.get('content-security-policy'), /connect-src 'self'/);
  const script = new RegExp(`<script nonce="${nonce.replace(/[+/=]/g, (c) => `\\${c}`)}">([\\s\\S]*)</script>`).exec(html)?.[1];
  assert.ok(script, 'the script carries the nonce the policy allows');
  assert.doesNotThrow(() => new Function(script), 'the script parses');
  // Run the script against a stand-in page: a refusal empties only the named field; the make button fills in a key.
  const field = (name, value) => ({ name, value, type: 'password', focused: false, focus() { this.focused = true; } });
  const inputs = { code: field('code', 'abcd1234ef'), A: field('A', 'typed-a'), B: field('B', 'typed-b') };
  const handlers = {};
  const sendButton = { disabled: false };
  const makeButton = { dataset: { make: 'A' }, addEventListener: (_, fn) => { handlers.make = fn; } };
  const formEl = { elements: { namedItem: (n) => inputs[n] }, querySelector: () => sendButton, addEventListener: (_, fn) => { handlers.submit = fn; }, remove() { this.removed = true; } };
  const noteEl = { textContent: '' };
  const madeNote = { hidden: true };
  let reply = { field: 'B', note: 'B again' };
  const doc = { querySelector: () => formEl, querySelectorAll: () => [makeButton], getElementById: (id) => (id === 'note' ? noteEl : madeNote) };
  new Function('document', 'fetch', 'FormData', 'crypto', 'btoa', script)(doc, async () => ({ json: async () => reply }), function FormData() {}, crypto, btoa);
  await handlers.submit({ preventDefault() {} });
  assert.deepEqual([inputs.code.value, inputs.A.value, inputs.B.value, inputs.B.focused, noteEl.textContent, sendButton.disabled], ['abcd1234ef', 'typed-a', '', true, 'B again', false]);
  handlers.make();
  assert.match(inputs.A.value, /^[A-Za-z0-9+/]{43}=$/);
  assert.equal(madeNote.hidden, false);
  reply = { note: 'Received.', closed: true };
  await handlers.submit({ preventDefault() {} });
  assert.ok(formEl.removed, 'a sent form leaves the page');
  assert.match(html, /data-make="A"/);
  assert.doesNotMatch(html, /data-make="B"/);
  const made = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
  assert.match(made, /^[A-Za-z0-9+/]{43}=$/, 'a key made the way the page makes it has the form the vault key check wants');
  const ask = async (body) => { const r = await fetch(keptAt, { method: 'POST', headers: { accept: 'application/json' }, body: new URLSearchParams(body) }); return [r.status, r.headers.get('content-type'), await r.text()]; };
  const [wrongStatus, wrongType, wrong] = await ask({ code: 'wrong-code', A: 'good-a', B: 'good-b' });
  assert.deepEqual([wrongStatus, wrongType, JSON.parse(wrong).field], [403, 'application/json', 'code']);
  const [badStatus, , badAnswer] = await ask({ code: 'abcd1234ef', A: 'good-a', B: 'bad' });
  assert.deepEqual([badStatus, JSON.parse(badAnswer).field], [400, 'B']);
  assert.match(JSON.parse(badAnswer).note, /other entries are still here/);
  assert.doesNotMatch(wrong + badAnswer, /good|"bad|bad"/, 'no value in an answer');
  const [okStatus, , okAnswer] = await ask({ code: 'abcd1234ef', A: 'good-a', B: 'good-b' });
  assert.deepEqual([okStatus, JSON.parse(okAnswer).closed], [200, true]);
  assert.deepEqual(await keptForm, { A: 'good-a', B: 'good-b' });

  // Without a code given, the form makes a fresh random one and writes it only to the runner's log.
  const { newFormCode } = await import('../secret-input.js');
  assert.notEqual(newFormCode(), newFormCode());
  assert.ok(newFormCode().length >= 10);
  const own = [];
  const ownForm = secretsFromForm(names, check, { port: 0, host: '127.0.0.1', log: (l) => own.push(l) });
  ownForm.catch(() => {});
  await new Promise((r) => setTimeout(r, 50));
  const ownPort = Number(/port (\d+)/.exec(own[0])[1]);
  const ownCode = /never in a channel post\): (\S+)$/.exec(own[1])[1];
  assert.ok(ownCode.length >= 10);
  assert.ok(!(await (await fetch(`http://127.0.0.1:${ownPort}/`)).text()).includes(ownCode), 'the page never shows the code');
  // Three wrong codes close it for good, even before a right one.
  const ownPost = (body) => fetch(`http://127.0.0.1:${ownPort}/`, { method: 'POST', body: new URLSearchParams(body) });
  for (const n of [1, 2]) assert.equal((await ownPost({ code: `guess-${n}-xxxxxx`, A: 'good-a', B: 'good-b' })).status, 403);
  assert.match(await (await ownPost({ code: 'guess-3-xxxxxx', A: 'good-a', B: 'good-b' })).text(), /Too many wrong codes/);
  await assert.rejects(ownForm, /too many wrong codes/);
  await assert.rejects(ownPost({ code: ownCode, A: 'good-a', B: 'good-b' }), 'closed for good');
});

test('secrets: the vault key rules follow the live vault file: no file offers a new key, a file needs the key that opens it', async () => {
  const { secretsFromForm } = await import('../secret-input.js');
  const key = randomBytes(32).toString('base64');
  const wrong = randomBytes(32).toString('base64');
  const shape = () => null;
  // (2) No vault file: the button shows, and any well-formed key passes.
  const fresh = vaultKeyRules(null, shape);
  assert.deepEqual(fresh.form, { makeable: ['ARCHIE_VAULT_KEY'] });
  assert.equal(fresh.check({ ARCHIE_VAULT_KEY: wrong }), null);
  // (1) A vault file and a wrong key: refused by name. (3) The right key passes, with no button.
  const kept = vaultKeyRules(vaultWith(key, { 'tool:1:linear': 'token', 'tool:1:notion': 'other' }), shape);
  assert.equal(kept.check({ ARCHIE_VAULT_KEY: wrong }), 'ARCHIE_VAULT_KEY');
  assert.equal(kept.check({ ARCHIE_VAULT_KEY: undefined }), 'ARCHIE_VAULT_KEY');
  assert.equal(kept.check({ ARCHIE_VAULT_KEY: key }), null);
  assert.equal('makeable' in kept.form, false);
  assert.equal(vaultKeyRules(null, () => 'SLACK_BOT_TOKEN').check({ ARCHIE_VAULT_KEY: key }), 'SLACK_BOT_TOKEN', 'the shape check comes first');
  // The form with a vault file: the hint, no make button; a wrong key is refused by name and nothing resolves.
  const lines = [];
  const pending = secretsFromForm(['ARCHIE_VAULT_KEY'], kept.check, { ...kept.form, port: 0, host: '127.0.0.1', code: 'abcd1234ef', log: (l) => lines.push(l) });
  await new Promise((r) => setTimeout(r, 50));
  const at = `http://127.0.0.1:${Number(/port (\d+)/.exec(lines[0])[1])}/`;
  const html = await (await fetch(at)).text();
  assert.match(html, /already has a vault key/);
  assert.doesNotMatch(html, /data-make="/);
  const post = (k) => fetch(at, { method: 'POST', headers: { accept: 'application/json' }, body: new URLSearchParams({ code: 'abcd1234ef', ARCHIE_VAULT_KEY: k }) });
  const refused = await post(wrong);
  assert.deepEqual([refused.status, (await refused.json()).field], [400, 'ARCHIE_VAULT_KEY']);
  assert.equal((await post(key)).status, 200);
  assert.deepEqual(await pending, { ARCHIE_VAULT_KEY: key });
});

test('the operator writes only a secrets file to the data disk, under the name its content gives it, as a user who may', async () => {
  const f = fixture();
  await f.create();
  const { entries } = await f.record.read();
  const data = await f.deployment().guard.deployment.getDisk('data', entries.data.id);
  const file = addSecret(null, secretsKeyOf(randomBytes(32).toString('base64')), 'SLACK_BOT_TOKEN', 'made-up');
  const name = secretsFileName(fingerprintOf(file));
  for (const key of ['keys.json', 'discord-keys.json', `x/${name}`, secretsFileName('a'.repeat(64))]) await assert.rejects(data.putObject(key, file), { reason: 'RECORD_MISMATCH' }, key);
  const values = JSON.parse(file).values;
  for (const other of ['made-up', '{"version":1,"values":{}}', JSON.stringify({ version: 1, values: { SLACK_BOT_TOKEN: 'made-up' } }), JSON.stringify({ version: 1, values, note: 'made-up' }),
    JSON.stringify({ version: 1, values: { SLACK_BOT_TOKEN: 'A'.repeat(20_000) } })].map((text) => Buffer.from(text))) {
    await assert.rejects(data.putObject(secretsFileName(fingerprintOf(other)), other), { reason: 'RECORD_MISMATCH' });
  }
  assert.equal(f.top.wrote, undefined);
  await data.putObject(name, file);
  assert.equal(f.top.wrote, '1000:1000');
  f.top.owner = '0:10020'; // once the programs have users of their own
  await data.putObject(name, file);
  assert.equal(f.top.wrote, '10003:10020');
  f.top.owner = '0:0';
  delete f.top.wrote;
  await assert.rejects(data.putObject(name, file), { reason: 'OWNER_DISK_CHECK' });
  assert.equal(f.top.wrote, undefined);
});

test('the start command takes a secrets file only between the attempt and the launch id, and the full form takes it out', async () => {
  const live = { ...without(FIXTURE, 'runtimeApiKey'), mode: 'live', deployment: 'live', sealKey: randomBytes(32).toString('base64'),
    env: { ARCHIE_SANDBOX_IMAGE_ID: GATE_PASSED_IMAGE_ID, ARCHIE_GATE_PASSED_IMAGE_ID: GATE_PASSED_IMAGE_ID, SLACK_APP_ID: 'A0FIXTURE' } };
  const f = fixture(live);
  await f.deployment().controller.create({ ...f.cfg, env: serviceEnv(f.cfg) });
  const app = [...f.services.values()].find(({ name }) => name === f.names.app);
  const plain = [...app.command];
  const [attempt, secrets, launch] = ['c'.repeat(32), `secrets:${'d'.repeat(64)}:${'f'.repeat(32)}`, `no-discord-key:${'e'.repeat(32)}`];
  const none = `none:${'1'.repeat(32)}`;
  const { guard } = f.deployment();
  await f.record.read();
  for (const parts of [[secrets], [attempt, secrets], [secrets, launch], [attempt, secrets, launch], [attempt, launch]]) {
    await guard.deployment.updateApp({ command: [...plain, ...parts] });
    assert.deepEqual(app.command, [...plain, ...parts]);
  }
  for (const parts of [[secrets, attempt], [launch, secrets], [secrets, secrets], ['secrets:x'], [`secrets:${'d'.repeat(64)}`], ['secrets:none'], [secrets, 'x'], [attempt, secrets, launch, launch]]) {
    await assert.rejects(guard.deployment.updateApp({ command: [...plain, ...parts] }), { reason: 'RECORD_MISMATCH' }, parts.join(' '));
  }
  app.command = [...plain, attempt, secrets, launch];
  const typed = { ARCHIL_API_KEY: `key-${'r'.repeat(40)}`, ARCHIE_VAULT_KEY: randomBytes(32).toString('base64'),
    SLACK_SIGNING_SECRET: 'a1'.repeat(16), SLACK_CLIENT_SECRET: 'b2'.repeat(16), SLACK_BOT_TOKEN: 'xoxb-1234-5678-fixture' };
  // It names its own write, and never a file.
  await assert.rejects(guard.deployment.setAppSecrets(typed, { use: secrets.slice(8) }), { reason: 'RECORD_MISMATCH' });
  await guard.deployment.setAppSecrets(typed, { use: none });
  assert.deepEqual(app.command, [...plain, attempt, `secrets:${none}`, launch]);
  await guard.deployment.setAppSecrets(typed);
  assert.deepEqual(app.command, [...plain, attempt, launch]);
});

test('the plan of secret names the one value and binds it; one value is checked by its shape and against the operator\'s own keys', async () => {
  const { oneSecretProblem } = await import('../archil-plan.js');
  const sealKey = randomBytes(32).toString('base64');
  const cfg = { ...without(FIXTURE, 'runtimeApiKey'), mode: 'live', deployment: 'live', apiKey: 'o'.repeat(30), sealKey, env: { ARCHIE_SANDBOX_IMAGE_ID: GATE_PASSED_IMAGE_ID, ARCHIE_GATE_PASSED_IMAGE_ID: GATE_PASSED_IMAGE_ID, SLACK_APP_ID: 'A0FIXTURE' } };
  const [file, none] = ['d'.repeat(64), 'none'].map((name) => `${name}:${'f'.repeat(32)}`);
  const plan = (action, secret, state = {}) => hostingPlan({ action, cfg, state: { configured: true, image: 'img', data: 'disk-1', ...state }, recordFile: '/private/live.json', revision: 'r', secret });
  const one = plan('secret', 'SLACK_BOT_TOKEN');
  assert.match(one.secret, /^change SLACK_BOT_TOKEN only: .*disk-1.* no file, as now$/);
  assert.notEqual(one.fingerprint, plan('secret', 'SLACK_SIGNING_SECRET').fingerprint);
  assert.match(plan('secret', 'SLACK_BOT_TOKEN', { secretsFile: file }).secret, /the file before it \(d{16}\)$/);
  assert.match(plan('secret', 'SLACK_BOT_TOKEN', { secretsChange: { to: file } }).unfinishedSecret, /only clear-pending gives it up/);
  assert.match(plan('secrets-file-off', undefined, { secretsFile: file }).secretsFileOff, /GOES BACK/);
  assert.match(plan('secrets', undefined, { secretsFile: file }).secretsFile, /as it is NOW/);
  assert.equal(plan('secrets').secretsFile, undefined);
  assert.equal(plan('secrets', undefined, { secretsFile: none }).secretsFile, undefined);
  assert.throws(() => plan('secrets-file-off', undefined, { secretsFile: none }), /No secrets file is in use/);
  const lost = (to) => plan('clear-pending', undefined, { secretsFile: file, secretsChange: { from: file, to, at: '2026-12-24T00:00:00.000Z' } });
  assert.match(lost(file).clear, /sent at 2026-12-24T00:00:00\.000Z.*ARCHIL WILL NOT CARRY IT OUT.*file d{16}/);
  assert.match(lost(none).clear, /the values typed in that form/);
  assert.notEqual(lost(file).fingerprint, lost(none).fingerprint);
  assert.throws(() => plan('clear-pending', undefined, { secretsFile: file }), /No pending service marker/);
  for (const name of [undefined, 'ARCHIE_VAULT_KEY', 'ARCHIE_DISCORD_KEY', 'DISCORD_BOT_TOKEN']) assert.throws(() => plan('secret', name), /Use secret </);
  for (const state of [{ configured: false }, { pending: 'app' }, { replacementImage: 'x' }, { discordKey: { state: 'started' } }, { secretsChange: { to: none } }]) assert.throws(() => plan('secret', 'SLACK_BOT_TOKEN', state), { reason: 'PENDING_OPERATION' });
  assert.throws(() => plan('update', undefined, { secretsChange: { to: file } }), { reason: 'PENDING_OPERATION' });
  const problem = (name, value) => oneSecretProblem({ [name]: value }, cfg, name);
  assert.equal(problem('SLACK_BOT_TOKEN', 'xoxb-1234-5678-fixture'), null);
  assert.equal(problem('ARCHIL_API_KEY', `key-${'r'.repeat(40)}`), null);
  for (const [name, value] of [['SLACK_BOT_TOKEN', 'xoxp-1234-5678-fixture'], ['SLACK_BOT_TOKEN', undefined], ['ARCHIL_API_KEY', `key-${cfg.apiKey}`], ['SLACK_CLIENT_SECRET', sealKey], ['ARCHIE_VAULT_KEY', randomBytes(32).toString('base64')]]) assert.equal(problem(name, value), name);
});
