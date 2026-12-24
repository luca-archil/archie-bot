import assert from 'node:assert/strict';
import { createCipheriv, createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkPreMigrationMarker, createArchilDeployment, deploymentRecord, expectedBackups } from '../archil.js';
import { preMigrationFailedKey, preMigrationFolder, preMigrationMarkerKey } from '../pre-migration-backup.js';
import { psqlEnv } from '../pg-tools.js';
import { HostingRefusal, describeFailure, describeFallback } from '../hosting-reason.js';
import { holdForCapture } from '../rehearsal-hold.js';
import { PRE_LOADER_HOST_IMAGES, RELEASE_1_RETURN, peopleGeneration, peopleTarget } from '../archil-plan.js';
import { fingerprintOf, openSecrets, secretsFileName, secretsKeyOf, usedFile } from '../secrets-file.js';

const image = (digit) => `ghcr.io/example/archie@sha256:${digit.repeat(64)}`;

/** A token file with one entry, sealed as the vault seals it. */
function sealedWith(key, name = 'discord/1/2/3/1') {
  const iv = Buffer.alloc(12, 7);
  const c = createCipheriv('aes-256-gcm', Buffer.from(key, 'base64'), iv).setAAD(Buffer.from(name));
  return JSON.stringify({ [name]: Buffer.concat([iv, c.update('token', 'utf8'), c.final(), c.getAuthTag()]).toString('base64') });
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'archie-deployment-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'record.json');
  const record = deploymentRecord(path);
  const disks = new Map();
  const databases = new Map();
  const services = new Map();
  const calls = [];
  const updates = [];
  const markers = new Map();
  let markerMode = 'backed-up';
  let markerSettings = 'env';
  let markerLogins = 'program';
  let markerDiscordKey;
  let discordKey = false;
  let healthSays = (launch) => ({ launch, key: 'absent' });
  let failCreate = false;
  let failSwitch = false;
  const secretsSent = [];
  let loseSecrets = false;
  let silentLaunch = false; // the new image's launch says nothing about the key: it crashed first, or its answer is lost
  let mergesEnv = false; // an environment sent without a name keeps the old value
  let healthyImage;
  let staleRelease;
  let failRestoreRecord = false;
  const restored = new Set();
  const checks = [];
  const archil = {
    disks: {
      async create({ name }) {
        const id = `disk-${name}`;
        const disk = { id, name, services: {
          async install(options) {
            calls.push(`install:${options.name}`);
            const service = { ...options, id: `svc-${options.name}`, hostname: `${options.name}.example.com`, status: 'running' };
            services.set(service.id, service);
            return service;
          },
          async get(id) { return services.get(id); },
          async update(id, options) { updates.push(options); if (pass.migrateOnUpdate) pass.applied = [...pass.applied, '0027', '0028']; Object.assign(services.get(id), options); },
        } };
        disks.set(id, disk);
        calls.push(`disk:${name}`);
        if (failCreate) throw new Error('unclear answer');
        return { disk };
      },
      async get(id) { return disks.get(id); },
    },
    images: { async build({ source }) { calls.push('build'); return { imageId: source }; } },
  };
  const postgres = {
    async create({ name }) {
      const database = { id: `database-${name}`, name, connectionString: 'postgresql://stand-in/fixture' };
      calls.push('database');
      databases.set(database.id, database);
      return database;
    },
    async get(id) { return databases.get(id); },
  };
  const copies = { fail: undefined, asked: [], expected: [] };
  const maintenance = {
    async copyBackup({ from, backups, folder, release, expected }) {
      assert.deepEqual([from, backups.name], [ownBackups, 'archie-backups']);
      copies.asked.push([folder, release, (await record.read()).image]);
      copies.expected.push(expected);
      if (folder === copies.fail) throw new Error('stand-in damage');
      return folder.endsWith('/retry') || copies.lost ? null : { backup: `copy-of-${folder}`, createdAt: MADE, copied: !copies.there, restorable: expected.some(({ dump }) => dump) };
    },
    async checkCopy({ backups, expected }) {
      assert.equal(backups.name, 'archie-backups');
      if (copies.lost !== 'copied') throw new Error('stand-in: no such copy');
      return { backup: 'copy', createdAt: expected.createdAt, copied: false, restorable: true };
    },
    async backup() { calls.push('backup'); },
    async migrate() { calls.push('migrate'); },
    async checkBackup({ backups, backup }) {
      assert.equal(backups.name, 'archie-backups');
      if (backup === WRONG_KEY) throw new Error('This backup was sealed with a different backup key');
    },
    async restore({ data, databaseUrl, backup }) {
      assert.equal(data.name, 'archie-restore-data');
      assert.equal(databaseUrl, 'postgresql://stand-in/fixture');
      if (!restored.has(backup)) calls.push(`restore:${backup}`);
      restored.add(backup);
    },
  };
  const ownBackups = {};
  const kept = { data: [], backups: [], dropped: [], restorable: [] };
  Object.assign(maintenance, {
    async newestRestorable({ copies: all }) { return all.find(({ name }) => kept.restorable.includes(name)) ?? null; },
    async isReleaseCopy({ backup }) { return !kept.byHand?.includes(backup); },
  });
  const names = { data: 'archie-data', backups: 'archie-backups', app: 'archie', keeperDisk: 'archie-keeper', keeper: 'archie-keeper',
    database: 'archie-db', restoreDisk: 'archie-restore-data', restoreDatabase: 'archie-restore-db' };
  const verified = (item, slot, id) => {
    if (item?.name !== names[slot] || item.id !== id) throw new Error(`Recorded resource does not match ${names[slot]}`);
    return item;
  };
  const resources = {
    async preflight() {},
    async createDisk(slot) { return (await archil.disks.create({ name: names[slot] })).disk; },
    createDatabase: (slot) => postgres.create({ name: names[slot] }),
    buildImage: (_, options) => archil.images.build(options),
    installService(slot, options) {
      return disks.get(slot === 'app' ? 'disk-archie-data' : 'disk-archie-keeper').services.install({ ...options, name: names[slot] });
    },
    updateApp: async (options, { lastLook } = {}) => {
      pass.duringUpdate?.(); // the disk, service and image are read again here
      await lastLook?.(verified(services.get('svc-archie'), 'app', 'svc-archie'));
      if (failSwitch) { failSwitch = false; return Promise.reject(Object.assign(new Error('stand-in refusal'), { status: 409, code: 'conflict' })); }
      const send = () => secrets.restart(() => disks.get('disk-archie-data').services.update('svc-archie', options));
      const lose = secrets.lose?.shift();
      if (lose === 'late') secrets.arrives = send; else send();
      if (lose) throw new Error('lost answer');
    },
    async setAppSecrets(_, { discordKey: withKey, keyless, use, lastLook }) {
      if (keyless) {
        const kept = await record.read();
        secretsSent.push({ keyless, recorded: [kept.replacementLaunch, kept.keyAbsence] });
        if (loseSecrets) { loseSecrets = false; throw new Error('lost answer'); }
        const service = services.get('svc-archie');
        service.command = [...service.command.filter((part) => !/^(no-discord-key|secrets):/.test(part)), `no-discord-key:${keyless}`];
        if (!mergesEnv) discordKey = false;
        return;
      }
      pass.duringPreparation?.(); // the disk, service, image and database are read again here
      await lastLook?.();
      secretsSent.push({ discordKey: withKey, recorded: (await record.read()).discordKey?.state });
      if (loseSecrets) { loseSecrets = false; throw new Error('lost answer'); }
      const app = services.get('svc-archie'); // as archil-guard.js: with the key, not as an image step that refuses it, and never with a secrets file
      secrets.restart(() => {
        const keyless = withKey ? [] : app.command.filter((part) => part.startsWith('no-discord-key:'));
        app.command = [...app.command.filter((part) => !/^(no-discord-key|secrets):/.test(part)), ...(use ? [`secrets:${use}`] : []), ...keyless];
      });
      if (withKey && !pass.noRestart) { pass.next = { starts: pass.starts + 1, key: 'web-worker' }; pass.slow ||= 1; }
    },
    async getDisk(slot, id) {
      const disk = verified(await archil.disks.get(id), slot, id);
      if (slot !== 'data') return disk;
      return { ...disk, async getObject(key) {
        calls.push(`read:${key.split('/').at(-1)}`);
        if (!markers.has(key)) throw Object.assign(new Error('not found'), { status: 404 });
        return Buffer.from(markers.get(key));
      }, async putObject(key, value) { calls.push('write:secrets'); markers.set(key, value); } };
    },
    async getOwnBackups(id) { assert.equal(id, 'disk-archie-data'); return ownBackups; },
    async listReleaseBackups(slot, id) { assert.equal(id, { data: 'disk-archie-data', backups: 'disk-archie-backups' }[slot]); return kept[slot]; },
    async dropReleaseBackups(slot, id, names) {
      assert.equal(id, { data: 'disk-archie-data', backups: 'disk-archie-backups' }[slot]);
      if (kept.fail === slot) throw new Error('stand-in: not deleted');
      kept.dropped.push([slot, names, (await record.read()).ownBackups?.map(({ createdAt }) => createdAt)]);
    },
    recordedImages: () => copies.images,
    async getDatabase(slot, id) { return verified(await postgres.get(id), slot, id); },
    async getService(slot, id) { return verified(services.get(id), slot, id); },
    async readServiceWrite(slot, id) {
      const { imageId, command, writtenAt } = verified(services.get(id), slot, id);
      if (writtenAt === undefined) throw new Error('no time');
      return { imageId, command, writtenAt };
    },
    finishImage() {},
    retireUnusedImage() { calls.push('retire-image'); },
  };
  // Test-mode services carry the rehearsal marker, as the operator's create gives them (unless a test says it has none).
  let legacy = false;
  const unlabelled = new Map(); // image source -> the reason it is refused
  const byEnvironment = new Set(); // image sources without the people-list label
  // The database side of a first switch (switch-logins.js); its own tests are in switch-logins.test.js.
  const place = { system: '1', oid: '5', name: 'archie', schema: 'public' };
  const loginCalls = [];
  const loginFail = {};
  const logins = Object.fromEntries(['inspect', 'confirm', 'end', 'lateStart'].map((name) => [name, async (given) => {
    loginCalls.push({ name, ...given, image: services.get('svc-archie').imageId, recorded: (await record.read()).loginSwitch });
    if (loginFail[name]) throw Object.assign(new Error('stand-in'), { code: loginFail[name] });
    return { inspect: place, confirm: { sessions: { gateway: 0, web: 1, worker: 2 } } }[name] ?? { ended: 3 };
  }]));
  // What only an own Discord app's step asks: the stored rows, the logins' rights, and what the running start says (isolation-pass.js).
  logins.ownApps = async () => { loginCalls.push({ name: 'ownApps', builds: calls.filter((c) => c === 'build').length }); if (loginFail.ownApps) throw new Error('stand-in'); return pass.stored; };
  // The migration lock (switch-logins.js holdMigrations): what happened while it was held, in order.
  const lock = { events: [], held: false };
  logins.holdMigrations = async () => {
    if (loginFail.hold) throw Object.assign(new Error('stand-in'), { code: loginFail.hold });
    lock.held = true;
    const from = pass.waits;
    let looks = 0; // the first is the one right before sending
    lock.events.push('held');
    return {
      held: async () => {
        const asked = pass.waits - from;
        if (looks && loginFail.lostAt) pass.waits += 1800; // the answer is for when it was asked
        if (asked >= loginFail.lostAt) throw new Error('stand-in');
        if (loginFail.lost || (looks++ && loginFail.looks && (loginFail.looks === true || loginFail.looks-- > 0))) throw new Error('stand-in');
      },
      release: async () => { lock.held = false; lock.events.push(`released after ${pass.waits / 1000} s, ${updates.length} sent`); },
    };
  };
  logins.applied = async () => { lock.events.push(`migrations read ${lock.held ? 'under the lock' : 'without it'}`); if (loginFail.applied) throw new Error('stand-in'); return pass.applied; };
  logins.rights = async (given) => {
    loginCalls.push({ name: 'rights', ...given });
    pass.duringRights?.();
    if (loginFail.rights) throw Object.assign(new Error('stand-in'), { code: loginFail.rights, service: 'gateway', part: 'column' });
    return pass.place ?? place;
  };
  const pass = { applied: Array.from({ length: 26 }, (_, i) => String(i + 1).padStart(4, '0')), starts: 1, key: 'absent', stored: false, reads: 0, slow: 0, waits: 0 };
  const startupOf = (n) => String(n % 10).repeat(32);
  const holds = [];
  // secrets-file.js, as the launcher says it: what the running start's command names. A start that finds a value unusable never serves.
  const secrets = { vaultKey: Buffer.alloc(32, 9).toString('base64'), knows: true, broken: () => false, late: 0, lag: 0 };
  const secretsOf = (service) => service.command.find((part) => part.startsWith('secrets:'))?.slice(8);
  const startsNow = () => ({ use: secretsOf(services.get('svc-archie')) });
  // Every update is a new start; for as many answers as `late` says, the start before is still the one that is heard.
  secrets.restart = (change) => { Object.assign(secrets, { old: startsNow(), lag: secrets.late, late: 0 }); change(); };
  let refuseWrite;
  const makeBare = () => createArchilDeployment({
    readPass: async (origin, build, { settings }) => {
      pass.reads++;
      if (pass.slow > 0 && pass.next && --pass.slow === 0) { Object.assign(pass, pass.next); delete pass.next; } // the new start takes over
      const service = services.get('svc-archie');
      if (pass.silent || origin !== 'https://archie.example.com' || service.command[3] !== build || settings === undefined) return undefined;
      return { startup: startupOf(pass.starts), logins: String(pass.starts % 10).repeat(64), discordKey: pass.key };
    },
    readBackup: async (origin, build) => {
      assert.deepEqual([origin, services.get('svc-archie').command[3]], ['https://archie.example.com', build]);
      if (copies.unheard) throw new Error('stand-in');
      return copies.taken;
    },
    keyWait: { windowMs: 60_000, sleep: async (ms) => { pass.waits += ms; }, now: () => pass.waits },
    readSecrets: async (origin, build) => {
      const service = services.get('svc-archie');
      return secrets.knows && origin === 'https://archie.example.com' && service.command[3] === build ? { key: secretsKeyOf(secrets.vaultKey), ...(secrets.lag > 0 && secrets.lag-- ? secrets.old : startsNow()) } : undefined;
    },
    logins, wakeWeb: async () => {}, hold: async (given) => { holds.push({ ...given, image: services.get('svc-archie').imageId }); },
    checkFloor: async (source, { people, secretsFile } = {}) => {
      secrets.asked = secretsFile;
      if (unlabelled.has(source)) throw new HostingRefusal(unlabelled.get(source));
      if (people && byEnvironment.has(source)) throw new HostingRefusal('PEOPLE_MISSING');
    },
    resources, record: {
      read: record.read,
      async write(value) {
        if (value.restoreComplete && failRestoreRecord) {
          failRestoreRecord = false;
          throw new Error('stand-in record write failure');
        }
        if (refuseWrite?.(value)) throw new Error('stand-in record write failure');
        await record.write(value);
      },
    }, maintenance, region: 'aws-us-west-2',
    checkHealth: async (origin, expectedRelease, { keyless, people, stopped, heard } = {}) => {
      // The operator must wait for the very list in the start command (people-start.js), which only that start says it goes by.
      assert.equal(people, services.get('svc-archie')?.command.find((part) => part.startsWith('people:')));
      const service = [...services.values()].find(({ hostname }) => `https://${hostname}` === origin);
      const serving = staleRelease && origin === 'https://archie.example.com' ? staleRelease : service.command[3];
      checks.push({ expectedRelease, serving });
      if (secrets.broken(usedFile(secretsOf(service)), secretsOf(service))) return false;
      // An image step's start that finds the key only leaves its line in the day log (release.js); it migrates and serves nothing.
      const launch = /^no-discord-key:(.+)$/.exec(service.command.at(-1))?.[1];
      const day = `logs/${new Date().toISOString().slice(0, 10)}.log`;
      if (launch && discordKey) {
        if (!silentLaunch) markers.set(day, `${markers.get(day) ?? ''}x start: (DISCORD_KEY_PRESENT ${launch})\n`);
        await stopped?.();
        return false;
      }
      // Without the key its launcher says that at /healthz, healthy or not, unless the start never got that far (silentLaunch).
      const answer = launch && !silentLaunch ? healthSays(launch) : {};
      if (keyless !== undefined && serving === expectedRelease && answer.launch === keyless && answer.key === 'absent') await heard?.();
      if (await stopped?.()) return false;
      const ok = serving === expectedRelease && (!healthyImage || service.imageId === healthyImage)
        && (keyless === undefined || (answer.launch === keyless && answer.key === 'absent'));
      // The image's start step (pre-migration-backup.js) leaves its marker on the data disk before it serves.
      if (ok && markerMode !== 'none' && !markers.has(preMigrationMarkerKey(expectedRelease))) {
        const pending = markerMode === 'nothing-pending' ? [] : ['0042'];
        const dump = markerMode === 'backed-up';
        markers.set(preMigrationMarkerKey(expectedRelease), JSON.stringify({ release: markerMode === 'other-release' ? 'd'.repeat(64) : expectedRelease, pending, dump, dumpBytes: dump ? 4096 : 0, vault: false, createdAt: MADE, ...(markerDiscordKey ? { discordKey: markerDiscordKey } : {}), ...(markerLogins ? { logins: markerLogins } : {}), settings: markerSettings }));
      }
      return ok;
    },
  });
  // The state the first rehearsal left: data, backups, database and image recorded, no service yet, nothing pending.
  async function stoppedBeforeApp(source) {
    const data = (await archil.disks.create({ name: 'archie-data' })).disk;
    const backups = (await archil.disks.create({ name: 'archie-backups' })).disk;
    const database = await postgres.create({ name: 'archie-db' });
    await record.write({ region: 'aws-us-west-2', source, data: data.id, backups: backups.id, database: database.id, image: source });
    calls.length = 0;
  }
  const make = () => {
    const deployment = makeBare();
    return { ...deployment, create: (options) => deployment.create(options.releaseRevision === undefined && !legacy ? { ...options, env: { ...options.env, ARCHIE_SETTINGS: 'env' } } : options) };
  };
  // As if the unfinished change of the secrets file was sent this long ago.
  const longAgo = async (minutes = 15) => {
    const value = await record.read();
    value.secretsChange.at = new Date(Date.now() - minutes * 60_000).toISOString();
    await record.write(value);
  };
  return { pass, lock, copies, kept, secrets, longAgo, silentLaunch: (value) => { silentLaunch = value; }, mergesEnv: (value) => { mergesEnv = value; }, secretsSent, loseSecrets: () => { loseSecrets = true; }, failWrites: (when) => { refuseWrite = when; }, loginCalls, loginFail, holds, make, makeLegacy: () => { legacy = true; return make(); }, calls, updates, services, disks, record, path, checks, stoppedBeforeApp, stale: (value) => { staleRelease = value; }, fail: () => { failCreate = true; },
    unlabelled, byEnvironment, healthy: (id) => { healthyImage = id; }, failSwitch: () => { failSwitch = true; }, markers, markerLogins: (value) => { markerLogins = value; }, markerDiscordKey: (value) => { markerDiscordKey = value; }, discordKey: (value) => { discordKey = value; }, healthSays: (value) => { healthSays = value; }, marker: (mode) => { markerMode = mode; }, markerSettings: (hash) => { markerSettings = hash; }, failRestoreRecord: () => { failRestoreRecord = true; } };
}

test('creation resumes from recorded IDs and keeps keeper settings and the record free of secrets', async (t) => {
  const f = await fixture(t);
  const settings = { source: image('a'), keeper: true, env: { ARCHIL_API_KEY: 'stand-in-host-key' } };
  assert.deepEqual(await f.make().create(settings), {
    origin: 'https://archie.example.com', keeperOrigin: 'https://archie-keeper.example.com',
  });
  await f.make().create(settings);
  assert.deepEqual(f.calls, ['disk:archie-data', 'disk:archie-backups', 'database', 'build', 'install:archie', 'disk:archie-keeper', 'install:archie-keeper', 'read:complete.json']);
  assert.deepEqual(f.services.get('svc-archie-keeper').env, { ARCHIE_HEALTH_URL: 'https://archie.example.com/healthz' });
  assert.equal(f.updates[0].env.ARCHIE_WATCH_PEOPLE, '');
  assert.doesNotMatch(await readFile(f.path, 'utf8'), /stand-in-host-key|postgresql/);
});

test('a setup that stopped before the service reuses the recorded disks, database and image, and never connects to the database', async (t) => {
  const f = await fixture(t);
  await f.stoppedBeforeApp(image('a'));
  assert.deepEqual(await f.make().create({ source: image('a'), keeper: true }), {
    origin: 'https://archie.example.com', keeperOrigin: 'https://archie-keeper.example.com',
  });
  assert.deepEqual(f.calls, ['install:archie', 'disk:archie-keeper', 'install:archie-keeper', 'read:complete.json']);
  // Only documented shapes: no mounts field (the owning data disk at /mnt/archil), and no in-service archives on
  // the disk they would protect: the operator backup to the backups disk is the one restore reads.
  assert.equal(f.services.get('svc-archie').mounts, undefined);
  assert.equal('ARCHIE_BACKUP_DIR' in f.services.get('svc-archie').env, false);
  assert.equal(f.services.get('svc-archie').env.DATABASE_URL, 'postgresql://stand-in/fixture');
  const recorded = JSON.parse(await readFile(f.path, 'utf8'));
  assert.deepEqual([recorded.data, recorded.backups, recorded.database, recorded.image],
    ['disk-archie-data', 'disk-archie-backups', 'database-archie-db', image('a')]);
});

test('before any service exists, a new source sets the recorded image aside and imports the new one', async (t) => {
  const f = await fixture(t);
  await f.stoppedBeforeApp(image('a'));
  await f.make().create({ source: image('b'), keeper: false });
  assert.deepEqual(f.calls, ['retire-image', 'build', 'install:archie', 'read:complete.json']);
  const recorded = JSON.parse(await readFile(f.path, 'utf8'));
  assert.deepEqual([recorded.source, recorded.image, recorded.database], [image('b'), image('b'), 'database-archie-db']);
  await assert.rejects(f.make().create({ source: image('c'), keeper: false }), /Use update/);
});

test('an unclear create answer is recorded and never makes a second disk', async (t) => {
  const f = await fixture(t);
  f.fail();
  await assert.rejects(f.make().create({ source: image('a') }), /unclear answer/);
  await assert.rejects(f.make().create({ source: image('a') }), /recorded incomplete data/);
  assert.deepEqual(f.calls, ['disk:archie-data']);
});

test('update leaves service settings intact, and rolls back an unhealthy image', async (t) => {
  const f = await fixture(t);
  await f.make().create({ source: image('a'), keeper: false });
  assert.equal(f.services.has('svc-archie-keeper'), false);
  await assert.rejects(f.make().update({ source: image('b') }), /backward-compatible/);
  const oldRelease = f.services.get('svc-archie').command.at(-1);
  f.stale(oldRelease);
  const update = { source: image('b'), migrationPolicy: 'backward-compatible' };
  await assert.rejects(f.make().update(update), /old image was restored/);
  assert.ok(f.checks.some(({ expectedRelease, serving }) => expectedRelease !== serving && serving === oldRelease));
  f.stale(null);
  assert.ok(f.calls.includes('build'));
  assert.ok(!f.calls.some((c) => c === 'backup' || c === 'migrate'), 'the operator backed up or migrated');
  assert.deepEqual(f.updates.slice(-2).map(({ imageId }) => imageId), [image('b'), image('a')]);
  assert.ok(f.updates.slice(-2).every((patch) => !('env' in patch)));
  f.healthy(image('b'));
  await f.make().update(update);
  assert.equal((await f.make().status()).origin, 'https://archie.example.com');
  assert.equal((await f.record.read()).image, image('b'));
});

test('the release file revision only goes up, and a failed update never advances it', async (t) => {
  const f = await fixture(t);
  await f.make().create({ source: image('a'), keeper: false, releaseRevision: 2 });
  assert.equal((await f.record.read()).settingsRevision, 2);
  const before = f.updates.length;
  // An older file (a lower revision) is refused before any service change.
  await assert.rejects(f.make().update({ source: image('b'), migrationPolicy: 'backward-compatible', releaseRevision: 1 }), { reason: 'RELEASE_SETTINGS_OLD' });
  assert.equal(f.updates.length, before);
  // A failed readiness rolls back to the old image and leaves the recorded revision where it was.
  f.healthy(image('a'));
  await assert.rejects(f.make().update({ source: image('b'), migrationPolicy: 'backward-compatible', releaseRevision: 3 }), /old image was restored/);
  assert.equal((await f.record.read()).settingsRevision, 2);
  f.healthy(image('b'));
  await f.make().update({ source: image('b'), migrationPolicy: 'backward-compatible', releaseRevision: 3 });
  assert.equal((await f.record.read()).settingsRevision, 3);
  // The same revision again is fine (a release that only changes code).
  f.healthy(image('c'));
  await f.make().update({ source: image('c'), migrationPolicy: 'backward-compatible', releaseRevision: 3 });
});

test('the same revision must carry the same file, and the started image must have read the planned file', async (t) => {
  const planned = 'a'.repeat(64);
  const other = 'b'.repeat(64);
  const f = await fixture(t);
  await f.make().create({ source: image('a'), keeper: false, releaseRevision: 2, releaseSettings: planned });
  const policy = { migrationPolicy: 'backward-compatible', releaseRevision: 2 };
  // Equal revision, a different file: refused before any change (a different image makes no difference).
  const before = f.updates.length;
  await assert.rejects(f.make().update({ source: image('b'), ...policy, releaseSettings: other }), { reason: 'RELEASE_SETTINGS_CHANGED' });
  assert.equal(f.updates.length, before);
  // The image started, but its marker says it read another file than the plan's: rolled back, record unchanged.
  f.markerSettings(other);
  await assert.rejects(f.make().update({ source: image('b'), ...policy, releaseSettings: planned }), (error) => error.reason === 'SETTINGS_MISMATCH' && /old image was restored/.test(error.message));
  assert.equal((await f.record.read()).image, image('a'));
  // The same file read: accepted, and the digest is recorded with the revision.
  f.markers.clear();
  f.markerSettings(planned);
  f.healthy(image('b'));
  await f.make().update({ source: image('b'), ...policy, releaseSettings: planned });
  const done = await f.record.read();
  assert.equal(done.settingsDigest, planned);
  assert.equal(done.settingsRevision, 2);
  // A higher revision may carry a new file.
  f.markers.clear();
  f.markerSettings(other);
  f.healthy(image('c'));
  await f.make().update({ source: image('c'), migrationPolicy: 'backward-compatible', releaseRevision: 3, releaseSettings: other });
  assert.equal((await f.record.read()).settingsDigest, other);
});

test('secrets go only with the release file the running release was recorded with', async (t) => {
  const f = await fixture(t);
  await f.make().create({ source: image('a'), keeper: false, releaseRevision: 2, releaseSettings: 'a'.repeat(64) });
  await assert.rejects(f.make().setSecrets({}, { releaseSettings: 'b'.repeat(64) }), { reason: 'RELEASE_SETTINGS_CHANGED' });
  await assert.rejects(f.make().setSecrets({}, {}), { reason: 'RELEASE_SETTINGS_CHANGED' });
});

test('a test service made before the rehearsal marker refuses an image update before any write', async (t) => {
  const f = await fixture(t);
  await f.makeLegacy().create({ source: image('a'), keeper: false });
  const before = f.updates.length;
  const imports = f.calls.length;
  await assert.rejects(f.make().update({ source: image('b'), migrationPolicy: 'backward-compatible' }), { reason: 'RELEASE_SETTINGS' });
  assert.equal(f.updates.length, before);
  assert.equal(f.calls.length, imports, 'no image import or any other write');
  assert.equal((await f.record.read()).image, image('a'));
});

test('rollback floor: once a loader release is recorded, an update never goes on from a pre-loader image; the first loader release may still roll back to today\'s', async (t) => {
  const f = await fixture(t);
  await f.make().create({ source: image('a'), keeper: false });
  const old = `ghcr.io/example/archie@sha256:${PRE_LOADER_HOST_IMAGES[0]}`;
  // No revision recorded yet: the first loader release rolls back to the old image as before (nothing is revoked yet).
  f.healthy(image('a'));
  await assert.rejects(f.make().update({ source: image('b'), migrationPolicy: 'backward-compatible', releaseRevision: 1 }), /old image was restored/);
  assert.equal((await f.record.read()).settingsRevision, undefined);
  // A record with a revision whose current image is from before the loader cannot be rolled back to: refused before any change.
  await f.record.write({ ...(await f.record.read()), source: old, settingsRevision: 1 });
  const before = f.updates.length;
  await assert.rejects(f.make().update({ source: image('b'), migrationPolicy: 'backward-compatible', releaseRevision: 1 }), { reason: 'ROLLBACK_FLOOR' });
  assert.equal(f.updates.length, before);
});

test('login floor: a failed first switch goes back to the recorded image from before; after one succeeded, no image without a login per program is kept or gone back to', async (t) => {
  const f = await fixture(t);
  const update = (digit) => f.make().update({ source: image(digit), migrationPolicy: 'backward-compatible' });
  f.markerLogins(undefined);
  await f.make().create({ source: image('a'), keeper: false });
  assert.equal((await f.record.read()).programLogins, undefined);
  // The first release with them does not come up: the exact recorded image starts again, and nothing is recorded.
  f.markerLogins('program');
  f.healthy(image('a'));
  await assert.rejects(update('b'), /old image was restored/);
  assert.equal(f.services.get('svc-archie').imageId, image('a'));
  assert.equal((await f.record.read()).programLogins, undefined);
  // It comes up: recorded for that image.
  f.healthy(image('c'));
  await update('c');
  assert.equal((await f.record.read()).programLogins, image('c'));
  // An image without the label is neither imported nor started.
  const before = [f.updates.length, f.calls.length];
  for (const reason of ['LOGINS_MISSING', 'READS_MISSING']) {
    f.unlabelled.set(image('d'), reason);
    await assert.rejects(update('d'), { reason });
  }
  assert.deepEqual([f.updates.length, f.calls.length], before);
  assert.equal((await f.record.read()).replacementImage, undefined);
  f.unlabelled.clear();
  // One with the label whose start does not say so is not kept, even when it is healthy.
  f.healthy(null);
  f.markerLogins(undefined);
  await assert.rejects(update('d'), { reason: 'LOGINS_MISSING' });
  assert.equal(f.services.get('svc-archie').imageId, image('c'));
  assert.equal((await f.record.read()).programLogins, image('c'));
  // A record whose image is not the one recorded with them: refused before any write.
  await f.record.write({ ...(await f.record.read()), image: image('a'), source: image('a') });
  const [writes, calls] = [f.updates.length, f.calls.length];
  await assert.rejects(update('e'), { reason: 'LOGIN_FLOOR' });
  assert.deepEqual([f.updates.length, f.calls.length], [writes, calls]);
});

test('update reads only the new release\'s marker and rolls back when migrations ran without a backup', async (t) => {
  for (const [mode, outcome] of [['backed-up', 'ok'], ['nothing-pending', 'ok'], ['pending-no-dump', 'rollback'], ['none', 'rollback']]) {
    const f = await fixture(t);
    await f.make().create({ source: image('a'), keeper: false });
    f.calls.length = 0;
    f.marker(mode);
    f.healthy(image('b'));
    const update = { source: image('b'), migrationPolicy: 'backward-compatible' };
    if (outcome === 'ok') {
      await f.make().update(update);
      assert.equal((await f.record.read()).image, image('b'), mode);
    } else {
      f.healthy(null);
      await assert.rejects(f.make().update(update), /old image was restored/, mode);
      assert.equal((await f.record.read()).image, image('a'), mode);
      assert.equal(f.services.get('svc-archie').imageId, image('a'), mode);
    }
    assert.deepEqual(f.calls.filter((c) => c.startsWith('read:')), ['read:complete.json'], mode);
  }
});

const MADE = '2026-12-23T06:54:31.061Z';
const NONE_OLD = { deleted: { data: [], backups: [] }, notDeleted: [] };
const TAKEN = { createdAt: MADE, dump: 'e'.repeat(64), vault: null };
const VAULT_SECRETS = { ARCHIE_VAULT_KEY: Buffer.alloc(32, 1).toString('base64') };
const keylessOf = (service) => /^no-discord-key:([a-f0-9]{32})$/.exec(service.command.at(-1))?.[1];

test('an accepted update copies its own backup off the data disk last; a copy that fails is reported and the release stays', async (t) => {
  for (const fail of [false, true]) {
    const f = await fixture(t);
    await f.make().create({ source: image('a'), env: {} });
    const release = createHash('sha256').update(`${image('b')}:app`).digest('hex');
    const folder = `backups/${preMigrationFolder(release)}`;
    f.copies.taken = TAKEN;
    if (fail) f.copies.fail = folder;
    const result = await f.make().update({ source: image('b'), migrationPolicy: 'backward-compatible' });
    // The record already named the new image when the copy was asked for, and only this release's folders were.
    assert.deepEqual(f.copies.asked, [[folder, release, image('b')], [`${folder}/retry`, release, image('b')]]);
    assert.deepEqual(result, fail ? { copied: [], alreadyThere: [], notCopied: [{ folder, reason: 'Reason: BACKUP_COPY' }, { takenAt: MADE, reason: 'Reason: BACKUP_COPY' }] }
      : { copied: [{ folder, backup: `copy-of-${folder}`, restorable: true }], alreadyThere: [], notCopied: [], ...NONE_OLD });
    // What the launcher vouched for is in the record, and is what the copy is held to.
    assert.deepEqual((await f.record.read()).ownBackups, [{ release, ...TAKEN, ...(fail ? {} : { settled: true }) }]);
    assert.equal(f.copies.expected[0][0].dump, TAKEN.dump);
    assert.equal(f.services.get('svc-archie').imageId, image('b'));
    assert.equal((await f.record.read()).replacementImage, undefined);
  }
  // An update that is not accepted copies nothing: its fallback comes first, and copy-backups takes it afterwards.
  const f = await fixture(t);
  await f.make().create({ source: image('a'), env: {} });
  f.healthy(image('a'));
  await assert.rejects(f.make().update({ source: image('b'), migrationPolicy: 'backward-compatible' }));
  assert.deepEqual(f.copies.asked, []);
});

test('a backup that the accepted update names and that is gone is reported, then and at every later copy-backups; one already copied is not', async (t) => {
  for (const unheard of [false, true]) {
    const f = await fixture(t);
    await f.make().create({ source: image('a'), env: {} });
    Object.assign(f.copies, { lost: true, unheard, taken: TAKEN, images: [] });
    const lost = { copied: [], alreadyThere: [], notCopied: [{ takenAt: MADE, reason: 'Reason: BACKUP_COPY' }] };
    assert.deepEqual(await f.make().update({ source: image('b'), migrationPolicy: 'backward-compatible' }), lost);
    assert.equal((await f.record.read()).image, image('b'), 'the release stays, also when the launcher\'s word is not heard');
    assert.equal((await f.record.read()).ownBackups[0].dump, unheard ? undefined : TAKEN.dump);
    assert.deepEqual(await f.make().copyBackups(), lost);
    f.copies.lost = 'copied';
    assert.deepEqual(await f.make().copyBackups(), { copied: [], alreadyThere: [{ backup: 'copy', restorable: true }], notCopied: [] });
  }
  // A release with nothing to back up names none, and none is missed.
  const f = await fixture(t);
  await f.make().create({ source: image('a'), env: {} });
  f.marker('nothing-pending');
  Object.assign(f.copies, { lost: true, taken: null });
  assert.deepEqual(await f.make().update({ source: image('b'), migrationPolicy: 'backward-compatible' }), { copied: [], alreadyThere: [], notCopied: [], ...NONE_OLD });
});

test('an accepted update deletes old backups last, and only behind a copy that restore takes; what fails leaves the release', async (t) => {
  const day = (days) => { const at = Date.now() - days * 86_400_000; const iso = new Date(at).toISOString(); return { iso, name: iso.replace(/[:.]/g, '-'), at, whole: true, bytes: 1 }; };
  const folder = (digit, days) => ({ ...day(days), name: `pre-${digit.repeat(16)}` });
  const [old, byHand, newer, latest] = [day(30), day(20), day(9), day(1)];
  const ready = async (more) => {
    const f = await fixture(t);
    await f.make().create({ source: image('a'), env: {} });
    Object.assign(f.copies, { taken: null, images: [] });
    Object.assign(f.kept, { data: [folder('1', 30), folder('2', 9), folder('3', 1)], backups: [old, byHand, newer, latest], byHand: [byHand.name], restorable: [newer.name] }, more);
    await f.record.write({ ...await f.record.read(), ownBackups: [{ release: 'c'.repeat(64), createdAt: old.iso, settled: true }] });
    return f;
  };
  const update = (f) => f.make().update({ source: image('b'), migrationPolicy: 'backward-compatible' });
  // Newer than the copy that restore takes, or made by hand: both stay, however old.
  const f = await ready();
  const { deleted, notDeleted } = await update(f);
  assert.deepEqual([deleted, notDeleted], [{ data: [`pre-${'1'.repeat(16)}`], backups: [old.name] }, []]);
  assert.deepEqual(f.kept.dropped.map(([slot]) => slot), ['data', 'backups']);
  assert.equal(f.kept.dropped[1][2].includes(old.iso), false, 'the record forgets a copy before it goes');
  // No copy that restore takes, a copy that failed, or a backup that nobody saw copied.
  const none = await ready({ restorable: [] });
  assert.deepEqual((await update(none)).notDeleted, ['Reason: BACKUP_EXPIRE']);
  const uncopied = await ready();
  Object.assign(uncopied.copies, { lost: true, taken: TAKEN });
  assert.equal('deleted' in await update(uncopied), false);
  for (const one of [none, uncopied]) assert.deepEqual(one.kept.dropped, []);
  // An earlier release's backup that nobody saw copied: its folder and a copy of that time both stay.
  const unseen = await ready();
  const release = 'd'.repeat(64);
  unseen.kept.data.push({ ...folder('4', 25), name: preMigrationFolder(release) });
  await unseen.record.write({ ...await unseen.record.read(), ownBackups: [{ release, createdAt: old.iso }] });
  assert.deepEqual((await update(unseen)).deleted, { data: [`pre-${'1'.repeat(16)}`], backups: [] });
  // One disk that refuses does not keep the other, and the release stays.
  const refused = await ready({ fail: 'data' });
  assert.deepEqual(await update(refused).then((r) => [r.deleted, r.notDeleted]), [{ data: [], backups: [old.name] }, ['Reason: BACKUP_EXPIRE']]);
  assert.equal((await refused.record.read()).image, image('b'));
  // Not when only copying.
  const only = await ready();
  await only.make().copyBackups();
  assert.deepEqual(only.kept.dropped, []);
});

test('the record keeps the last few backups: the marker\'s beside the vouched one of a retry, and no claim twice', () => {
  const later = { ...TAKEN, createdAt: '2026-12-23T07:00:00.000Z' };
  const marker = { dump: true, createdAt: MADE };
  assert.deepEqual(expectedBackups({}, 'r', marker, later), [{ release: 'r', ...later }, { release: 'r', createdAt: MADE }]);
  assert.deepEqual(expectedBackups({ ownBackups: [{ release: 'r', createdAt: MADE }] }, 'r', marker, TAKEN), [{ release: 'r', ...TAKEN }]);
  assert.deepEqual(expectedBackups({}, 'r', { dump: true, createdAt: '../x' }, undefined), [{ release: 'r', createdAt: null }]);
  const many = Array.from({ length: 9 }, (_, i) => ({ release: String(i), createdAt: MADE }));
  assert.deepEqual(expectedBackups({ ownBackups: many }, 'r', marker, TAKEN), [...many, { release: 'r', ...TAKEN }], 'none without a copy is forgotten');
  const settled = many.map((one, i) => (i === 2 ? one : { ...one, settled: true }));
  assert.deepEqual(expectedBackups({ ownBackups: settled }, 'r', marker, TAKEN), [settled[2], ...settled.slice(-4), { release: 'r', ...TAKEN }]);
  // An update to the same release again, whose start took nothing: the word from before stays.
  assert.deepEqual(expectedBackups({ ownBackups: [{ release: 'r', ...TAKEN }] }, 'r', marker, null), [{ release: 'r', ...TAKEN }]);
});

test('a lost backup is still reported after five newer releases whose backups were copied', async (t) => {
  const f = await fixture(t);
  await f.make().create({ source: image('a'), env: {} });
  Object.assign(f.copies, { lost: true, taken: TAKEN, images: [] });
  await f.make().update({ source: image('b'), migrationPolicy: 'backward-compatible' });
  f.copies.lost = false;
  for (const digit of ['c', 'd', 'e', 'f', '1']) assert.deepEqual((await f.make().update({ source: image(digit), migrationPolicy: 'backward-compatible' })).notCopied, []);
  const kept = (await f.record.read()).ownBackups;
  assert.deepEqual(kept.map(({ settled }) => !!settled), [false, true, true, true, true, true]);
  f.copies.lost = true;
  const lostRelease = createHash('sha256').update(`${image('b')}:app`).digest('hex');
  assert.equal(kept[0].release, lostRelease);
  assert.ok((await f.make().copyBackups()).notCopied.length >= 1);
});

test('a record that cannot be written after the copy fails nothing: the copy is looked at again next time', async (t) => {
  const f = await fixture(t);
  await f.make().create({ source: image('a'), env: {} });
  f.copies.taken = TAKEN;
  f.failWrites((value) => value.ownBackups?.some(({ settled }) => settled));
  assert.equal((await f.make().update({ source: image('b'), migrationPolicy: 'backward-compatible' })).copied.length, 1);
  assert.equal((await f.record.read()).ownBackups[0].settled, undefined);
});

test('copy-backups goes through every recorded image, once each, and one bad backup does not keep the others', async (t) => {
  const f = await fixture(t);
  await f.make().create({ source: image('a'), env: {} });
  const folders = ['a', 'b', 'c'].map((digit) => `backups/${preMigrationFolder(createHash('sha256').update(`${image(digit)}:app`).digest('hex'))}`);
  f.copies.images = ['a', 'b', 'c', 'a'].map((digit) => ({ id: image(digit) }));
  [f.copies.fail, f.copies.there] = [folders[1], true];
  const [before, writes] = [await readFile(f.path, 'utf8'), f.updates.length];
  f.calls.length = 0;
  assert.deepEqual(await f.make().copyBackups(), { copied: [],
    alreadyThere: [folders[0], folders[2]].map((folder) => ({ folder, backup: `copy-of-${folder}`, restorable: false })),
    notCopied: [{ folder: folders[1], reason: 'Reason: BACKUP_COPY' }] });
  assert.deepEqual(f.copies.asked.map(([folder]) => folder), folders.flatMap((folder) => [folder, `${folder}/retry`]));
  assert.deepEqual([await readFile(f.path, 'utf8'), f.updates.length, f.calls], [before, writes, []], 'nothing else is read, sent or recorded');
});

test('an update with a release file starts its image so that it refuses the Discord key, and starts no older image when it does', async (t) => {
  const f = await fixture(t);
  await f.make().create({ source: image('a'), keeper: false, releaseRevision: 1 });
  const release = (letter, releaseRevision) => ({ source: image(letter), migrationPolicy: 'backward-compatible', releaseRevision });
  const app = () => f.services.get('svc-archie');
  f.discordKey(true);
  const error = await f.make().update(release('b', 2)).catch((e) => e);
  assert.equal(error.reason, 'DISCORD_KEY_PRESENT');
  assert.equal(describeFailure(error), 'Reason: DISCORD_KEY_PRESENT');
  const refused = keylessOf(app());
  assert.ok(refused);
  assert.equal([...f.markers.keys()].filter((key) => key.startsWith('backups/')).length, 1, 'only the first image backed up and migrated');
  const stopped = await f.record.read();
  assert.deepEqual([stopped.image, stopped.settingsRevision, stopped.replacementImage, stopped.replacementLaunch, stopped.keyAbsence],
    [image('a'), 1, image('b'), refused, 'unknown']);
  assert.equal(app().imageId, image('b'), 'the first image would take the key');
  // Run again, it stops again. Nothing but the removal leads on.
  await assert.rejects(f.make().update(release('b', 2)), { reason: 'DISCORD_KEY_PRESENT' });
  assert.ok(f.updates.slice(1).every(({ imageId }) => imageId !== image('a')));
  await f.make().removeDiscordKey(VAULT_SECRETS, { source: image('b'), releaseSettings: 'a'.repeat(64) });
  let kept = await f.record.read();
  assert.deepEqual([kept.image, kept.replacementImage, kept.keyAbsence], [image('a'), image('b'), 'absent']);
  // With the key gone the same release goes in, as another launch; the removal accepted nothing. A restart keeps its command, and so does a failed later update.
  await f.make().update(release('b', 2));
  kept = await f.record.read();
  assert.deepEqual([kept.image, kept.withoutDiscordKey, kept.keylessLaunch, kept.replacementLaunch], [image('b'), image('b'), keylessOf(app()), undefined]);
  assert.notEqual(kept.keylessLaunch, refused);
  const accepted = app().command;
  f.healthy(image('b'));
  await assert.rejects(f.make().update(release('c', 3)), { reason: 'READY_TIMEOUT' });
  assert.deepEqual(app().command, accepted);
  assert.equal((await f.record.read()).keylessLaunch, kept.keylessLaunch);
});

test('a failed first release starts the old image only when its own launch said that there is no Discord key', async (t) => {
  const release = { source: image('b'), migrationPolicy: 'backward-compatible', releaseRevision: 2 };
  const line = (word, launch) => `x start: (DISCORD_KEY_${word} ${launch})\n`;
  const started = async () => {
    const f = await fixture(t);
    await f.make().create({ source: image('a'), keeper: false, releaseRevision: 1 });
    f.healthy(image('a'));
    return f;
  };
  const day = (ago = 0) => `logs/${new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10)}.log`;
  const holds = async (f, reason) => {
    const sent = f.updates.length;
    await assert.rejects(f.make().update(release), { reason });
    assert.ok(f.updates.slice(sent).every(({ imageId }) => imageId === image('b')));
    const kept = await f.record.read();
    assert.deepEqual([kept.image, kept.replacementImage, kept.keyAbsence], [image('a'), image('b'), 'unknown']);
  };
  // It said so: the old image is back.
  const said = await started();
  const before = said.services.get('svc-archie').command;
  await assert.rejects(said.make().update(release), { reason: 'READY_TIMEOUT' });
  assert.equal(said.services.get('svc-archie').imageId, image('a'));
  assert.deepEqual(said.services.get('svc-archie').command, before, 'with the command it knows');
  const back = await said.record.read();
  assert.deepEqual([back.replacementImage, back.replacementLaunch, back.keyAbsence], [undefined, undefined, undefined]);
  // It never said. A line in the day log, where the programs' output goes too, does not count, not even with the right id.
  const silent = await started();
  silent.silentLaunch(true);
  await holds(silent, 'DISCORD_KEY_UNKNOWN');
  const printed = async () => silent.markers.set(day(), line('ABSENT', (await silent.record.read()).replacementLaunch));
  silent.failWrites((value) => { silent.markers.set(day(), line('ABSENT', value.replacementLaunch)); return false; });
  await holds(silent, 'DISCORD_KEY_UNKNOWN');
  silent.failWrites(undefined);
  await printed();
  await holds(silent, 'DISCORD_KEY_UNKNOWN');
  // Without the release file nothing would ask, so that is refused.
  await assert.rejects(silent.make().update({ ...release, releaseRevision: undefined }), { reason: 'DISCORD_KEY_UNKNOWN' });
  // An answer that can't be recorded opens nothing.
  silent.silentLaunch(false);
  silent.failWrites((value) => value.keyAbsence === 'absent');
  await assert.rejects(silent.make().update(release));
  assert.equal((await silent.record.read()).keyAbsence, 'unknown');
  assert.equal(silent.services.get('svc-archie').imageId, image('b'));
  silent.failWrites(undefined);
  await assert.rejects(silent.make().update(release), { reason: 'READY_TIMEOUT' });
  assert.equal(silent.services.get('svc-archie').imageId, image('a'));
  const lost = await started();
  lost.failSwitch();
  await assert.rejects(lost.make().update(release), { reason: 'DISCORD_KEY_UNKNOWN' });
  assert.equal((await lost.record.read()).keyAbsence, 'unknown');
  // Clearing the update that Archil refused does not open the way: the old image is not started again, by secrets either.
  await lost.make().clearPending();
  const cleared = await lost.record.read();
  assert.deepEqual([cleared.image, cleared.replacementImage, cleared.replacementLaunch, cleared.keyAbsence], [image('a'), undefined, undefined, 'unknown']);
  await assert.rejects(lost.make().setSecrets(VAULT_SECRETS, { releaseSettings: cleared.settingsDigest }), { reason: 'DISCORD_KEY_UNKNOWN' });
  assert.deepEqual(lost.secretsSent, []);
  // An accepted update ends that.
  lost.healthy(image('b'));
  await lost.make().update(release);
  assert.equal((await lost.record.read()).keyAbsence, undefined);
  // The block is recorded before the image is sent: when that cannot be written, nothing is.
  const unwritten = await started();
  unwritten.failWrites((value) => value.keyAbsence === 'unknown');
  const sent = unwritten.updates.length;
  await assert.rejects(unwritten.make().update(release));
  assert.equal(unwritten.updates.length, sent);
});

test('a first switch recorded without any word on the Discord key is held too, and the two are written together', async (t) => {
  const f = await fixture(t);
  const release = { source: image('b'), migrationPolicy: 'backward-compatible', releaseRevision: 2 };
  f.markerLogins(undefined);
  await f.make().create({ source: image('a'), keeper: false, releaseRevision: 1 });
  f.markerLogins('program');
  // The run ends at the write that opens the switch: neither is there, or both.
  f.failWrites((value) => value.loginSwitch !== undefined);
  await assert.rejects(f.make().update(release));
  assert.deepEqual([(await f.record.read()).loginSwitch, (await f.record.read()).replacementLaunch], [undefined, undefined]);
  let opened;
  f.failWrites((value) => { if (value.loginSwitch) opened ??= structuredClone(value); return false; });
  f.silentLaunch(true);
  await assert.rejects(f.make().update(release), { reason: 'DISCORD_KEY_UNKNOWN' });
  assert.equal(opened.keyAbsence, 'unknown');
  assert.match(opened.replacementLaunch, /^[a-f0-9]{32}$/);
  // A record from before that, with a switch and no word: also with the new image running, the old one is not started and no login ended.
  f.failWrites(undefined);
  const { keyAbsence, replacementLaunch, ...older } = await f.record.read();
  assert.ok(keyAbsence && replacementLaunch && older.loginSwitch);
  await f.record.write(older);
  const [sent, ended] = [f.updates.length, f.loginCalls.length];
  await assert.rejects(f.make().update(release), { reason: 'DISCORD_KEY_UNKNOWN' });
  assert.deepEqual([f.updates.length, f.loginCalls.length], [sent, ended]);
  assert.equal(f.services.get('svc-archie').imageId, image('b'));
});

test('the removal of a Discord key sends only the stopped update\'s own image, and believes only its new launch', async (t) => {
  const f = await fixture(t);
  await f.make().create({ source: image('a'), keeper: false, releaseRevision: 1 });
  const release = { source: image('b'), migrationPolicy: 'backward-compatible', releaseRevision: 2 };
  const step = { source: image('b'), releaseSettings: 'a'.repeat(64) };
  const remove = (more) => f.make().removeDiscordKey(VAULT_SECRETS, { ...step, ...more });
  await assert.rejects(remove(), { reason: 'PENDING_OPERATION' });
  f.discordKey(true);
  await assert.rejects(f.make().update(release), { reason: 'DISCORD_KEY_PRESENT' });
  const first = (await f.record.read()).replacementLaunch;
  await assert.rejects(remove({ source: image('c') }), { reason: 'PENDING_OPERATION' });
  assert.deepEqual(f.secretsSent, []);
  const stays = async (reason) => {
    await assert.rejects(remove(), reason);
    const kept = await f.record.read();
    assert.deepEqual([kept.image, kept.replacementImage, kept.keyAbsence], [image('a'), image('b'), 'unknown']);
    assert.notEqual(kept.replacementLaunch, first);
    assert.deepEqual(f.secretsSent.at(-1), { keyless: kept.replacementLaunch, recorded: [kept.replacementLaunch, 'unknown'] }, 'recorded before it is sent');
    assert.equal(f.services.get('svc-archie').imageId, image('b'));
  };
  f.loseSecrets();
  await stays(/lost answer/);
  f.mergesEnv(true);
  await stays({ reason: 'DISCORD_KEY_PRESENT' });
  f.mergesEnv(false);
  f.silentLaunch(true);
  f.healthy(image('a'));
  await stays({ reason: 'DISCORD_KEY_UNKNOWN' });
  f.silentLaunch(false);
  assert.equal((await remove()).discordKey, 'absent');
  // Still not accepted, and now the way back is open.
  assert.equal((await f.record.read()).image, image('a'));
  await assert.rejects(f.make().update(release), { reason: 'READY_TIMEOUT' });
  assert.equal(f.services.get('svc-archie').imageId, image('a'));
});

test('only the serving launch\'s own answer accepts a release: not another launch\'s, and not a file on the disk', async (t) => {
  for (const answers of [() => ({}), () => ({ launch: 'f'.repeat(32), key: 'absent' }), (launch) => ({ launch }), (launch) => ({ launch, key: 'present' })]) {
    const f = await fixture(t);
    await f.make().create({ source: image('a'), keeper: false, releaseRevision: 1 });
    f.healthSays((launch) => answers(launch));
    f.markerDiscordKey('absent'); // a file the worker's user can write
    await assert.rejects(f.make().update({ source: image('b'), migrationPolicy: 'backward-compatible', releaseRevision: 2 }), { reason: 'DISCORD_KEY_UNKNOWN' }, String(answers));
    assert.equal((await f.record.read()).image, image('a'));
  }
});

test('an update that was interrupted goes on as a launch of its own, and records that one', async (t) => {
  const f = await fixture(t);
  await f.make().create({ source: image('a'), keeper: false, releaseRevision: 1 });
  const release = { source: image('b'), migrationPolicy: 'backward-compatible', releaseRevision: 2 };
  // The image was started, and then the record could not be written.
  f.failWrites((value) => value.image === image('b'));
  await assert.rejects(f.make().update(release), /record write/);
  f.failWrites(undefined);
  const { replacementLaunch } = await f.record.read();
  const app = f.services.get('svc-archie');
  assert.equal(keylessOf(app), replacementLaunch);
  await f.make().update(release);
  const launch = keylessOf(f.services.get('svc-archie'));
  assert.ok(launch);
  assert.notEqual(launch, replacementLaunch, 'an answer of the earlier run is not this one\'s');
  assert.equal((await f.record.read()).keylessLaunch, launch);
});

test('a Discord token file on the disk before the key ever went in stops a release before any write', async (t) => {
  const f = await fixture(t);
  await f.make().create({ source: image('a'), keeper: false, releaseRevision: 1 });
  f.markers.set('discord-keys.json', '{}');
  const [updates, calls] = [f.updates.length, f.calls.filter((c) => c === 'build').length];
  await assert.rejects(f.make().update({ source: image('b'), migrationPolicy: 'backward-compatible', releaseRevision: 2 }), { reason: 'DISCORD_KEYS_FILE' });
  assert.equal(f.updates.length, updates);
  assert.equal(f.calls.filter((c) => c === 'build').length, calls, 'the image is not even imported');
});

test('the Discord key goes in only after a release is recorded without it, and from its start on only forward', async (t) => {
  const settings = 'a'.repeat(64);
  const [vault, key, wrong] = [1, 2, 3].map((n) => Buffer.alloc(32, n).toString('base64'));
  const secrets = { ARCHIE_VAULT_KEY: vault, ARCHIE_DISCORD_KEY: key };
  const step = { releaseSettings: settings, discordKeyStep: true };
  const early = { reason: 'DISCORD_KEY_EARLY' };
  const f = await fixture(t);
  f.markerSettings(settings);
  const release = (letter, releaseRevision) => ({ source: image(letter), migrationPolicy: 'backward-compatible', releaseRevision, releaseSettings: settings });
  await f.make().create({ source: image('a'), keeper: false, releaseRevision: 1, releaseSettings: settings });
  await assert.rejects(f.make().setSecrets(secrets, step), early, 'no release was accepted without the key');
  // A release that failed leaves nothing that would let the key in.
  f.discordKey(true);
  await assert.rejects(f.make().update(release('b', 2)), { reason: 'DISCORD_KEY_PRESENT' });
  assert.equal((await f.record.read()).withoutDiscordKey, undefined);
  await assert.rejects(f.make().setSecrets(secrets, step), /no update in progress/);
  await f.make().removeDiscordKey(secrets, { source: image('b'), releaseSettings: settings });
  f.secretsSent.length = 0;
  await f.make().update(release('b', 2));
  const accepted = await f.record.read();
  assert.equal(accepted.withoutDiscordKey, accepted.image, 'in the same write as the image');
  assert.equal(accepted.namedReads, accepted.image, 'in that write too');
  await assert.rejects(f.make().setSecrets(secrets, step), early, 'no live grants and isolation pass');
  await f.make().checkIsolation({ releaseSettings: settings });
  const passed = await f.record.read();
  for (const other of [{ image: image('a') }, { settingsDigest: 'b'.repeat(64) }, { service: 'svc-other' }, { startup: undefined }]) {
    await f.record.write({ ...passed, livePass: { ...passed.livePass, ...other } });
    await assert.rejects(f.make().setSecrets(secrets, step), early, 'a pass of something else');
  }
  await f.record.write({ ...passed, namedReads: undefined });
  await assert.rejects(f.make().setSecrets(secrets, step), early, 'not recorded as reading by name');
  await f.record.write(passed);
  await assert.rejects(f.make().setSecrets(secrets, { ...step, releaseSettings: 'b'.repeat(64) }), { reason: 'RELEASE_SETTINGS_CHANGED' });
  f.markers.set('discord-keys.json', '{}');
  await assert.rejects(f.make().setSecrets(secrets, step), { reason: 'DISCORD_KEYS_FILE' });
  f.markers.delete('discord-keys.json');
  assert.deepEqual(f.secretsSent, [], 'nothing sent by any refusal');
  assert.equal((await f.record.read()).discordKey, undefined);
  // Archil's answer is lost: it was recorded as started before it was sent, and nothing goes back.
  const images = f.updates.length;
  f.loseSecrets();
  await assert.rejects(f.make().setSecrets(secrets, step), /lost answer/);
  const started = await f.record.read();
  assert.deepEqual(started.discordKey, { state: 'started', image: started.image, startups: ['1'.repeat(32)], keylessLaunch: accepted.keylessLaunch });
  assert.deepEqual(f.secretsSent, [{ discordKey: true, recorded: 'started' }]);
  assert.equal(f.updates.length, images, 'no older image was started');
  // The same step again; with tokens saved, only the key that opens them.
  f.markers.set('discord-keys.json', sealedWith(key));
  await assert.rejects(f.make().setSecrets({ ...secrets, ARCHIE_DISCORD_KEY: wrong }, step), { reason: 'SECRETS' });
  // The process from before the key may give the healthy answer, so without a new start that says it has the key, it stays started.
  f.pass.noRestart = true;
  await assert.rejects(f.make().setSecrets(secrets, step), { reason: 'DISCORD_KEY_UNCONFIRMED' });
  assert.equal((await f.record.read()).discordKey.state, 'started');
  f.pass.noRestart = false;
  assert.equal((await f.make().setSecrets(secrets, step)).discordKey, 'set');
  // An ordinary secrets update now carries the key too, and a newer release goes in with it present.
  await f.make().setSecrets(secrets, { releaseSettings: settings });
  assert.equal(f.secretsSent.at(-1).discordKey, true);
  f.discordKey(true);
  f.healthy(image('c'));
  await f.make().update(release('c', 3));
  const newer = await f.record.read();
  assert.equal(newer.image, image('c'));
  assert.deepEqual([newer.withoutDiscordKey, newer.keylessLaunch], [undefined, undefined]);
  assert.equal(keylessOf(f.services.get('svc-archie')), undefined, 'the key is expected from its step on');
  assert.equal(newer.discordKey.state, 'set');
});

/** A release that is accepted without the key, and what its key step is given. */
async function keyless(t) {
  const settings = 'a'.repeat(64);
  const [vault, key] = [1, 2].map((n) => Buffer.alloc(32, n).toString('base64'));
  const f = await fixture(t);
  f.markerSettings(settings);
  await f.make().create({ source: image('a'), keeper: false, releaseRevision: 1, releaseSettings: settings });
  await f.make().update({ source: image('b'), migrationPolicy: 'backward-compatible', releaseRevision: 2, releaseSettings: settings });
  f.loginCalls.length = 0;
  return { f, check: () => f.make().checkIsolation({ releaseSettings: settings }), enter: () => f.make().setSecrets({ ARCHIE_VAULT_KEY: vault, ARCHIE_DISCORD_KEY: key }, { releaseSettings: settings, discordKeyStep: true }) };
}

test('the isolation pass is recorded for one start of one service, image, settings file and database, and changes nothing else', async (t) => {
  const { f, check } = await keyless(t);
  const [before, updates] = [await f.record.read(), f.updates.length];
  await check();
  const { livePass, ...rest } = await f.record.read();
  assert.deepEqual(rest, before);
  assert.deepEqual([f.updates.length, f.secretsSent.length], [updates, 0]);
  assert.match(livePass.at, /^\d{4}-/);
  assert.deepEqual({ ...livePass, at: undefined }, { service: before.app, image: image('b'), settingsDigest: 'a'.repeat(64), startup: '1'.repeat(32), logins: '1'.repeat(64),
    database: { id: before.database, system: '1', oid: '5', name: 'archie', schema: 'public' }, at: undefined });
  const [asked] = f.loginCalls;
  assert.deepEqual([asked.name, asked.startup, asked.digest, asked.noOwnApps], ['rights', livePass.startup, livePass.logins, true]);
  assert.equal(f.pass.reads, 2, 'before and after the database');
  // Anything not proven: refused, and the earlier pass is gone too.
  const wrongs = [
    [() => { f.pass.silent = true; }, 'ISOLATION_PASS'],
    [() => { f.pass.key = 'web-worker'; }, 'ISOLATION_PASS'],
    [() => { f.pass.duringRights = () => { f.pass.starts++; }; }, 'ISOLATION_PASS'],
    [() => { f.loginFail.rights = 'RIGHTS_DIFFER'; }, 'ISOLATION_PASS'],
    [() => { f.loginFail.rights = 'LOGINS_MISSING'; }, 'ISOLATION_PASS'],
    [() => { f.loginFail.rights = 'OWN_APP_ROWS'; }, 'OWN_APP_ROWS'],
    [() => { f.services.get('svc-archie').command.push('x'); }, 'ISOLATION_PASS'],
  ];
  for (const [wrong, reason] of wrongs) {
    Object.assign(f.pass, { silent: false, key: 'absent', duringRights: undefined });
    f.loginFail.rights = undefined;
    await check();
    wrong();
    const error = await check().catch((e) => e);
    assert.equal(error.reason, reason, String(wrong));
    if (f.loginFail.rights === 'RIGHTS_DIFFER') assert.equal(describeFailure(error), 'Reason: ISOLATION_PASS (gateway column)');
    assert.equal((await f.record.read()).livePass, undefined);
  }
  await assert.rejects(f.make().checkIsolation({ releaseSettings: 'b'.repeat(64) }), { reason: 'RELEASE_SETTINGS_CHANGED' });
  await f.record.write({ ...before, discordKey: { state: 'started', image: before.image } });
  await assert.rejects(check(), { reason: 'ISOLATION_PASS' }, 'the running start still has the key of a wrong above');
  await f.record.write({ ...before, discordKey: { state: 'set', image: before.image } });
  await assert.rejects(check(), { reason: 'DISCORD_KEY_EARLY' });
});

test('at key entry the start is looked at again: any restart, change or missing word sends nothing and records nothing', async (t) => {
  const { f, check, enter } = await keyless(t);
  const wrongs = [
    [() => { f.pass.starts++; }, 'ISOLATION_PASS'],
    [() => { f.pass.silent = true; }, 'ISOLATION_PASS'],
    [() => { f.pass.place = { system: '2', oid: '5', name: 'archie', schema: 'public' }; }, 'ISOLATION_PASS'],
    [() => { f.loginFail.rights = 'RIGHTS_DIFFER'; }, 'ISOLATION_PASS'],
    [() => { f.loginFail.rights = 'OWN_APP_ROWS'; }, 'OWN_APP_ROWS'],
  ];
  for (const [wrong, reason] of wrongs) {
    Object.assign(f.pass, { silent: false, place: undefined });
    f.loginFail.rights = undefined;
    await check();
    const passed = await f.record.read();
    wrong();
    await assert.rejects(enter(), { reason }, String(wrong));
    assert.deepEqual([f.secretsSent, await f.record.read()], [[], passed], String(wrong));
  }
});

test('a restart while the write is prepared sends nothing, and until a key has arrived every way to send one needs a pass for the running start', async (t) => {
  const { f, check, enter } = await keyless(t);
  const ordinary = () => f.make().setSecrets({ ARCHIE_VAULT_KEY: Buffer.alloc(32, 1).toString('base64'), ARCHIE_DISCORD_KEY: Buffer.alloc(32, 2).toString('base64') }, { releaseSettings: 'a'.repeat(64) });
  const refused = { reason: 'ISOLATION_PASS' };
  await check();
  f.pass.duringPreparation = () => { f.pass.starts++; };
  await assert.rejects(enter(), refused);
  assert.deepEqual([f.secretsSent, (await f.record.read()).discordKey.state], [[], 'started'], 'recorded, and nothing sent');
  // As after a crash between the record and the write: the running start has no key, and nobody signed for it.
  f.pass.duringPreparation = undefined;
  await assert.rejects(enter(), refused);
  await assert.rejects(ordinary(), refused);
  // A new pass for this start opens the key's step, never the ordinary update.
  await check();
  await assert.rejects(ordinary(), refused);
  f.pass.silent = true;
  await assert.rejects(enter(), refused);
  f.pass.silent = false;
  assert.deepEqual(f.secretsSent, []);
  assert.equal((await enter()).discordKey, 'set');
});

test('sent again, the key is not confirmed by a start that was there before, also when that start did not answer at first', async (t) => {
  const { f, check, enter } = await keyless(t);
  await check();
  f.loginFail.rights = undefined;
  f.failWrites((next) => next.discordKey?.state === 'set');
  await assert.rejects(enter(), /record write failure/); // start 2 has the key; the record does not say so
  f.failWrites(undefined);
  f.pass.noRestart = true;
  const sent = f.secretsSent.length;
  f.pass.silent = true;
  await assert.rejects(enter(), { reason: 'ISOLATION_PASS' });
  assert.equal(f.secretsSent.length, sent, 'no start to compare with: nothing sent');
  f.pass.silent = false;
  await assert.rejects(enter(), { reason: 'DISCORD_KEY_UNCONFIRMED' });
  assert.deepEqual((await f.record.read()).discordKey.startups, ['1'.repeat(32), '2'.repeat(32)]);
  // That start has a key, so an ordinary update may carry it; it finishes nothing.
  await f.make().setSecrets({ ARCHIE_VAULT_KEY: Buffer.alloc(32, 1).toString('base64'), ARCHIE_DISCORD_KEY: Buffer.alloc(32, 2).toString('base64') }, { releaseSettings: 'a'.repeat(64) });
  assert.equal((await f.record.read()).discordKey.state, 'started');
  f.pass.noRestart = false;
  assert.equal((await enter()).discordKey, 'set');
  await enter(); // from 'set' too, the confirmed start stays one of those before
  assert.deepEqual((await f.record.read()).discordKey.startups, ['1', '2', '3'].map((n) => n.repeat(32)));
});

test('the key counts as set only by a new start that has it and is proven from both sides; until then only forward', async (t) => {
  const { f, check, enter } = await keyless(t);
  await check();
  f.pass.slow = 6; // the start from before the key still answers for a while
  const { discordKey } = await enter();
  assert.equal(discordKey, 'set');
  const done = await f.record.read();
  assert.deepEqual([done.discordKey.state, done.discordKey.startup, done.discordKey.logins], ['set', '2'.repeat(32), '2'.repeat(64)]);
  assert.notEqual(done.discordKey.startup, done.livePass.startup);
  assert.ok(f.pass.waits > 0);
  const last = f.loginCalls.at(-1);
  assert.deepEqual([last.startup, last.noOwnApps, last.place.id], ['2'.repeat(32), false, done.database], 'its own logins, in the database of the pass');

  for (const wrong of [(g) => { g.pass.noRestart = true; }, (g) => { g.pass.duringRights = () => { if (g.pass.key === 'web-worker') g.loginFail.rights = 'RIGHTS_DIFFER'; }; },
    (g) => { g.failWrites((next) => next.discordKey?.state === 'set'); }]) {
    const k = await keyless(t);
    await k.check();
    const images = k.f.updates.length;
    wrong(k.f);
    await assert.rejects(k.enter(), (error) => error.reason === 'DISCORD_KEY_UNCONFIRMED' || /record write failure/.test(error.message));
    const kept = await k.f.record.read();
    assert.deepEqual([kept.discordKey, kept.withoutDiscordKey, k.f.updates.length], [{ state: 'started', image: image('b'), startups: ['1'.repeat(32)], keylessLaunch: kept.discordKey.keylessLaunch }, undefined, images], 'no way back, and none was taken');
  }
});

test('rows of an own Discord app in the database stop a release without the key before any write, and so does a database that does not answer', async (t) => {
  const f = await fixture(t);
  await f.make().create({ source: image('a'), keeper: false, releaseRevision: 1 });
  const release = { source: image('b'), migrationPolicy: 'backward-compatible', releaseRevision: 2 };
  const before = [await f.record.read(), f.updates.length, f.calls.filter((c) => c === 'build').length];
  const now = async () => [await f.record.read(), f.updates.length, f.calls.filter((c) => c === 'build').length];
  f.pass.stored = true;
  await assert.rejects(f.make().update(release), { reason: 'OWN_APP_ROWS' });
  f.loginFail.ownApps = true;
  await assert.rejects(f.make().update(release), { reason: 'DB_CONNECT' });
  assert.deepEqual(await now(), before);
  delete f.loginFail.ownApps;
  f.pass.stored = false;
  await f.make().update(release);
});

test('once an image that reads by name is recorded, no other may start again, whatever the release file says', async (t) => {
  const f = await fixture(t);
  const release = (letter, releaseRevision) => ({ source: image(letter), migrationPolicy: 'backward-compatible', releaseRevision, releaseSettings: 'a'.repeat(64) });
  f.markerSettings('a'.repeat(64));
  await f.make().create({ source: image('a'), keeper: false, releaseRevision: 1, releaseSettings: 'a'.repeat(64) });
  const app = () => f.services.get('svc-archie').imageId;
  // A release that is not accepted records no floor, so the way back to the first image stays open.
  f.healthy(image('a'));
  await assert.rejects(f.make().update(release('b', 2)));
  assert.deepEqual([app(), (await f.record.read()).namedReads], [image('a'), undefined]);
  // Neither does one whose acceptance could not be written: nothing says that it was accepted.
  f.healthy(undefined);
  f.failWrites((next) => next.namedReads !== undefined);
  await assert.rejects(f.make().update(release('b', 2)), /record write failure/);
  assert.deepEqual([(await f.record.read()).image, (await f.record.read()).namedReads], [image('a'), undefined]);
  f.failWrites(undefined);
  await f.make().update(release('b', 2)).catch(() => f.make().update(release('b', 2)));
  assert.deepEqual([app(), (await f.record.read()).namedReads], [image('b'), image('b')]);
  // From here a failed update goes back to that image, and the first one is refused as a new one too.
  f.healthy(image('b'));
  await assert.rejects(f.make().update(release('c', 3)));
  assert.deepEqual([app(), (await f.record.read()).namedReads], [image('b'), image('b')]);
  f.healthy(undefined);
  f.unlabelled.set(image('a'), 'READS_MISSING');
  await assert.rejects(f.make().update(release('a', 9)), { reason: 'READS_MISSING' });
  // A record that names another image to go back to: refused before any write, at any revision.
  await f.record.write({ ...await f.record.read(), image: image('a'), programLogins: image('a') });
  const before = [f.updates.length, f.calls.length];
  for (const revision of [2, 3, 99]) await assert.rejects(f.make().update(release('d', revision)), { reason: 'READS_FLOOR' });
  assert.deepEqual([f.updates.length, f.calls.length], before);
});

// Two releases accepted with the list off, on image b.
async function readyForPeople(t) {
  const f = await fixture(t);
  const env = { SLACK_TEAM_ID: 'T0000TEAM', SLACK_APP_ID: 'A00000APP', DISCORD_APP_ID: '1'.repeat(18) };
  const given = (letter, more = {}) => ({ source: image(letter), migrationPolicy: 'backward-compatible', releaseRevision: 2, releaseSettings: 'a'.repeat(64), env, peopleOwner: 'slack:UOWNER', ...more });
  // As the CLI hands them to update: whom the list is for apart from the environment, which has no name of the release file.
  const updated = (letter, more) => { const cfg = given(letter, more); return { ...cfg, env: {}, people: peopleTarget(cfg) }; };
  f.markerSettings('a'.repeat(64));
  await f.make().create({ source: image('a'), keeper: false, releaseRevision: 1, releaseSettings: 'a'.repeat(64) });
  await f.make().update(given('b'));
  const app = () => f.services.get('svc-archie');
  const part = async () => { const { data, database } = await f.record.read(); return `people:${peopleGeneration({ data, database }, await f.record.read())}`; };
  return { ...f, given, updated, app, part, list: async () => (await f.record.read()).peopleList };
}
const PEOPLE = { owner: 'slack:UOWNER', workspace: 'T0000TEAM', app: 'A00000APP' };

test('an update leaves the list of people off, also with an owner in the settings', async (t) => {
  const f = await readyForPeople(t);
  assert.equal(await f.list(), undefined);
  assert.ok(!f.app().command.join(' ').includes('people:'));
  // With the list off, a failed update goes back to an image that goes by the environment, as always.
  f.healthy(image('b'));
  await assert.rejects(f.make().update(f.given('c')));
  assert.deepEqual([f.app().imageId, await f.list(), f.app().command.join(' ').includes('people:')], [image('b'), undefined, false]);
});

test('the people action writes the floor before it sends the start, and never takes it back', async (t) => {
  const f = await readyForPeople(t);
  const run = (more) => f.make().switchPeople(f.given('b', more));
  const quiet = async (reason, more) => {
    const before = [f.updates.length, await f.record.read()];
    await assert.rejects(run(more), { reason });
    assert.deepEqual([f.updates.length, await f.record.read()], before, reason);
  };
  await quiet('PEOPLE_OWNER', { peopleOwner: undefined });
  await quiet('PEOPLE_OWNER', { env: { SLACK_TEAM_ID: 'T0000TEAM' } });
  await quiet('RECORD_MISMATCH', { source: image('c') });
  await quiet('RELEASE_SETTINGS_CHANGED', { releaseSettings: 'b'.repeat(64) });
  f.byEnvironment.add(image('b'));
  await quiet('PEOPLE_MISSING');
  f.byEnvironment.clear();
  // Not written down: nothing is sent.
  const sent = f.updates.length;
  f.failWrites((next) => next.peopleList !== undefined);
  await assert.rejects(run(), /record write failure/);
  assert.deepEqual([f.updates.length, await f.list()], [sent, undefined]);
  f.failWrites(undefined);
  // Sent, but not healthy: the floor stays and nothing goes back.
  const command = [...f.app().command];
  f.healthy(image('z'));
  await assert.rejects(run(), { reason: 'READY_TIMEOUT' });
  assert.deepEqual(await f.list(), { ...PEOPLE, image: image('b') });
  const said = `${await f.part()}:slack:UOWNER:T0000TEAM:A00000APP`;
  // Before the launch id of the image step, which stays last. The start arrived, so it is no open change any more.
  const { secretsFile, secretsChange } = await f.record.read();
  assert.deepEqual([fileIn(secretsFile), secretsChange], ['none', undefined]);
  assert.deepEqual(f.app().command, [...command.slice(0, -1), said, `secrets:${secretsFile}`, command.at(-1)]);
  const once = f.updates.length;
  f.healthy(undefined);
  assert.deepEqual(await run(), { origin: 'https://archie.example.com', peopleList: 'on', owner: 'slack:UOWNER' });
  // Run again it only looks for that start; for another owner nothing is written or sent.
  await run();
  assert.deepEqual([f.updates.length, (await f.record.read()).secretsFile], [once, secretsFile]);
  assert.ok(f.app().command.includes(said));
  await quiet('PEOPLE_OWNER', { peopleOwner: 'discord:12345' });
  await quiet('PEOPLE_OWNER', { peopleOwner: 'slack:UOTHER' });
});

test('once the list of people is on, every later start goes by it', async (t) => {
  const f = await readyForPeople(t);
  await f.make().switchPeople(f.given('b'));
  const said = `${await f.part()}:slack:UOWNER:T0000TEAM:A00000APP`;
  const now = async () => [f.app().imageId, f.app().command.filter((part) => part.startsWith('people:')), (await f.list()).image];
  const nothing = async (reason, given) => {
    const before = [f.updates.length, await f.record.read()];
    await assert.rejects(f.make().update(given), { reason });
    assert.deepEqual([f.updates.length, await f.record.read()], before, reason);
  };
  // Another owner, workspace or app, or none, is not taken over by an update; an image without the label is refused.
  await nothing('PEOPLE_OWNER', f.updated('c', { peopleOwner: undefined }));
  await nothing('PEOPLE_OWNER', f.updated('c', { peopleOwner: 'slack:UOTHER' }));
  await nothing('PEOPLE_OWNER', f.updated('c', { env: { SLACK_TEAM_ID: 'T0000TEAM', SLACK_APP_ID: 'A0000APP2' } }));
  f.byEnvironment.add(image('c'));
  await nothing('PEOPLE_MISSING', f.updated('c'));
  // A failed update: both the image that failed and the one that came back went by the list.
  f.healthy(image('b'));
  const from = f.updates.length;
  await assert.rejects(f.make().update(f.updated('d')));
  assert.deepEqual(await now(), [image('b'), [said], image('b')]);
  assert.ok(f.updates.length - from >= 2);
  for (const { command } of f.updates.slice(from)) assert.ok(command.includes(said));
  f.healthy(undefined);
  await f.make().update(f.updated('d'));
  assert.deepEqual(await now(), [image('d'), [said], image('d')]);
  // A record that names another image to go back to: refused before anything is sent.
  await f.record.write({ ...await f.record.read(), image: image('b'), programLogins: image('b'), namedReads: image('b') });
  await nothing('PEOPLE_FLOOR', f.updated('e'));
});

test('the ways back from a Discord key that may be there keep the list of people too', async (t) => {
  // An accepted image without a launch id of its own, so a failed update asks about the key first.
  const open = async () => {
    const f = await readyForPeople(t);
    await f.make().switchPeople(f.given('b'));
    const { keylessLaunch, ...older } = await f.record.read();
    assert.ok(keylessLaunch);
    await f.record.write(older);
    return { ...f, said: `${await f.part()}:slack:UOWNER:T0000TEAM:A00000APP` };
  };
  // The new image's launch says only when it is asked once more that there is no key: then the old image comes back, by the list.
  const f = await open();
  f.healthy(image('b'));
  let asked = 0;
  f.healthSays((launch) => (++asked === 1 ? {} : { launch, key: 'absent' }));
  await assert.rejects(f.make().update(f.updated('c')), { reason: 'READY_TIMEOUT' });
  assert.deepEqual([asked >= 2, f.app().imageId, f.app().command.slice(4)], [true, image('b'), [f.said, `secrets:${(await f.record.read()).secretsFile}`]]);
  // The removal of a key starts the stopped update's image as a new launch, by the list.
  const g = await open();
  g.discordKey(true);
  await assert.rejects(g.make().update(g.updated('c')), { reason: 'DISCORD_KEY_PRESENT' });
  assert.equal((await g.make().removeDiscordKey(VAULT_SECRETS, g.given('c'))).discordKey, 'absent');
  assert.deepEqual([g.app().imageId, g.app().command[4]], [image('c'), g.said]);
});

test('the list of people and the secrets file go together: each step keeps the other, and one is finished before the next', async (t) => {
  const f = await readyForPeople(t);
  const change = (value) => f.make().setSecret('SLACK_BOT_TOKEN', async () => value, { cfg: { releaseSettings: 'a'.repeat(64) } });
  const now = () => f.app().command.filter((part) => /^(people|secrets):/.test(part));
  const recorded = async () => `secrets:${(await f.record.read()).secretsFile}`;
  const said = `${await f.part()}:slack:UOWNER:T0000TEAM:A00000APP`;
  await change('made-up-one');
  await f.make().switchPeople(f.given('b'));
  assert.equal(f.secrets.asked, true, 'the image is asked about both');
  assert.deepEqual(now(), [said, await recorded()]);
  const before = await recorded();
  await change('made-up-two');
  assert.notEqual(await recorded(), before);
  assert.deepEqual(now(), [said, await recorded()]);
  await f.make().update(f.updated('c'));
  assert.deepEqual([f.app().imageId, ...now()], [image('c'), said, await recorded()]);
  // A change of a secret that is not settled: the list's step sends and writes nothing.
  const value = await f.record.read();
  await f.record.write({ ...value, secretsChange: { from: value.secretsFile, to: `${'d'.repeat(64)}:${'f'.repeat(32)}`, at: new Date().toISOString() } });
  const [sent, open] = [f.updates.length, await f.record.read()];
  await assert.rejects(f.make().switchPeople(f.given('c')), { reason: 'PENDING_OPERATION' });
  assert.deepEqual([f.updates.length, await f.record.read()], [sent, open]);
});

test('a start by the list of people that Archil never answered holds every other write, and is never sent twice', async (t) => {
  const f = await readyForPeople(t);
  const settings = { releaseSettings: 'a'.repeat(64) };
  const change = (ask) => f.make().setSecret('SLACK_BOT_TOKEN', ask, { cfg: settings });
  const { secretsFile: first } = await change(async () => 'one');
  const run = () => f.make().switchPeople(f.given('b'));
  const said = `${await f.part()}:slack:UOWNER:T0000TEAM:A00000APP`;
  const listed = () => f.app().command.includes(said);
  const refused = async (tries) => {
    const before = [f.updates.length, f.secretsSent.length, await f.record.read()];
    for (const [reason, go] of tries) await assert.rejects(go(), { reason });
    assert.deepEqual([f.updates.length, f.secretsSent.length, await f.record.read()], before);
  };
  const others = [
    ['PENDING_OPERATION', () => change(() => assert.fail('it asked'))],
    ['PENDING_OPERATION', () => f.make().setSecret(undefined, undefined, { cfg: settings })],
    ['PENDING_OPERATION', () => f.make().setSecrets(VAULT_SECRETS, settings)],
    ['PENDING_OPERATION', () => f.make().update(f.updated('c'))],
  ];

  // The answer is lost and the service does not show the start.
  f.secrets.lose = ['late'];
  await assert.rejects(run(), { reason: 'PEOPLE_UNCLEAR' });
  const open = await f.record.read();
  assert.deepEqual([open.peopleList, open.secretsChange.people, fileIn(open.secretsChange.from), fileIn(open.secretsChange.to)], [{ ...PEOPLE, image: image('b') }, true, first, first]);
  assert.notEqual(open.secretsChange.to, open.secretsChange.from, 'a number of its own');
  assert.equal(listed(), false);
  assert.equal((await f.make().status()).runsRecorded, true);
  await refused([['PEOPLE_UNCLEAR', run], ...others, ['PENDING_SLOT', () => f.make().clearPending()]]);

  // It arrives late: the others still wait for the action, which then finishes without sending anything.
  f.secrets.arrives();
  await refused([...others, ['PENDING_SLOT', () => f.make().clearPending()]]);
  let sent = f.updates.length;
  f.secrets.late = 2; // the start before still answers
  await run();
  await run();
  const done = await f.record.read();
  assert.deepEqual([f.updates.length, done.secretsFile, done.secretsChange, listed()], [sent, open.secretsChange.to, undefined, true]);
  const { secretsFile: second } = await change(async () => 'two');
  assert.deepEqual([fileIn((await f.record.read()).secretsFile), listed()], [second, true]);

  // Lost, but there: it is finished at once.
  const g = await readyForPeople(t);
  g.secrets.lose = ['arrived'];
  await g.make().switchPeople(g.given('b'));
  assert.equal((await g.record.read()).secretsChange, undefined);

  // Given up: the list stays recorded, no secret goes to the start from before it, and the action sends a new start.
  const h = await readyForPeople(t);
  h.secrets.lose = ['late'];
  await assert.rejects(h.make().switchPeople(h.given('b')), { reason: 'PEOPLE_UNCLEAR' });
  await h.longAgo(14);
  await assert.rejects(h.make().clearPending(), { reason: 'PENDING_SLOT' });
  await h.longAgo();
  assert.equal((await h.make().clearPending()).cleared.secretsChange.people, true);
  assert.deepEqual([(await h.list()).owner, (await h.record.read()).secretsChange, (await h.make().status()).runsRecorded], ['slack:UOWNER', undefined, false]);
  await assert.rejects(h.make().setSecret('SLACK_BOT_TOKEN', () => assert.fail('it asked'), { cfg: settings }), { reason: 'PENDING_OPERATION' });
  sent = h.updates.length;
  await h.make().switchPeople(h.given('b'));
  assert.deepEqual([h.updates.length, (await h.make().status()).runsRecorded], [sent + 1, true]);
});

test('the people action sends nothing to a service that changed while it was read, and the record is as before', async (t) => {
  const f = await readyForPeople(t);
  const [sent, before] = [f.updates.length, await f.record.read()];
  f.pass.duringUpdate = () => { delete f.pass.duringUpdate; f.app().imageId = image('c'); };
  await assert.rejects(f.make().switchPeople(f.given('b')), { reason: 'PENDING_OPERATION' });
  assert.deepEqual([f.updates.length, await f.record.read()], [sent, before]);
});

test('a failed write of the start of the key step sends nothing', async (t) => {
  const f = await fixture(t);
  const settings = 'a'.repeat(64);
  f.markerSettings(settings);
  await f.make().create({ source: image('a'), keeper: false, releaseRevision: 1, releaseSettings: settings });
  await f.make().update({ source: image('b'), migrationPolicy: 'backward-compatible', releaseRevision: 2, releaseSettings: settings });
  await f.make().checkIsolation({ releaseSettings: settings });
  f.failWrites((next) => next.discordKey !== undefined);
  const [vault, key] = [1, 2].map((n) => Buffer.alloc(32, n).toString('base64'));
  await assert.rejects(f.make().setSecrets({ ARCHIE_VAULT_KEY: vault, ARCHIE_DISCORD_KEY: key }, { releaseSettings: settings, discordKeyStep: true }), /record write failure/);
  assert.deepEqual(f.secretsSent, []);
});

test('a rolled-back update names the step it stopped at, with only a code and Archil\'s status', async (t) => {
  const cases = [
    ['switch', 'UPDATE_APP', 'Reason: UPDATE_APP (HTTP 409, conflict)'],
    ['unhealthy', 'READY_TIMEOUT', 'Reason: READY_TIMEOUT'],
    ['none', 'MARKER_MISSING', 'Reason: MARKER_MISSING (HTTP 404)'],
    ['other-release', 'MARKER_INVALID', 'Reason: MARKER_INVALID'],
    ['pending-no-dump', 'MARKER_NO_DUMP', 'Reason: MARKER_NO_DUMP'],
  ];
  for (const [mode, reason, line] of cases) {
    const f = await fixture(t);
    await f.make().create({ source: image('a'), keeper: false });
    if (mode === 'switch') f.failSwitch();
    else if (mode === 'unhealthy') f.healthy(image('a'));
    else f.marker(mode);
    const error = await f.make().update({ source: image('b'), migrationPolicy: 'backward-compatible' }).catch((e) => e);
    assert.ok(error instanceof HostingRefusal, mode);
    assert.equal(error.reason, reason, mode);
    assert.match(error.message, /old image was restored/, mode);
    assert.equal(describeFailure(error), line, mode);
    assert.equal((await f.record.read()).image, image('a'), mode);
    assert.equal(f.services.get('svc-archie').imageId, image('a'), mode);
  }
});

test('the marker check refuses another release, a bad shape and pending migrations without a dump', () => {
  const release = 'c'.repeat(64);
  const bytes = (v) => Buffer.from(JSON.stringify(v));
  assert.equal(checkPreMigrationMarker(bytes({ release, pending: [], dump: false, dumpBytes: 0 }), release).release, release);
  assert.ok(checkPreMigrationMarker(bytes({ release, pending: ['0042'], dump: true, dumpBytes: 10 }), release));
  assert.throws(() => checkPreMigrationMarker(bytes({ release: 'd'.repeat(64), pending: [], dump: false }), release), /this release/);
  assert.throws(() => checkPreMigrationMarker(bytes({ release, dump: true, dumpBytes: 1 }), release), /this release/);
  assert.throws(() => checkPreMigrationMarker(bytes({ release, pending: ['0042'], dump: false, dumpBytes: 0 }), release), /without a pre-migration backup/);
  assert.throws(() => checkPreMigrationMarker(bytes({ release, pending: ['0042'], dump: true, dumpBytes: 0 }), release), /without a pre-migration backup/);
  assert.throws(() => checkPreMigrationMarker(Buffer.from('not json'), release));
});

test('secrets typed in the Archil console survive releases and rollbacks and never reach the record or status', async (t) => {
  const f = await fixture(t);
  await f.make().create({ source: image('a'), keeper: false, env: { ARCHIL_REGION: 'aws-us-west-2' } });
  const sent = f.updates.length;
  // Luca's console edit, after create: real values the operator never sent.
  const typed = { ARCHIL_API_KEY: 'typed-runtime-key', ARCHIE_VAULT_KEY: 'typed-vault-key', SLACK_SIGNING_SECRET: 'typed-signing',
    SLACK_CLIENT_SECRET: 'typed-client', SLACK_BOT_TOKEN: 'typed-bot-token' };
  Object.assign(f.services.get('svc-archie').env, typed);
  const update = { source: image('b'), migrationPolicy: 'backward-compatible' };
  f.stale(f.services.get('svc-archie').command.at(-1));
  await assert.rejects(f.make().update(update), /old image was restored/);
  f.stale(null);
  f.healthy(image('b'));
  await f.make().update(update);
  assert.ok(f.updates.length > sent && f.updates.slice(sent).every((patch) => !('env' in patch)), 'a release or rollback sent env');
  for (const [name, value] of Object.entries(typed)) assert.equal(f.services.get('svc-archie').env[name], value, name);
  const status = await f.make().status();
  for (const name of Object.keys(typed)) assert.ok(status.envNames.includes(name), name);
  const out = JSON.stringify(status) + await readFile(f.path, 'utf8');
  for (const value of Object.values(typed)) assert.ok(!out.includes(value), 'a typed secret reached the record or status');
});

test('a recorded ID with a different name refuses restore', async (t) => {
  const f = await fixture(t);
  await f.make().create({ source: image('a'), keeper: false });
  f.disks.get('disk-archie-backups').name = 'someone-elses';
  await assert.rejects(f.make().restore('2026-12-16T12-00-00-000Z'), /does not match archie-backups/);
});


const WRONG_KEY = '2026-12-15T12-00-00-000Z';

test('restore checks the backup opens with our key before it makes anything', async (t) => {
  const f = await fixture(t);
  await f.make().create({ source: image('a') });
  const before = f.calls.length;
  await assert.rejects(f.make().restore(WRONG_KEY), /different backup key/);
  assert.deepEqual(f.calls.slice(before), []);
  assert.equal((await f.record.read()).restoreFrom, undefined);
});

test('restore prepares and reuses dedicated empty resources with no services running there', async (t) => {
  const f = await fixture(t);
  await f.make().create({ source: image('a') });
  const backup = '2026-12-16T12-00-00-000Z';
  const destination = { diskId: 'disk-archie-restore-data', databaseId: 'database-archie-restore-db' };
  f.failRestoreRecord();
  await assert.rejects(f.make().restore(backup), /record write failure/);
  assert.deepEqual(await f.make().restore(backup), destination);
  assert.deepEqual(await f.make().restore(backup), destination);
  assert.deepEqual(f.calls.slice(-3), ['disk:archie-restore-data', 'database', `restore:${backup}`]);
  assert.equal(f.services.size, 1);
  assert.equal((await f.record.read()).database, 'database-archie-db');
});


test('Archil database tools verify the peer using trusted system roots by default', () => {
  const env = psqlEnv('postgresql://fixture@pg.example.test/archie?sslmode=verify-full');
  assert.equal(env.PGSSLMODE, 'verify-full');
  assert.equal(env.PGSSLROOTCERT, 'system');
  const explicit = psqlEnv('postgresql://fixture@pg.example.test/archie?sslmode=verify-full&sslrootcert=%2Ffixture.pem');
  assert.equal(explicit.PGSSLROOTCERT, '/fixture.pem');
});

test('Archil database tools use direct TLS to another machine (its Postgres closes a classic SSLRequest), and only that', () => {
  assert.equal(psqlEnv('postgresql://fixture@pg.example.test/archie').PGSSLNEGOTIATION, 'direct');
  assert.equal(psqlEnv('postgresql://fixture@pg.example.test/archie').PGGSSENCMODE, 'disable', 'no GSS encryption before TLS');
  assert.equal('PGGSSENCMODE' in psqlEnv('postgresql://fixture@127.0.0.1/archie'), false);
  assert.equal(psqlEnv('postgresql://fixture@pg.example.test:443/archie?sslmode=verify-full').PGSSLNEGOTIATION, 'direct');
  assert.equal(psqlEnv('postgresql://fixture@pg.example.test/archie?sslnegotiation=direct').PGSSLNEGOTIATION, 'direct');
  assert.throws(() => psqlEnv('postgresql://fixture:stand-in-secret@pg.example.test/archie?sslnegotiation=postgres'),
    (err) => /sslnegotiation must be direct/.test(err.message) && !err.message.includes('stand-in-secret'));
  // A local stand-in keeps libpq's default.
  assert.equal('PGSSLNEGOTIATION' in psqlEnv('postgresql://fixture@127.0.0.1/archie'), false);
});

test('Archil database tools never connect unencrypted to another machine', () => {
  assert.equal(psqlEnv('postgresql://fixture:stand-in-secret@pg.example.test/archie').PGSSLMODE, 'require');
  for (const mode of ['disable', 'allow', 'prefer']) {
    assert.throws(() => psqlEnv(`postgresql://fixture:stand-in-secret@pg.example.test/archie?sslmode=${mode}`),
      (err) => /unencrypted/.test(err.message) && !err.message.includes('stand-in-secret'));
  }
  assert.equal(psqlEnv('postgresql://fixture@127.0.0.1/archie').PGSSLMODE, 'prefer');
});

// A service from before a login per program, about to get its first one.
async function firstSwitch(t) {
  const f = await fixture(t);
  f.markerLogins(undefined);
  await f.make().create({ source: image('a'), keeper: false });
  f.markerLogins('program');
  const update = (digit = 'b', more = {}) => f.make().update({ mode: 'test', source: image(digit), migrationPolicy: 'backward-compatible', ...more });
  return { ...f, update, names: () => f.loginCalls.map(({ name }) => name), app: () => f.services.get('svc-archie') };
}

test('first switch: refused before anything changes when the database cannot be reached or holds logins nobody accounts for', async (t) => {
  const f = await firstSwitch(t);
  for (const [code, reason] of [['ECONNREFUSED', 'DB_CONNECT'], ['LOGINS_UNCLEAR', 'LOGINS_UNCLEAR'], ['DATABASE_CHANGED', 'DATABASE_CHECK']]) {
    f.loginFail.inspect = code;
    const before = [f.updates.length, f.calls.length, JSON.stringify(await f.record.read())];
    await assert.rejects(f.update(), { reason });
    assert.deepEqual([f.updates.length, f.calls.length, JSON.stringify(await f.record.read())], before);
  }
});

test('first switch: the attempt is recorded before the image starts with it, stays with that image, and leaves with the next one', async (t) => {
  const f = await firstSwitch(t);
  await f.update();
  assert.deepEqual(f.names(), ['inspect', 'confirm']);
  const { attempt, recorded } = f.loginCalls[1];
  assert.match(attempt, /^[0-9a-f]{32}$/);
  assert.equal(recorded.state, 'open');
  assert.equal(recorded.attempt, attempt);
  assert.equal(f.app().command[4], attempt);
  const after = await f.record.read();
  assert.equal(after.launchAttempt, attempt);
  assert.equal(after.loginSwitch, undefined);
  // A failed later update goes back to that image with the same command, and needs no clean-up: that image ends the others' logins itself.
  f.healthy(image('b'));
  await assert.rejects(f.update('c'), (error) => error.fallback === undefined && /old image was restored/.test(error.message));
  assert.equal(f.app().command[4], attempt);
  f.healthy(null);
  await f.update('c');
  assert.equal(f.app().command.length, 4);
  assert.equal((await f.record.read()).launchAttempt, undefined);
  assert.deepEqual(f.names(), ['inspect', 'confirm']);
});

test('first switch that fails: its logins are ended and that is recorded while the new image is still there, then the old one starts', async (t) => {
  const f = await firstSwitch(t);
  f.healthy(image('a'));
  let fallback;
  await assert.rejects(f.update(), (error) => { fallback = error.fallback; return error.reason === 'READY_TIMEOUT'; });
  assert.deepEqual(f.names(), ['inspect', 'end']);
  const [, end] = f.loginCalls;
  assert.equal(end.image, image('b'), 'ended before the old image starts');
  assert.equal(end.recorded.state, 'ending', 'and written down first');
  assert.equal(end.recorded.attempt, end.attempt);
  assert.deepEqual(end.place, { system: '1', oid: '5', name: 'archie', schema: 'public' });
  assert.equal(fallback.complete, true);
  assert.match(describeFallback({ fallback }), new RegExp(`^fallback complete: 3 logins ended, 0 can sign in, 0 sessions; old image healthy\\. .*attempt ${end.attempt}$`));
  assert.equal(f.app().imageId, image('a'));
  assert.equal(f.app().command.length, 4, 'the old image gets its own command');
  const after = await f.record.read();
  assert.equal(after.loginSwitch, undefined);
  assert.equal(after.endedSwitches.length, 1);
  assert.equal(after.endedSwitches[0].attempt, end.attempt);
  // Every step of the next switch is told which attempts the sealed record says were ended.
  const earlier = f.loginCalls.length;
  await f.update().catch(() => {});
  assert.ok(f.loginCalls.length > earlier + 1);
  for (const call of f.loginCalls.slice(earlier)) assert.deepEqual(call.settled, [end.attempt], call.name);
  // A new try is a new attempt.
  f.healthy(null);
  await f.update();
  assert.notEqual(f.loginCalls.at(-1).attempt, end.attempt);
});

test('first switch whose clean-up fails: the old image comes back, the attempt stays recorded, and it is settled before another switch', async (t) => {
  const f = await firstSwitch(t);
  f.healthy(image('a'));
  f.loginFail.end = 'LOGIN_SESSIONS';
  let fallback;
  await assert.rejects(f.update(), (error) => { fallback = error.fallback; return error.reason === 'READY_TIMEOUT'; });
  assert.match(describeFallback({ fallback }), /^FALLBACK INCOMPLETE: logins not confirmed ended \(LOGIN_SESSIONS\); old image healthy\./);
  assert.equal(f.app().imageId, image('a'));
  const { attempt } = (await f.record.read()).loginSwitch;
  assert.equal((await f.record.read()).loginSwitch.state, 'ending');
  // Another switch, and clearing it, both refuse while it cannot be confirmed; the service is not touched.
  f.healthy(null);
  const writes = f.updates.length;
  await assert.rejects(f.update('c'), { reason: 'FALLBACK_INCOMPLETE' });
  await assert.rejects(f.make().clearPending(), (error) => error.reason === 'FALLBACK_INCOMPLETE' && /^FALLBACK INCOMPLETE: .*; old image not touched\./.test(describeFallback(error)));
  assert.equal(f.updates.length, writes);
  assert.equal((await f.record.read()).loginSwitch.attempt, attempt);
  // It can be settled alone, or by the next switch.
  delete f.loginFail.end;
  const { cleared } = await f.make().clearPending();
  assert.equal(cleared.attempt, attempt);
  assert.equal(f.updates.length, writes);
  assert.equal((await f.record.read()).loginSwitch, undefined);
  await f.update('c');
  assert.equal(f.app().imageId, image('c'));
});

test('a run that stopped on the way back is finished by the next one, which never takes the rejected image after all', async (t) => {
  const f = await firstSwitch(t);
  f.healthy(image('a'));
  f.loginFail.end = 'TIMEOUT';
  await assert.rejects(f.update());
  // As it was between ending the logins and starting the old image, or, with 'open', when not even the rejection could be written down.
  const value = await f.record.read();
  for (const state of ['ending', 'ended', 'open']) {
    await f.record.write({ ...value, replacementImage: image('b'), replacementSource: image('b'), loginSwitch: { ...value.loginSwitch, state, ...(state === 'open' ? { step: undefined } : {}) } });
    Object.assign(f.app(), { imageId: image('b') });
    f.healthy(null);
    delete f.loginFail.end;
    await assert.rejects(f.update(), (error) => error.reason === (state === 'open' ? 'SWITCH_INTERRUPTED' : 'READY_TIMEOUT') && error.fallback.complete);
    assert.equal(f.app().imageId, image('a'));
    assert.equal((await f.record.read()).replacementImage, undefined);
  }
  // The new image runs, and the record knows no attempt for it: nobody could tell its logins apart.
  await f.record.write({ ...(await f.record.read()), replacementImage: image('b'), replacementSource: image('b') });
  Object.assign(f.app(), { imageId: image('b') });
  await assert.rejects(f.update(), { reason: 'PENDING_OPERATION' });
});

test('the old image comes back even when the record cannot be written, and that is not called complete', async (t) => {
  const f = await firstSwitch(t);
  f.healthy(image('a'));
  f.failWrites((value) => ['ending', 'ended'].includes(value.loginSwitch?.state) && value.replacementImage);
  let fallback;
  await assert.rejects(f.update(), (error) => { fallback = error.fallback; return true; });
  assert.equal(fallback.complete, false);
  assert.equal(fallback.reason, 'RECORD_WRITE');
  assert.equal(f.app().imageId, image('a'));
});

test('rehearsed failure: held while healthy, always rejected, and a late start of it is tried; unreachable leaves it incomplete', async (t) => {
  const f = await firstSwitch(t);
  let fallback;
  const caught = (error) => { fallback = error.fallback; return error.reason === 'REHEARSED_FAILURE'; };
  await assert.rejects(f.update('b', { rehearseFailure: 'after-ready' }), caught);
  assert.deepEqual(f.names(), ['inspect', 'confirm', 'end', 'lateStart']);
  assert.deepEqual(f.holds, [{ attempt: f.loginCalls[1].attempt, sessions: { gateway: 0, web: 1, worker: 2 }, image: image('b') }]);
  assert.equal(f.loginCalls[3].image, image('a'), 'the late start is tried once the old image serves');
  assert.match(describeFallback({ fallback }), /^fallback complete: .*late start refused/);
  f.loginFail.lateStart = 'LATE_START';
  await assert.rejects(f.update('b', { rehearseFailure: 'after-ready' }), caught);
  assert.match(describeFallback({ fallback }), /^FALLBACK INCOMPLETE: logins not confirmed ended \(LATE_START\); old image healthy/);
  assert.equal((await f.record.read()).loginSwitch.state, 'ending', 'it may have left logins, so the attempt is still open work');
  delete f.loginFail.lateStart;
  await f.make().clearPending();
  f.loginFail.end = 'ECONNREFUSED';
  await assert.rejects(f.update('b', { rehearseFailure: 'cleanup-unreachable' }), caught);
  assert.match(f.loginCalls.at(-1).databaseUrl, /127\.0\.0\.1:1/);
  assert.match(describeFallback({ fallback }), /^FALLBACK INCOMPLETE/);
  assert.equal(f.app().imageId, image('a'));
  delete f.loginFail.end;
  // Never live, never unknown, never after the first switch.
  const before = f.updates.length;
  await assert.rejects(f.update('b', { mode: 'live', rehearseFailure: 'after-ready' }), { reason: 'REHEARSAL' });
  await assert.rejects(f.update('b', { rehearseFailure: 'other' }), { reason: 'REHEARSAL' });
  await f.update('b');
  const now = f.updates.length;
  assert.equal(now, before + 1);
  await assert.rejects(f.update('c', { rehearseFailure: 'after-ready' }), { reason: 'REHEARSAL' });
  assert.equal(f.updates.length, now);
});

test('a rehearsal stopped during its hold is rejected by the next run, also when that one asks for no rehearsal', async (t) => {
  const f = await firstSwitch(t);
  // The operator dies while the healthy new image is held: nothing after the record of the attempt was written.
  let atHold;
  f.loginFail.end = 'TIMEOUT';
  f.failWrites((value) => { if (value.loginSwitch?.state === 'ending') atHold ??= structuredClone(value); return false; });
  await assert.rejects(f.update('b', { rehearseFailure: 'after-ready' }));
  f.failWrites(undefined);
  const { step, ...open } = atHold.loginSwitch;
  assert.equal(step, 'REHEARSED_FAILURE');
  assert.equal(open.rehearsal, 'after-ready');
  await f.record.write({ ...atHold, loginSwitch: { ...open, state: 'open' } });
  Object.assign(f.app(), { imageId: image('b') });
  delete f.loginFail.end;
  f.loginCalls.length = 0;
  let fallback;
  await assert.rejects(f.update('b'), (error) => { fallback = error.fallback; return error.reason === 'SWITCH_INTERRUPTED'; });
  assert.deepEqual(f.names(), ['end', 'lateStart'], 'no confirm: it is not looked at again');
  assert.equal(f.holds.length, 1);
  assert.match(describeFallback({ fallback }), /^fallback complete: .*late start refused; old image healthy/);
  const after = await f.record.read();
  assert.equal(f.app().imageId, image('a'));
  assert.equal(after.image, image('a'));
  assert.equal(after.programLogins, undefined);
  assert.equal(after.endedSwitches.at(-1).rehearsal, 'after-ready');
});

test('a switch interrupted while the new image runs is taken back even without the database or the registry; its attempt stays open', async (t) => {
  for (const code of ['ECONNREFUSED', 'LOGINS_UNCLEAR', 'DATABASE_CHANGED']) {
    const f = await firstSwitch(t);
    f.healthy(image('a'));
    f.loginFail.end = code;
    await assert.rejects(f.update());
    const value = await f.record.read();
    const { step, ...open } = value.loginSwitch;
    assert.equal(step, 'READY_TIMEOUT');
    await f.record.write({ ...value, replacementImage: image('b'), replacementSource: image('b'), loginSwitch: { ...open, state: 'open' } });
    Object.assign(f.app(), { imageId: image('b') });
    f.healthy(null);
    f.loginFail.inspect = code;
    f.unlabelled.set(image('b'), 'LOGINS_MISSING');
    let fallback;
    await assert.rejects(f.update(), (error) => { fallback = error.fallback; return error.reason === 'SWITCH_INTERRUPTED'; });
    assert.match(describeFallback({ fallback }), new RegExp(`^FALLBACK INCOMPLETE: logins not confirmed ended \\(${code}\\); old image healthy`));
    assert.equal(f.app().imageId, image('a'));
    const after = await f.record.read();
    assert.equal(after.loginSwitch.attempt, open.attempt);
    assert.equal(after.replacementImage, undefined);
  }
});

test('the logins ended but the old image did not come up: said apart, not called complete, and finished by the next run', async (t) => {
  const f = await firstSwitch(t);
  f.healthy('none of them');
  const error = await f.update().catch((e) => e);
  assert.match(describeFallback(error), /^FALLBACK INCOMPLETE: 3 logins ended, 0 can sign in, 0 sessions; OLD IMAGE NOT CONFIRMED HEALTHY\./);
  assert.equal((await f.record.read()).loginSwitch.state, 'ended');
  f.healthy(image('a'));
  await assert.rejects(f.update(), (e) => /^fallback complete: .*; old image healthy/.test(describeFallback(e)));
  assert.equal((await f.record.read()).loginSwitch, undefined);
});

test('the hold ends on this attempt\'s id only, or at its limit', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'archie-hold-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'live.json.captured');
  let clock = 0;
  const go = () => holdForCapture({ file, attempt: 'a'.repeat(32), limitMs: 10, everyMs: 1, now: () => clock, sleep: async () => { clock += 1; }, log: () => {} });
  assert.equal(await go(), false);
  await writeFile(file, 'b'.repeat(32));
  clock = 0;
  assert.equal(await go(), false);
  await writeFile(file, `${'a'.repeat(32)}\n`);
  clock = 0;
  assert.equal(await go(), true);
});

const STOP = 'start: stopped before serving (preparing the disk or giving up root: DISK_LINK)';
/** As on live on Dec 23: release 2 stops at its disk step about once a second, and says nothing at /healthz. */
async function release2Stopped(t, { to = RELEASE_1_RETURN.to, from = RELEASE_1_RETURN.from } = {}) {
  const f = await fixture(t);
  const [one, two] = [to, from].map((digest) => `ghcr.io/example/archie@sha256:${digest}`);
  await f.make().create({ source: one, keeper: false, releaseRevision: 1 });
  const before = [...f.services.get('svc-archie').command];
  f.healthy(one);
  f.silentLaunch(true);
  await assert.rejects(f.make().update({ source: two, migrationPolicy: 'backward-compatible', releaseRevision: 2 }), { reason: 'DISCORD_KEY_UNKNOWN' });
  const day = `logs/${new Date().toISOString().slice(0, 10)}.log`;
  const stops = (n = 25) => Array.from({ length: n }, (_, i) => `2026-12-23T07:08:${String(i).padStart(2, '0')}.000Z ${STOP}\n`).join('');
  f.markers.set(day, `2026-12-23T06:50:00.000Z worker: something of release 1\n${stops()}`);
  f.updates.length = 0;
  f.services.get('svc-archie').writtenAt = '2026-12-23T06:54:31.061916Z'; // as Archil gave it
  const back = (more) => f.make().returnToRelease1({ source: two, releaseSettings: 'a'.repeat(64), writtenAt: '2026-12-23T06:54:31.061916Z', ...more });
  const refused = async (reason, what) => {
    const kept = await f.record.read();
    await assert.rejects(back(), { reason }, what);
    assert.deepEqual([f.updates.length, await f.record.read()], [0, kept], `nothing sent, nothing recorded: ${what ?? reason}`);
  };
  return { f, one, two, day, stops, back, refused, before, app: () => f.services.get('svc-archie'), release: createHash('sha256').update(`${two}:app`).digest('hex') };
}

test('release-1-return starts release 1 again with its image and command only, and takes the stopped update out of the record', async (t) => {
  const { f, one, two, back, before, app } = await release2Stopped(t);
  const { replacementLaunch } = await f.record.read();
  assert.deepEqual(await back(), { origin: 'https://archie.example.com', restored: one, retained: two });
  assert.deepEqual(f.updates, [{ imageId: one, command: before }], 'no environment');
  assert.deepEqual([app().imageId, app().command], [one, before]);
  const kept = await f.record.read();
  assert.deepEqual([kept.image, kept.source, kept.replacementImage, kept.replacementSource, kept.replacementLaunch, kept.keyAbsence], [one, one, undefined, undefined, undefined, undefined]);
  assert.deepEqual([kept.release1Return.launch, kept.release1Return.stops, kept.settingsRevision], [replacementLaunch, 25, 1]);
  assert.deepEqual(f.secretsSent, []);
  // Once only, and the next release waits for its own launch's word again.
  await assert.rejects(back(), { reason: 'PENDING_OPERATION' });
  await assert.rejects(f.make().update({ source: image('c'), migrationPolicy: 'backward-compatible', releaseRevision: 3 }), { reason: 'DISCORD_KEY_UNKNOWN' });
  assert.equal(app().imageId, image('c'));
});

test('release-1-return sends nothing when any of its evidence is missing', async (t) => {
  const { f, day, stops, back, refused, app, release } = await release2Stopped(t);
  const log = f.markers.get(day);
  const { replacementLaunch } = await f.record.read();
  const withLog = async (text, reason, what) => { if (text === undefined) f.markers.delete(day); else f.markers.set(day, text); await refused(reason, what); f.markers.set(day, log); };
  await withLog(undefined, 'RETURN_EVIDENCE', 'no day log');
  await withLog(stops(19), 'RETURN_EVIDENCE', 'too few stops');
  await withLog(`${log}2026-12-23T07:12:00.000Z worker: a program runs\n`, 'RETURN_EVIDENCE', 'something came after');
  await withLog(log.replaceAll('T07:08', 'T06:54'), 'RETURN_EVIDENCE', 'stops from before that update');
  await withLog(log.replaceAll('T07:08', 'T06:55'), 'RETURN_EVIDENCE', 'some stops from within a minute of it');
  await withLog(`${log.split('\n')[0]}\n${`2026-12-23T07:08:00.000Z ${STOP}\n`.repeat(25)}`, 'RETURN_EVIDENCE', 'one line many times');
  // What release 1 says too, what may pass by itself, and what is not a word of this step.
  for (const why of ['ERROR', 'DISK_LINK', 'The release settings file is missing', 'Synthetic unrelated stop', ...['ERROR', 'EMLINK', 'ENOTSUP', 'EIO', 'EPERM', 'DISK_LINKS'].map((code) => `preparing the disk or giving up root: ${code}`)]) {
    await withLog(log.replaceAll(STOP, `start: stopped before serving (${why})`), 'RETURN_EVIDENCE', why);
  }
  await withLog(log.replaceAll(STOP, 'gateway: stopped before serving (ERROR)'), 'RETURN_EVIDENCE', 'not the start\'s own line');
  await withLog(log.replaceAll(STOP, `start: stopped before serving (DISCORD_KEY_PRESENT ${'f'.repeat(32)})`), 'DISCORD_KEY_PRESENT', 'another launch found the key');
  await withLog(`x start: release ${release.slice(0, 16)} starting\n${log}`, 'RETURN_EVIDENCE', 'it got past the disk step once');
  await withLog(`x start: stopped before serving (DISCORD_KEY_PRESENT ${replacementLaunch})\n${log}`, 'DISCORD_KEY_PRESENT', 'the key was found');
  for (const [key, reason] of [['discord-keys.json', 'DISCORD_KEYS_FILE'], [preMigrationMarkerKey(release), 'RETURN_EVIDENCE'], [preMigrationFailedKey(release), 'RETURN_EVIDENCE']]) {
    f.markers.set(key, '{}');
    await refused(reason, key);
    f.markers.delete(key);
  }
  f.pass.stored = true;
  await refused('OWN_APP_ROWS');
  f.pass.stored = false;
  f.loginFail.ownApps = true;
  await refused('DB_CONNECT');
  delete f.loginFail.ownApps;
  f.loginFail.applied = true;
  await refused('DB_CONNECT', 'no ledger');
  delete f.loginFail.applied;
  const { applied } = f.pass;
  for (const other of [[], applied.slice(0, 25), applied.filter((v) => v !== '0014'), [...applied, '0027'], [...applied.slice(0, 25), '0027']]) {
    f.pass.applied = other;
    await refused('RETURN_EVIDENCE', `migrations ${other.length}`);
  }
  f.pass.applied = applied;
  // Any write after the update gives the service another time than the signed one.
  const { writtenAt } = app();
  for (const other of ['2026-12-23T06:54:31.061917Z', '2026-12-23T06:54:31.061Z', '2026-12-23T06:54:31.0619160Z', '', undefined, new Date(writtenAt)]) {
    app().writtenAt = other;
    await refused('RETURN_EVIDENCE', `written at ${other}`);
  }
  app().writtenAt = writtenAt;
  // Or it is written while the evidence is read: the last look sees it, and nothing is sent.
  const now = { imageId: app().imageId, command: app().command, writtenAt };
  for (const [change, reason] of [[{ writtenAt: '2026-12-23T06:54:31.061917Z' }, 'RETURN_EVIDENCE'], [{ writtenAt: undefined }, 'RETURN_EVIDENCE'], [{ imageId: 'other' }, 'PENDING_OPERATION'], [{ command: now.command.slice(0, -1) }, 'PENDING_OPERATION']]) {
    f.pass.duringUpdate = () => Object.assign(app(), change);
    await assert.rejects(back(), { reason }, `changed meanwhile: ${Object.keys(change)}`);
    assert.equal(f.updates.length, 0);
    delete f.pass.duringUpdate;
    Object.assign(app(), now);
  }
  // The service must have exactly the recorded launch's command: only that one looks for the key first.
  const command = app().command;
  for (const other of [command.slice(0, -1), [...command.slice(0, -1), `no-discord-key:${'f'.repeat(32)}`], [command.join(' ')]]) {
    app().command = other;
    await refused('PENDING_OPERATION', 'another launch');
  }
  app().command = command;
  const kept = await f.record.read();
  for (const change of [{ keyAbsence: 'absent' }, { discordKey: { state: 'started' } }, { loginSwitch: { attempt: 'c'.repeat(32) } }, { keylessLaunch: 'd'.repeat(32) }, { replacementLaunch: undefined }]) {
    await f.record.write({ ...kept, ...change });
    await refused('PENDING_OPERATION', Object.keys(change)[0]);
  }
  await f.record.write({ ...kept, programLogins: undefined });
  await refused('LOGIN_FLOOR');
});

test('release-1-return takes the refusals that only the stopped image has, for the write that was signed', async (t) => {
  // Each is a word of this image's disk step, not of release 1's, whose own word for a second name is EMLINK.
  const step = await readFile(new URL('../isolate.js', import.meta.url), 'utf8');
  assert.deepEqual([...new Set([...step.matchAll(/refuse\('([A-Z_]+)'/g)].map(([, word]) => word))].sort(), [...RELEASE_1_RETURN.stops].sort());
  for (const word of RELEASE_1_RETURN.stops) {
    const { f, one, day, back, app } = await release2Stopped(t);
    f.markers.set(day, f.markers.get(day).replaceAll('DISK_LINK', word));
    app().writtenAt = '2026-12-23T07:06:59Z';
    await assert.rejects(back(), { reason: 'RETURN_EVIDENCE' }, 'another write than the signed one');
    assert.equal((await back({ writtenAt: '2026-12-23T07:06:59Z' })).restored, one, word);
    const kept = (await f.record.read()).release1Return;
    assert.deepEqual([kept.stops, kept.writtenAt], [25, '2026-12-23T07:06:59Z']);
  }
});

test('release-1-return keeps every start from migrating until the stopped one is gone', async (t) => {
  const { f, one, two, back, refused, app } = await release2Stopped(t);
  f.loginFail.hold = 'MIGRATING';
  await refused('RETURN_EVIDENCE', 'a start is migrating now');
  f.loginFail.hold = 'TIMEOUT';
  await refused('DB_CONNECT', 'no lock');
  delete f.loginFail.hold;
  f.loginFail.lost = true;
  await assert.rejects(back(), { reason: 'DB_CONNECT' }, 'lost before it is sent');
  delete f.loginFail.lost;
  assert.deepEqual([f.updates.length, f.lock.held, app().imageId], [0, false, two]);
  f.lock.events.length = 0;
  f.pass.waits = 0;
  assert.equal((await back()).restored, one);
  assert.deepEqual(f.lock.events, ['held', 'migrations read under the lock', 'released after 95 s, 1 sent', 'migrations read without it']);
  assert.ok(RELEASE_1_RETURN.holdMs > 60_000 + 30_000, 'longer than Archil lets a replaced instance run, and than one wait for the lock');

  // A look that fails after sending may be a slow answer only: the session, and the lock with it, is kept to the end. So is it after an unclear answer.
  for (const unclear of [false, true]) {
    const slow = await release2Stopped(t);
    slow.f.loginFail.looks = true;
    slow.f.lock.events.length = 0;
    slow.f.pass.waits = 0;
    if (unclear) slow.f.failSwitch();
    await assert.rejects(slow.back(), { reason: unclear ? 'UPDATE_APP' : 'RETURN_UNFENCED' });
    const after = await slow.f.record.read();
    assert.deepEqual([after.release1Return.fenced, after.replacementImage], [undefined, unclear ? slow.two : undefined]);
    assert.match(slow.f.lock.events[2], /^released after 95 s/, String(unclear));
  }

  // One failed look with a good one after it: the same session had the lock all the time.
  const once = await release2Stopped(t);
  once.f.loginFail.looks = 1;
  assert.equal((await once.back()).restored, once.one);
  assert.equal((await once.f.record.read()).release1Return.fenced, true);

  // Lost right before the deadline, while the look before it is still being answered (Red Team, Dec 23).
  for (const [at, reason] of [[94_000, 'RETURN_UNFENCED'], [90_000, 'RETURN_UNFENCED'], [200_000, undefined]]) {
    const edge = await release2Stopped(t);
    edge.f.loginFail.lostAt = at;
    if (reason) await assert.rejects(edge.back(), { reason }, String(at)); else await edge.back();
    assert.equal((await edge.f.record.read()).release1Return.fenced, reason ? undefined : true);
  }

  // Migrated all the same, after the lock was lost: release 1 runs and is recorded, and the action says so.
  const late = await release2Stopped(t);
  late.f.pass.migrateOnUpdate = true;
  await assert.rejects(late.back(), { reason: 'RETURN_MIGRATED' });
  const kept = await late.f.record.read();
  assert.deepEqual([late.app().imageId, kept.image, kept.replacementImage, late.f.lock.held], [late.one, late.one, undefined, false]);
});

test('release-1-return is for that one image only', async (t) => {
  for (const other of [{ to: 'a'.repeat(64) }, { from: 'b'.repeat(64) }, { from: '074c0f430dffaf74c61644827a4f95817258ec3bad1ef61302f58e9f5b9ceddf' }]) await (await release2Stopped(t, other)).refused('PENDING_OPERATION');
  const { f, back } = await release2Stopped(t);
  await assert.rejects(back({ source: image('c') }), { reason: 'PENDING_OPERATION' });
  await assert.rejects(back({ releaseSettings: undefined }), { reason: 'RELEASE_SETTINGS' });
  await assert.rejects(back({ writtenAt: undefined }), /Give the time/);
  assert.deepEqual(f.updates, []);
});

test('release-1-return can be run again after a refused switch, an unhealthy start or a lost record write, and keeps the hold until then', async (t) => {
  const { f, one, two, day, back, app } = await release2Stopped(t);
  const held = async () => { const kept = await f.record.read(); assert.deepEqual([kept.image, kept.replacementImage, kept.keyAbsence], [one, two, 'unknown']); };
  f.failWrites((value) => value.release1Return);
  await assert.rejects(back(), /record write/);
  assert.deepEqual(f.updates, [], 'recorded before it is sent');
  f.failWrites(undefined);
  f.failSwitch();
  await assert.rejects(back(), { reason: 'UPDATE_APP' });
  await held();
  f.healthy('nothing');
  await assert.rejects(back(), { reason: 'READY_TIMEOUT' });
  await held();
  assert.equal(app().imageId, one);
  f.markers.set(day, `${f.markers.get(day)}2026-12-23T08:00:00.000Z start: release 1 lines\n`);
  app().writtenAt = new Date().toISOString();
  f.updates.length = 0;
  f.healthy(one);
  f.failWrites((value) => !value.replacementImage);
  await assert.rejects(back(), /record write/);
  await held();
  f.failWrites(undefined);
  assert.equal((await back()).restored, one);
  assert.deepEqual(f.updates, [], 'release 1 was there already: nothing is sent again');
  assert.equal((await f.record.read()).keyAbsence, undefined);
});

// A start command or a record's word on the file, without the number of the write.
const numberless = (command) => command.map((part) => part.replace(/^(secrets:[^:]+):[a-f0-9]{32}$/, '$1'));
const fileIn = (use) => (use ? use.replace(/:[a-f0-9]{32}$/, '') : use);

test('secret changes one value: a new sealed file and a restart that names it, with no environment and nothing of it in the record', async (t) => {
  const f = await fixture(t);
  await f.make().create({ source: image('a'), keeper: false, env: { ARCHIL_REGION: 'aws-us-west-2' } });
  const app = f.services.get('svc-archie');
  const env = structuredClone(app.env);
  const plain = [...app.command];
  const sent = f.updates.length;
  const change = (name, value) => f.make().setSecret(name, async () => value, { cfg: {} });
  const opened = (fingerprint) => openSecrets(f.markers.get(secretsFileName(fingerprint)), fingerprint, f.secrets.vaultKey);

  const first = (await change('SLACK_SIGNING_SECRET', 'made-up-one')).secretsFile;
  assert.deepEqual(numberless(app.command), [...plain, `secrets:${first}`]);
  const { secretsFile: second, set } = await change('ARCHIL_API_KEY', 'made-up-two');
  assert.deepEqual(set, ['ARCHIL_API_KEY']);
  assert.deepEqual(numberless(app.command), [...plain, `secrets:${second}`]);
  assert.deepEqual(opened(second), { SLACK_SIGNING_SECRET: 'made-up-one', ARCHIL_API_KEY: 'made-up-two' });
  assert.ok(f.markers.has(secretsFileName(first)), 'the file before stays');
  assert.deepEqual(f.updates.slice(sent).map((update) => Object.keys(update)), [['command'], ['command']]);
  assert.deepEqual(app.env, env);
  const record = await f.record.read();
  assert.deepEqual([fileIn(record.secretsFile), record.secretsChange], [second, undefined]);
  assert.doesNotMatch(await readFile(f.path, 'utf8'), /made-up/);

  // A release carries it, asks the image whether it knows it, and a failed one goes back with it.
  await f.make().update({ source: image('b'), migrationPolicy: 'backward-compatible' });
  assert.equal(f.secrets.asked, true);
  assert.equal(app.imageId, image('b'));
  assert.ok(numberless(app.command).includes(`secrets:${second}`));
  f.stale('0'.repeat(64));
  f.healthy(image('b'));
  await assert.rejects(f.make().update({ source: image('c'), migrationPolicy: 'backward-compatible' }));
  assert.equal(app.imageId, image('b'));
  assert.ok(numberless(app.command).includes(`secrets:${second}`));
  await assert.rejects(change('ARCHIL_API_KEY', 'x'), { reason: 'PENDING_OPERATION' }, 'not while an update is unfinished');
});

test('secret: when no start uses the new file, archie starts again as before; when that fails too, it stays open until it is run again', async (t) => {
  const f = await fixture(t);
  await f.make().create({ source: image('a'), keeper: false, env: { ARCHIL_REGION: 'aws-us-west-2' } });
  const app = f.services.get('svc-archie');
  const plain = [...app.command];
  const change = (name, value) => f.make().setSecret(name, async () => value, { cfg: {} });
  f.secrets.broken = (file) => file !== undefined;
  await assert.rejects(change('SLACK_BOT_TOKEN', 'bad'), { reason: 'SECRET_RETURNED' });
  assert.deepEqual(numberless(app.command), [...plain, 'secrets:none'], 'with no file, as before');
  f.secrets.broken = () => false;
  f.secrets.late = 2; // the start before, of the same image, still answers
  const waits = f.pass.waits;
  const { secretsFile: good } = await change('SLACK_BOT_TOKEN', 'good');
  assert.equal(f.pass.waits - waits, 10_000, 'it waited for the start that uses the file');
  f.secrets.broken = (file) => file !== good;
  await assert.rejects(change('SLACK_BOT_TOKEN', 'bad'), { reason: 'SECRET_RETURNED' });
  assert.deepEqual(numberless(app.command), [...plain, `secrets:${good}`]);
  let record = await f.record.read();
  assert.deepEqual([fileIn(record.secretsFile), record.secretsChange], [good, undefined]);

  f.secrets.broken = () => true;
  await assert.rejects(change('SLACK_BOT_TOKEN', 'bad'), { reason: 'READY_TIMEOUT' });
  record = await f.record.read();
  assert.equal(fileIn(record.secretsFile), good);
  assert.equal(fileIn(record.secretsChange.to), good);
  const sent = f.updates.length;
  await assert.rejects(f.make().update({ source: image('b'), migrationPolicy: 'backward-compatible' }), { reason: 'PENDING_OPERATION' });
  assert.equal(f.updates.length, sent);
  f.secrets.broken = () => false;
  const { secretsFile: last } = await change('SLACK_BOT_TOKEN', 'better');
  record = await f.record.read();
  assert.deepEqual([fileIn(record.secretsFile), record.secretsChange], [last, undefined]);
});

test('secret refuses before it asks for the value: an image that does not know the file, another service command, a file that was changed on the disk', async (t) => {
  const f = await fixture(t);
  await f.make().create({ source: image('a'), keeper: false, env: { ARCHIL_REGION: 'aws-us-west-2' } });
  const app = f.services.get('svc-archie');
  const refuse = async (reason, name = 'SLACK_BOT_TOKEN', cfg = {}) => {
    const [sent, before] = [f.updates.length, await readFile(f.path, 'utf8')];
    await assert.rejects(f.make().setSecret(name, () => assert.fail('it asked'), { cfg }), reason);
    assert.deepEqual([f.updates.length, await readFile(f.path, 'utf8')], [sent, before]);
  };
  f.secrets.knows = false;
  await refuse({ reason: 'SECRETS_FILE' });
  f.secrets.knows = true;
  for (const name of ['ARCHIE_VAULT_KEY', 'ARCHIE_DISCORD_KEY', 'DISCORD_BOT_TOKEN', 'DATABASE_URL']) await refuse(/Use secret </, name);
  await refuse({ reason: 'RELEASE_SETTINGS_CHANGED' }, 'SLACK_BOT_TOKEN', { releaseSettings: 'a'.repeat(64) });
  await assert.rejects(f.make().setSecret(undefined, undefined, { cfg: {} }), /No secrets file is in use/);
  const { secretsFile } = await f.make().setSecret('SLACK_BOT_TOKEN', async () => 'made-up', { cfg: {} });
  const kept = f.markers.get(secretsFileName(secretsFile));
  f.markers.set(secretsFileName(secretsFile), Buffer.from('{}'));
  await refuse({ reason: 'SECRETS_FILE' });
  f.markers.delete(secretsFileName(secretsFile));
  await refuse({ reason: 'SECRETS_FILE' });
  f.markers.set(secretsFileName(secretsFile), kept);
  app.command = [...app.command, 'x'];
  await refuse({ reason: 'PENDING_OPERATION' });
});

test('the full form and secrets-file-off both leave the file, and a form whose answer is lost holds everything else', async (t) => {
  const f = await fixture(t);
  await f.make().create({ source: image('a'), keeper: false, env: { ARCHIL_REGION: 'aws-us-west-2' } });
  const app = f.services.get('svc-archie');
  const plain = [...app.command];
  const change = (value) => f.make().setSecret('SLACK_BOT_TOKEN', async () => value, { cfg: {} });
  const left = async () => { const { secretsFile, secretsChange } = await f.record.read(); return [fileIn(secretsFile), secretsChange, numberless(app.command)]; };
  const full = () => f.make().setSecrets({ ARCHIE_VAULT_KEY: f.secrets.vaultKey }, {});
  await change('one');
  assert.equal((await f.make().setSecret(undefined, undefined, { cfg: {} })).secretsFile, 'none');
  assert.deepEqual(await left(), ['none', undefined, [...plain, 'secrets:none']]);
  await assert.rejects(f.make().setSecret(undefined, undefined, { cfg: {} }), /No secrets file is in use/);
  await change('two');
  await full();
  assert.deepEqual(await left(), ['none', undefined, [...plain, 'secrets:none']]);
  const { secretsFile } = await change('three');
  f.loseSecrets();
  await assert.rejects(full(), /lost answer/);
  const lost = (await left())[1];
  assert.deepEqual([(await left())[0], fileIn(lost.from), fileIn(lost.to)], [secretsFile, secretsFile, 'none']);
  await assert.rejects(full(), { reason: 'SECRET_UNCLEAR' }, 'it may still arrive');
  await assert.rejects(change('four'), { reason: 'PENDING_OPERATION' });
  await assert.rejects(f.make().update({ source: image('b'), migrationPolicy: 'backward-compatible' }), { reason: 'PENDING_OPERATION' });
  await f.longAgo(60 * 24);
  await assert.rejects(full(), { reason: 'SECRET_UNCLEAR' }, 'no time that passes says that it will not');
  await f.make().clearPending();
  await full();
  assert.deepEqual(await left(), ['none', undefined, [...plain, 'secrets:none']]);
  assert.equal(fingerprintOf(f.markers.get(secretsFileName(secretsFile))), secretsFile, 'no file is deleted');
  // The next release leaves the word on no file behind; a failed one goes back with it.
  f.stale('0'.repeat(64));
  await assert.rejects(f.make().update({ source: image('b'), migrationPolicy: 'backward-compatible' }));
  assert.deepEqual(numberless(app.command), [...plain, 'secrets:none']);
  f.stale(undefined);
  await f.make().update({ source: image('b'), migrationPolicy: 'backward-compatible' });
  assert.equal(f.secrets.asked, false);
  assert.deepEqual([app.command.length, (await left())[0]], [plain.length, undefined]);
});

test('secret: a write that Archil never answered stays open, nothing is sent back over it, and it is settled by what the service shows', async (t) => {
  const f = await fixture(t);
  await f.make().create({ source: image('a'), keeper: false, env: { ARCHIL_REGION: 'aws-us-west-2' } });
  const app = f.services.get('svc-archie');
  const plain = [...app.command];
  const change = (name, value) => f.make().setSecret(name, async () => value, { cfg: {} });
  const opened = (file) => openSecrets(f.markers.get(secretsFileName(file)), file, f.secrets.vaultKey);

  // The answer is lost, but the change is there and a start uses it.
  f.secrets.lose = ['arrived'];
  const { secretsFile: first } = await change('SLACK_BOT_TOKEN', 'one');
  assert.deepEqual(numberless(app.command), [...plain, `secrets:${first}`]);

  // It is not there: no way back is sent, and it arrives later.
  let sent = f.updates.length;
  f.secrets.lose = ['late'];
  await assert.rejects(change('SLACK_SIGNING_SECRET', 'two'), { reason: 'SECRET_UNCLEAR' });
  let record = await f.record.read();
  assert.deepEqual([f.updates.length, fileIn(record.secretsFile), fileIn(record.secretsChange.from)], [sent, first, first]);
  const second = record.secretsChange.to;
  await assert.rejects(f.make().setSecret('SLACK_BOT_TOKEN', () => assert.fail('it asked'), { cfg: {} }), { reason: 'SECRET_UNCLEAR' });
  await assert.rejects(f.make().setSecret(undefined, undefined, { cfg: {} }), { reason: 'SECRET_UNCLEAR' });
  assert.equal(f.updates.length, sent);
  f.secrets.arrives();
  // Another secret is then added to the file that arrived, not to the one before it.
  f.failWrites((value) => value.secretsFile && value.secretsFile !== second && !value.secretsChange); // and its last record write is lost
  await assert.rejects(change('ARCHIL_API_KEY', 'three'), /record write/);
  f.failWrites(undefined);
  const third = fileIn((await f.record.read()).secretsChange.to);
  assert.deepEqual(opened(third), { SLACK_BOT_TOKEN: 'one', SLACK_SIGNING_SECRET: 'two', ARCHIL_API_KEY: 'three' });
  const { secretsFile: fourth } = await change('SLACK_CLIENT_SECRET', 'four');
  assert.deepEqual(opened(fourth), { ...opened(third), SLACK_CLIENT_SECRET: 'four' });

  // One that does not arrive holds everything until somebody gives it up, which nobody can in the first 15 minutes.
  f.secrets.lose = ['late'];
  await assert.rejects(change('SLACK_BOT_TOKEN', 'five'), { reason: 'SECRET_UNCLEAR' });
  await f.longAgo(14);
  await assert.rejects(f.make().clearPending(), { reason: 'PENDING_SLOT' });
  await f.longAgo(60 * 24);
  await assert.rejects(change('SLACK_BOT_TOKEN', 'six'), { reason: 'SECRET_UNCLEAR' });
  sent = f.updates.length;
  const { cleared } = await f.make().clearPending();
  assert.deepEqual([cleared.requestSent, fileIn(cleared.secretsChange.from), f.updates.length], ['unknown', fourth, sent]);
  const { secretsFile: last } = await change('SLACK_BOT_TOKEN', 'six');
  assert.equal(opened(last).SLACK_BOT_TOKEN, 'six');

  // The way back's own answer is lost: not reported as returned while the service still has the new file.
  f.secrets.broken = (file) => file !== last;
  f.secrets.lose = [undefined, 'late'];
  await assert.rejects(change('SLACK_BOT_TOKEN', 'bad'), { reason: 'SECRET_UNCLEAR' });
  record = await f.record.read();
  assert.deepEqual([fileIn(record.secretsFile), fileIn(record.secretsChange.to)], [last, last]);
  assert.notEqual(record.secretsChange.to, record.secretsFile, 'the way back is a write of its own');
  assert.notEqual(fileIn(record.secretsChange.from), last);
});

test('secret: the way back is finished only by a start of its own, not by the one that ran before the change', async (t) => {
  const f = await fixture(t);
  await f.make().create({ source: image('a'), keeper: false, env: { ARCHIL_REGION: 'aws-us-west-2' } });
  // The one from before still answers, and it uses no file either.
  f.secrets.broken = (file, use) => { if (use && !file) Object.assign(f.secrets, { old: { use: undefined }, lag: Infinity }); return file !== undefined; };
  await assert.rejects(f.make().setSecret('SLACK_BOT_TOKEN', async () => 'bad', { cfg: {} }), { reason: 'READY_TIMEOUT' });
  assert.equal(fileIn((await f.record.read()).secretsChange.to), 'none');
});

test('secret sends nothing to a service that changed while it was read, and the record is as before', async (t) => {
  const f = await fixture(t);
  await f.make().create({ source: image('a'), keeper: false, env: { ARCHIL_REGION: 'aws-us-west-2' } });
  const app = f.services.get('svc-archie');
  const was = { imageId: app.imageId, command: [...app.command] };
  const change = () => f.make().setSecret('SLACK_BOT_TOKEN', async () => 'x', { cfg: {} });
  for (const other of [{ imageId: image('b') }, { command: [...app.command, 'x'] }]) {
    const [sent, record] = [f.updates.length, await f.record.read()];
    f.pass.duringUpdate = () => { delete f.pass.duringUpdate; Object.assign(app, other); };
    await assert.rejects(change(), { reason: 'PENDING_OPERATION' });
    assert.deepEqual([f.updates.length, await f.record.read()], [sent, record]);
    Object.assign(app, was);
  }
  // The same between the new start that failed and the way back.
  f.secrets.broken = (file) => { if (file) f.pass.duringUpdate = () => { delete f.pass.duringUpdate; app.imageId = image('b'); }; return file !== undefined; };
  const sent = f.updates.length;
  await assert.rejects(change(), { reason: 'PENDING_OPERATION' });
  assert.equal(f.updates.length, sent + 1);
  assert.match(fileIn((await f.record.read()).secretsChange.to), /^[a-f0-9]{64}$/);
});

test('the full form is finished only by a start of its own, not by one of the form before it', async (t) => {
  const f = await fixture(t);
  await f.make().create({ source: image('a'), keeper: false, env: { ARCHIL_REGION: 'aws-us-west-2' } });
  const { secretsFile } = await f.make().setSecret('SLACK_BOT_TOKEN', async () => 'one', { cfg: {} });
  const full = () => f.make().setSecrets({ ARCHIE_VAULT_KEY: f.secrets.vaultKey }, {});
  f.secrets.late = Infinity;
  await assert.rejects(full(), { reason: 'READY_TIMEOUT' });
  const { secretsFile: kept, secretsChange } = await f.record.read();
  assert.deepEqual([fileIn(kept), fileIn(secretsChange.from), fileIn(secretsChange.to)], [secretsFile, secretsFile, 'none']);
  // Sent again: the first form's start answers only now, when the second is there, and does not finish it.
  f.secrets.lag = 0;
  f.secrets.late = Infinity;
  await assert.rejects(full(), { reason: 'READY_TIMEOUT' });
  const { secretsChange: again } = await f.record.read();
  assert.deepEqual([again.from, f.secrets.old.use], [secretsChange.to, secretsChange.to]);
  assert.notEqual(again.to, again.from);
  // Its answer is lost, and it is not there: the form before it, also without a file, does not pass for it.
  f.secrets.lag = 0;
  f.loseSecrets();
  await assert.rejects(full(), /lost answer/);
  await assert.rejects(full(), { reason: 'SECRET_UNCLEAR' });
  await f.longAgo();
  await f.make().clearPending();
  assert.equal((await f.record.read()).secretsFile, again.to);
  await f.make().setSecret('SLACK_BOT_TOKEN', async () => 'two', { cfg: {} });
  await full();
  const record = await f.record.read();
  assert.deepEqual([fileIn(record.secretsFile), record.secretsChange], ['none', undefined]);
});

test('a change that was given up and still arrives is seen: every secret step refuses, and the next release puts the recorded file back', async (t) => {
  const f = await fixture(t);
  await f.make().create({ source: image('a'), keeper: false, env: { ARCHIL_REGION: 'aws-us-west-2' } });
  const app = f.services.get('svc-archie');
  const change = (value) => f.make().setSecret('SLACK_BOT_TOKEN', async () => value, { cfg: {} });
  await change('one');
  f.secrets.lose = ['late'];
  await assert.rejects(change('two'), { reason: 'SECRET_UNCLEAR' });
  await f.longAgo();
  await f.make().clearPending();
  const { secretsFile } = await change('three');
  f.secrets.arrives();
  assert.ok(!numberless(app.command).includes(`secrets:${secretsFile}`));
  await assert.rejects(change('four'), { reason: 'PENDING_OPERATION' });
  await assert.rejects(f.make().setSecrets({ ARCHIE_VAULT_KEY: f.secrets.vaultKey }, {}), { reason: 'PENDING_OPERATION' });
  await f.make().update({ source: image('b'), migrationPolicy: 'backward-compatible' });
  assert.ok(numberless(app.command).includes(`secrets:${secretsFile}`));
  await change('four');
});

test('status says when a change that was given up arrives after a newer one', async (t) => {
  const f = await fixture(t);
  await f.make().create({ source: image('a'), keeper: false, env: { ARCHIL_REGION: 'aws-us-west-2' } });
  const change = (value) => f.make().setSecret('SLACK_BOT_TOKEN', async () => value, { cfg: {} });
  const runsRecorded = async () => (await f.make().status()).runsRecorded;
  assert.equal(await runsRecorded(), true);
  f.secrets.lose = ['late'];
  await assert.rejects(change('one'), { reason: 'SECRET_UNCLEAR' });
  assert.equal(await runsRecorded(), true, 'an open change may be on either side');
  await f.longAgo();
  await f.make().clearPending();
  await change('two');
  assert.equal(await runsRecorded(), true);
  f.secrets.arrives();
  assert.equal(await runsRecorded(), false);
  await assert.rejects(change('three'), { reason: 'PENDING_OPERATION' });
});

test('a start command without the recorded refusal of the Discord key is not what the record says', async (t) => {
  const { f } = await keyless(t);
  const service = f.services.get('svc-archie');
  assert.match(service.command.at(-1), /^no-discord-key:/);
  assert.equal((await f.make().status()).runsRecorded, true);
  service.command = service.command.slice(0, -1);
  assert.equal((await f.make().status()).runsRecorded, false);
  const sent = f.updates.length;
  await assert.rejects(f.make().setSecret('SLACK_BOT_TOKEN', () => assert.fail('it asked'), { cfg: { releaseSettings: 'a'.repeat(64) } }), { reason: 'PENDING_OPERATION' });
  assert.equal(f.updates.length, sent);
});

test('clear-pending gives up no change that the service shows', async (t) => {
  const f = await fixture(t);
  await f.make().create({ source: image('a'), keeper: false, env: { ARCHIL_REGION: 'aws-us-west-2' } });
  f.failWrites((value) => value.secretsFile && !value.secretsChange);
  await assert.rejects(f.make().setSecret('SLACK_BOT_TOKEN', async () => 'one', { cfg: {} }), /record write/);
  f.failWrites(undefined);
  await f.longAgo();
  await assert.rejects(f.make().clearPending(), { reason: 'PENDING_SLOT' });
  assert.ok((await f.record.read()).secretsChange);
});

test('the Discord key goes in with a secrets file in use, also when the answer is lost, and nothing is held when nothing was sent', async (t) => {
  const { f, check, enter } = await keyless(t);
  const { secretsFile } = await f.make().setSecret('SLACK_BOT_TOKEN', async () => 'one', { cfg: { releaseSettings: 'a'.repeat(64) } });
  await check();
  f.pass.duringPreparation = () => { delete f.pass.duringPreparation; f.pass.starts++; }; // another start: refused right before it is sent
  await assert.rejects(enter(), { reason: 'ISOLATION_PASS' });
  let record = await f.record.read();
  assert.deepEqual([fileIn(record.secretsFile), record.secretsChange, f.secretsSent.length], [secretsFile, undefined, 0]);
  await check();
  f.loseSecrets();
  await assert.rejects(enter(), /lost answer/);
  await check();
  await assert.rejects(enter(), { reason: 'SECRET_UNCLEAR' });
  await f.longAgo();
  await f.make().clearPending();
  assert.equal((await enter()).discordKey, 'set');
  record = await f.record.read();
  assert.deepEqual([fileIn(record.secretsFile), record.secretsChange], ['none', undefined]);
});

test('secret counts only what a start says about its own file: a new start with another file is waited out, and is no base for a change', async (t) => {
  const f = await fixture(t);
  await f.make().create({ source: image('a'), keeper: false, env: { ARCHIL_REGION: 'aws-us-west-2' } });
  const other = { use: undefined };
  f.secrets.broken = (file) => { if (file) { f.secrets.old = other; f.secrets.lag = 2; } return false; };
  const waits = f.pass.waits;
  await f.make().setSecret('SLACK_BOT_TOKEN', async () => 'one', { cfg: {} });
  assert.equal(f.pass.waits - waits, 10_000);
  Object.assign(f.secrets, { old: other, lag: 1 });
  await assert.rejects(f.make().setSecret('SLACK_BOT_TOKEN', () => assert.fail('it asked'), { cfg: {} }), { reason: 'PENDING_OPERATION' });
});
