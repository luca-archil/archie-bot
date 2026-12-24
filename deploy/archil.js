// Operator-side deployment. All resource calls are supplied by the caller.
import { open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { PRE_LOADER_HOST_IMAGES, REHEARSED_FAILURES, fallbackLogins, keyHeld, requireDiscordKeyStep, requireKeyRemoval, peopleLaunch, requirePeopleFloor, requirePeopleKept, requirePeopleSettled, requirePeopleStep, requireReadsFloor, RELEASE_1_RETURN, requireRelease1Return, requireSecretStep, requireSecretsSettled, returnWrittenAt, separateUsersEnv, takesSwitchBack } from './archil-plan.js';
import { describeFailure, HostingRefusal, refusal } from './hosting-reason.js';
import { checkImageFloor } from './image-label.js';
import { archiveName, checkVaultSealedWith } from './archil-maintenance.js';
import { expireReleaseBackups } from './release-backups.js';
import { scrubbedTail } from './log-scan.js';
import { DISK_OWNER } from './disk-files.js';
import { BACKUP_TIME } from './own-backup.js';
import { BACKUPS_FOLDER, preMigrationFailedKey, preMigrationFolder, preMigrationMarkerKey } from './pre-migration-backup.js';
import { HEALTH_WINDOW_MS, readIsolation, readOwnBackup, readSecretsState } from './health-check.js';
import { addSecret, fingerprintOf, secretsFileName, secretsUse, usedFile } from './secrets-file.js';
import { FACTS_PATTERN } from './pg-tls-facts.js';
import { createSwitchLogins } from './switch-logins.js';


const dataPath = '/mnt/archil';

export function deploymentRecord(file) {
  return {
    async read() {
      try { return JSON.parse(await readFile(file, 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
    },
    async write(value) {
      const pending = `${file}.${randomUUID()}.pending`;
      const handle = await open(pending, 'wx', 0o600);
      try {
        try { await handle.writeFile(JSON.stringify(value, null, 2) + '\n'); await handle.sync(); }
        finally { await handle.close(); }
        const directory = await open(dirname(file), 'r');
        try { await rename(pending, file); await directory.sync(); }
        finally { await directory.close(); }
      } finally { await unlink(pending).catch(() => {}); }
    },
  };
}

const endpoint = ({ hostname }) => {
  if (typeof hostname !== 'string' || !/^[a-z0-9.-]+$/i.test(hostname)) throw new Error('Service did not return a hostname');
  return `https://${hostname}`;
};
/** A release's pre-migration marker must be this release's, and name a dump whenever migrations were pending. */
/** The start's marker says so only in an image that serves with a database login per program or not at all (release.js). */
function saysProgramLogins(bytes) {
  try { return JSON.parse(Buffer.from(bytes).toString('utf8')).logins === 'program'; } catch { return false; }
}

export function checkPreMigrationMarker(bytes, release, settings) {
  const marker = JSON.parse(Buffer.from(bytes).toString('utf8'));
  if (marker?.release !== release || !Array.isArray(marker.pending)) throw new Error('Pre-migration marker is not this release\'s');
  if (marker.pending.length && !(marker.dump === true && Number.isInteger(marker.dumpBytes) && marker.dumpBytes > 0)) {
    throw Object.assign(new Error('Migrations were pending without a pre-migration backup'), { code: 'MARKER_NO_DUMP' });
  }
  // The file the started image read must be the one the plan showed (its hash), not another valid one baked into the image.
  if (settings !== undefined && marker.settings !== settings) throw Object.assign(new Error('The image read another release settings file'), { code: 'MARKER_SETTINGS' });
  return marker;
}

const KEPT_SETTLED = 4;
/**
 * The recorded backups with the ones of the update just accepted: the marker's, and the one the launcher vouches for (digests; own-backup.js).
 * Only one whose copy was seen whole (settled) is ever forgotten. A lost one stays, and copy-backups reports it every time.
 */
export function expectedBackups({ ownBackups = [] }, release, marker, taken) {
  const now = [...(taken ? [{ release, ...taken }] : []),
    ...(marker.dump === true && marker.createdAt !== taken?.createdAt ? [{ release, createdAt: BACKUP_TIME.test(marker.createdAt) ? marker.createdAt : null }] : [])];
  const same = (one) => (other) => other.release === one.release && other.createdAt === one.createdAt;
  // The same backup again, without the launcher's word this time (it took none now), keeps the digests that were recorded.
  const all = [...ownBackups.filter((old) => !now.some(same(old))), ...now.map((one) => ({ ...ownBackups.find(same(one)), ...one }))];
  const forgotten = new Set(all.filter(({ settled }) => settled).slice(0, -KEPT_SETTLED));
  return all.filter((one) => !forgotten.has(one));
}

const safeTime = (at) => typeof at === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(at) ? at : null;
export const revision = (id, phase) => createHash('sha256').update(id).update(':').update(phase).digest('hex');
// attempt: only for the image of a first switch to a database login per program, for as long as that image is the recorded one.
// keyless: only for an image step that must find no Discord key, for as long as its image is the recorded one and the key's step was not
// started. Every start with it stops before it touches anything if the key is there (release.js).
// people: only once the list of people is recorded, and then on every start (archil-plan.js peopleLaunch).
// secrets: the secrets file it uses, or none, and the write that says so (secrets-file.js secretsUse).
const command = (entry, build, { attempt, people, secrets, keyless } = {}) => ['node', 'deploy/release.js', entry, build,
  ...(attempt === undefined ? [] : [attempt]), ...(people === undefined ? [] : [people]), ...(secrets === undefined ? [] : [`secrets:${secrets}`]), ...(keyless === undefined ? [] : [`no-discord-key:${keyless}`])];
const recordedLaunch = (value) => ({ attempt: value.launchAttempt, people: peopleLaunch(value), secrets: value.secretsFile, keyless: value.keylessLaunch });
// A release needs no word on a file that is not used; it leaves that behind, so an image that does not know the file can be chosen again.
const carriedSecrets = (value) => (usedFile(value.secretsFile) ? value.secretsFile : undefined);
// An unfinished change of the secrets file: the service may have the one or the other.
// The change that switches the list of people on (switchPeople) starts from a command that does not name the list yet: unlisted.
const possibleStarts = ({ secretsFile, secretsChange: change }) => (change
  ? [{ secrets: change.to ?? undefined }, { secrets: change.from ?? undefined, unlisted: change.people === true }] : [{ secrets: secretsFile }]);
// A write that Archil never answered, and the service does not show, is not given up before this, even when asked. A request ends after 30 s.
const SECRETS_CHANGE_WAIT_MS = 15 * 60_000;
// Nothing listens on this port: a rehearsed clean-up fails the way an unreachable database does (rehearseFailure: cleanup-unreachable).
const UNREACHABLE = 'postgresql://nobody@127.0.0.1:1/none';
const imageRef = (source) => {
  if (typeof source !== 'string' || !/^[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}$/i.test(source)) {
    throw new Error('Use an OCI image reference pinned by digest');
  }
  return source;
};

// A picture that does not exist: web looks it up in the database and answers 404, with no sign-in (apps/web/src/server.js). Its answer
// does not matter here: the session it opens does (switch-logins.js confirm).
const readsDatabase = (origin) => fetch(`${origin}/avatar/${randomBytes(16).toString('hex')}.png`, { redirect: 'error', signal: AbortSignal.timeout(10_000) }).then((res) => res.body?.cancel(), () => {});

export function createArchilDeployment({ resources, record, maintenance, checkHealth, region, checkFloor = checkImageFloor, logins = createSwitchLogins(), wakeWeb = readsDatabase, hold = async () => {},
  readPass = readIsolation, readSecrets = readSecretsState, readBackup = readOwnBackup, keyWait = { windowMs: HEALTH_WINDOW_MS, sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }), now: () => performance.now() } }) {
  async function state() {
    const value = await record.read();
    if (value.region && value.region !== region) throw new Error('Deployment record belongs to a different region');
    if (value.pending) {
      const slot = value.pending;
      if (!['image', 'replacementImage'].includes(slot) || !value.entries?.[slot]) {
        throw new Error(`Resolve the recorded incomplete ${slot} operation before continuing`);
      }
      value[slot] = await resources.resumeImage(slot);
      delete value.pending;
      await record.write(value);
    }
    return { ...value, region };
  }

  async function allocate(value, key, create) {
    if (value[key]) return value[key];
    await record.write({ ...value, pending: key });
    // A failed or ambiguous create leaves the pending marker. A subsequent
    // invocation must never guess whether the provider made a resource.
    const id = await create();
    if (typeof id !== 'string' || !id) throw new Error(`No ID returned for ${key}`);
    value[key] = id;
    delete value.pendingIdentity;
    await record.write(value);
    return id;
  }

  const getDisk = (value, key) => resources.getDisk(key, value[key]);
  const getDatabase = (value, key = 'database') => resources.getDatabase(key, value[key]);
  const getService = (value, key) => resources.getService(key, value[key]);
  const newDisk = async (key) => (await resources.createDisk(key, { ...DISK_OWNER, mode: 0o700 })).id;
  const newDatabase = async (key) => (await resources.createDatabase(key)).id;
  async function ready(value, key, image, entry, phase, launch = {}, { stopped, heard, windowMs } = {}) {
    const build = revision(image, phase);
    const service = await getService(value, key);
    if (service.imageId !== image || service.command?.join(' ') !== command(entry, build, launch).join(' ')
      || !await checkHealth(endpoint(service), build, { keyless: launch.keyless, people: launch.people, stopped, heard, ...(windowMs ? { windowMs } : {}) })) {
      throw new Error('Expected revision did not become healthy');
    }
    return endpoint(service);
  }
  async function create({ mode, separateUsers, source, registryAuth, env = {}, keeper = false, releaseRevision, releaseSettings }) {
    const pinned = imageRef(source);
    const value = await state();
    await resources.preflight();
    if (value.source && value.source !== pinned) {
      if (value.app || value.keeper || value.replacementImage) throw new Error('Use update to change the installed image');
      // Nothing runs the recorded image yet: it stays recorded as retained, and the confirmed source is imported.
      if (value.image) resources.retireUnusedImage();
      delete value.image;
    }
    value.source = pinned;
    if (value.keeperDisk && !keeper) throw new Error('Resume creation with the recorded keeper');
    await allocate(value, 'data', () => newDisk('data'));
    await getDisk(value, 'data');
    await allocate(value, 'backups', () => newDisk('backups'));
    await getDisk(value, 'backups');
    await allocate(value, 'database', () => newDatabase('database'));
    const database = await getDatabase(value);
    await allocate(value, 'image', async () => (await resources.buildImage('image', { source: pinned, registryAuth })).imageId);
    const baseEnv = {
      DATABASE_URL: database.connectionString,
      ARCHIE_VAULT_FILE: `${dataPath}/keys.json`,
      // Not in a practice run: live's environment does not have the name, and one that had it hid that (isolate.js discordFile).
      ...(mode === 'test' ? {} : { ARCHIE_DISCORD_FILE: `${dataPath}/discord-keys.json` }),
      ...separateUsersEnv({ mode, separateUsers }), // each program as its own user; own Discord apps stay off without it
      ARCHIE_LOG_DIR: `${dataPath}/logs`,
      // The mode's marker from the first start, before the final environment arrives (a rehearsal's image may have a release file).
      ...(env.ARCHIE_SETTINGS === 'env' ? { ARCHIE_SETTINGS: 'env' } : {}),
    };
    // No ARCHIE_BACKUP_DIR: without a second-disk mount the service has no independent place for archives, so it
    // keeps its backups on its own disk, and the operator copies them to the backups disk (copyBackups), which restore reads.
    // No database connection from here: the service migrates its own database when it starts (deploy/release.js).
    const service = { imageId: value.image, port: 8080, authMode: 'public', stopSignal: 'SIGTERM', stopTimeoutSeconds: 30 };
    await allocate(value, 'app', async () => (await resources.installService('app', {
      // No mounts field: Archil documents only the default, the owning data disk at /mnt/archil.
      ...service, command: command('start', revision(value.image, 'initial')), env: baseEnv,
    })).id);
    const app = await getService(value, 'app');
    const origin = endpoint(app);
    let keeperOrigin;
    if (keeper) {
      await allocate(value, 'keeperDisk', () => newDisk('keeperDisk'));
      await allocate(value, 'keeper', async () => (await resources.installService('keeper', {
        ...service, command: command('keeper', revision(value.image, 'keeper')), env: { ARCHIE_HEALTH_URL: `${origin}/healthz` },
      })).id);
      keeperOrigin = value.configured ? endpoint(await getService(value, 'keeper'))
        : await ready(value, 'keeper', value.image, 'keeper', 'keeper');
    }
    if (!value.configured) {
      await resources.updateApp({ command: command('start', revision(value.image, 'app')), env: {
        ...env, ...baseEnv, ARCHIE_WEB_URL: origin, ...(keeperOrigin ? { ARCHIE_KEEPER_URL: keeperOrigin } : {}),
        ARCHIE_WATCH_PEOPLE: '',
      } });
      await ready(value, 'app', value.image, 'start', 'app');
      value.configured = true;
      // The image's own word for it, as in update. Without it the record says nothing, and an update's plan calls the image one from before.
      const marker = await (await getDisk(value, 'data')).getObject(preMigrationMarkerKey(revision(value.image, 'app'))).catch((error) => { if (error?.status === 404) return null; throw error; });
      if (marker && saysProgramLogins(marker)) value.programLogins = value.image;
      if (releaseRevision !== undefined) { value.settingsRevision = releaseRevision; value.settingsDigest = releaseSettings; }
      // The service's environment is not read back from the platform: the record says whether it was made with the rehearsal marker.
      if (env.ARCHIE_SETTINGS === 'env') value.rehearsalMarker = true;
      await record.write(value);
    }
    return { origin, keeperOrigin };
  }

  // Earlier attempts that this sealed record says were ended: a role of theirs that would not drop may still be there (switch-logins.js).
  const settledIn = (value) => (value.endedSwitches ?? []).map(({ attempt }) => attempt);
  // Ends the logins of the recorded switch over the operator's own admin connection. Never throws: the old image comes back either way.
  async function endLogins(value, databaseUrl) {
    const { attempt, place } = value.loginSwitch;
    const about = { deployment: value.deployment, database: value.database, image: value.image, attempt };
    try {
      const { ended } = await logins.end({ databaseUrl: databaseUrl ?? (await getDatabase(value)).connectionString, place, attempt, settled: settledIn(value) });
      return { complete: true, ended, ...about };
    } catch (error) {
      return { complete: false, reason: /^[A-Z][A-Z0-9_]{1,40}$/.test(String(error?.code ?? error?.reason)) ? error.code ?? error.reason : 'ERROR', ...about };
    }
  }
  // Closed for good: the attempt leaves the record's open work and stays as evidence.
  function closeSwitch(value, { ended, lateStart }) {
    const { attempt, step, rehearsal } = value.loginSwitch;
    delete value.loginSwitch;
    value.endedSwitches = [...(value.endedSwitches ?? []), { attempt, step, ...(rehearsal ? { rehearsal } : {}), ended, ...(lateStart ? { lateStart } : {}), at: new Date().toISOString() }];
  }
  /** Finishes the clean-up an earlier failed switch could not confirm. Its old image already runs. */
  async function settleSwitch(value) {
    const fallback = await endLogins(value);
    if (!fallback.complete) throw Object.assign(new HostingRefusal('FALLBACK_INCOMPLETE', {}, 'The logins of an earlier failed switch are not confirmed ended'), { fallback });
    closeSwitch(value, fallback);
    await record.write(value);
    return fallback;
  }

  // Whether the update's recorded launch wrote to the day log that it found the Discord key and stopped (release.js). For the wait and the
  // reason only: programs' output goes to that log too, so it never lets anything start.
  async function foundKey(value) {
    const data = await getDisk(value, 'data');
    const days = [0, 1].map((ago) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10));
    const logs = await Promise.all(days.map((day) => optional(data, `logs/${day}.log`)));
    return logs.some((log) => log && Buffer.from(log).includes(`(DISCORD_KEY_PRESENT ${value.replacementLaunch})`));
  }
  // The launcher of exactly the recorded launch answered on the service's own address that it has no key. Recorded at once.
  const heardAbsent = (value) => async () => {
    if (!keyHeld(value)) return;
    value.keyAbsence = 'absent';
    try { await record.write(value); } catch (error) { value.keyAbsence = 'unknown'; throw error; }
  };

  // A failed update: the recorded image starts again. Before a login per program was ever recorded that image does not know the new
  // logins, so the operator ends them first (switch-logins.js). Whatever comes of that, and of recording it, the old image comes back.
  // loginSwitch.state says how far it got: open, ending, ended. Whatever it says, the next update takes an unfinished switch back from here.
  // unreachable: only the run that rehearses it; a later run really ends the logins.
  async function fallBack(value, origin, failure, { unreachable = false } = {}) {
    let fallback;
    const seal = () => record.write(value).then(() => true, () => false);
    // The image before would take a Discord key that is in the environment (Red Team, Dec 23). It starts only once this update's own launch
    // has said that there is none; it is asked once more here. Until then nothing is started or ended: archie may be down, and the way on
    // is a signed step.
    if (keyHeld(value)) {
      if (value.replacementLaunch) {
        await ready(value, 'app', value.replacementImage, 'start', 'app', { attempt: value.loginSwitch?.attempt, people: peopleLaunch(value), secrets: carriedSecrets(value), keyless: value.replacementLaunch },
          { heard: heardAbsent(value), stopped: async () => !keyHeld(value), windowMs: 20_000 }).catch(() => {});
      }
      if (keyHeld(value)) {
        const found = value.replacementLaunch !== undefined && await foundKey(value).catch(() => false);
        throw new HostingRefusal(found ? 'DISCORD_KEY_PRESENT' : 'DISCORD_KEY_UNKNOWN', { cause: failure }, 'Update failed; the old image was not started, as the Discord key may be there');
      }
    }
    if (value.loginSwitch) {
      value.loginSwitch = { ...value.loginSwitch, state: 'ending', step: failure.reason };
      await seal();
      fallback = await endLogins(value, unreachable ? UNREACHABLE : undefined);
      if (fallback.complete) {
        value.loginSwitch = { ...value.loginSwitch, state: 'ended' };
        if (!await seal()) {
          value.loginSwitch = { ...value.loginSwitch, state: 'ending' };
          fallback = { ...fallback, complete: false, reason: 'RECORD_WRITE' };
        }
      }
      failure.fallback = fallback;
    }
    try {
      await resources.updateApp({ imageId: value.image, command: command('start', revision(value.image, 'app'), recordedLaunch(value)) });
      if (await ready(value, 'app', value.image, 'start', 'app', recordedLaunch(value)) !== origin) throw new Error('Rollback service address changed');
    } catch (error) { throw fallback && error && typeof error === 'object' ? Object.assign(error, { fallback: { ...fallback, restored: false } }) : error; }
    if (fallback) fallback.restored = true;
    if (fallback?.complete && value.loginSwitch.rehearsal === 'after-ready') {
      // The old image serves again. A start of the ended attempt that comes only now must be refused and leave no login.
      const { attempt, place } = value.loginSwitch;
      fallback.lateStart = await (async () => logins.lateStart({ databaseUrl: (await getDatabase(value)).connectionString, place, attempt, settled: settledIn(value) }))().then(() => 'refused', () => 'NOT-PROVEN');
      // It may have made logins: the attempt stays open work, to be ended again.
      if (fallback.lateStart !== 'refused') {
        Object.assign(fallback, { complete: false, reason: 'LATE_START' });
        value.loginSwitch = { ...value.loginSwitch, state: 'ending' };
      }
    }
    if (fallback?.complete) closeSwitch(value, fallback);
    resources.finishImage(false);
    delete value.replacementImage;
    delete value.replacementSource;
    delete value.replacementLaunch;
    delete value.keyAbsence;
    if (!await seal()) {
      if (fallback) Object.assign(fallback, fallback.complete ? { complete: false, reason: 'RECORD_WRITE' } : {});
      else throw new Error('The old image was restored, but the record could not be written');
    }
    throw failure;
  }

  async function update({ mode, source, registryAuth, migrationPolicy, releaseRevision, releaseSettings, rehearseFailure, people }) {
    const pinned = imageRef(source);
    const value = await state();
    if (!value.configured) throw new Error('Finish creating the service before updating');
    requireSecretsSettled(value);
    // The release file's revision only goes up (an older file could bring back a setting a newer one turned off), and once a
    // release with the settings loader is recorded, an automatic rollback must never restore an image from before it. Both are
    // checked before anything changes, not after a failed readiness. (The first loader release rolls back to today's image: nothing
    // has been revoked yet, no revision is recorded.)
    if (releaseRevision !== undefined && value.settingsRevision !== undefined) {
      if (releaseRevision < value.settingsRevision) throw new HostingRefusal('RELEASE_SETTINGS_OLD');
      // The same revision is a code-only release: it must carry the very same file, not another one at the same number.
      if (releaseRevision === value.settingsRevision && releaseSettings !== value.settingsDigest) throw new HostingRefusal('RELEASE_SETTINGS_CHANGED');
      if (PRE_LOADER_HOST_IMAGES.includes(String(value.source).slice(-64))) throw new HostingRefusal('ROLLBACK_FLOOR');
    }
    fallbackLogins(value); // refuses when the image a failed update would restore is below the floor
    requireReadsFloor(value); // the same
    requirePeopleFloor(value); // the same
    requirePeopleKept(value, people); // from the whole settings: env has no name of the release file
    const first = value.programLogins === undefined;
    if (rehearseFailure !== undefined && !(first && mode === 'test' && REHEARSED_FAILURES.includes(rehearseFailure))) throw new HostingRefusal('REHEARSAL');
    await resources.preflight({ checkNames: false });
    if (value.loginSwitch && !value.replacementImage) await settleSwitch(value);
    if (pinned === value.source && !value.replacementImage) return;
    if (migrationPolicy !== 'backward-compatible') throw new Error('Image rollback requires backward-compatible migrations');
    if (value.replacementSource && pinned !== value.replacementSource) throw new Error('Finish the recorded update before selecting another image');
    // A first switch that an earlier run left unfinished is never carried on, however far it got: that run may have been about to reject
    // the image (or rehearsing that), without having been able to write it down. It is taken back, whatever the database answers.
    if (takesSwitchBack(value)) {
      const running = await getService(value, 'app');
      if (running.imageId !== value.image && running.imageId !== value.replacementImage) throw new Error('Running image does not match deployment record');
      return fallBack(value, endpoint(running), new HostingRefusal(value.loginSwitch.step ?? 'SWITCH_INTERRUPTED', {}, 'Update failed and the old image was restored'));
    }
    // Without a release file the image would be started and accepted without the word on the key that this record still waits for.
    if (releaseRevision === undefined && keyHeld(value)) throw new HostingRefusal('DISCORD_KEY_UNKNOWN', {}, 'Finish the update with its release file');
    // No image without a login per program, marked with its attempt, or whose gateway reads more than the named columns may run, not even
    // until its marker is read: asked of the registry before the image is imported, in a rehearsal without a release file too.
    await checkFloor(pinned, { secretsFile: carriedSecrets(value) !== undefined, people: value.peopleList !== undefined });
    const data = await getDisk(value, 'data');
    // Own apps' tokens on the disk mean that the key was there before its own step ever ran: nobody accounted for them. Before any write.
    if (releaseRevision !== undefined && value.discordKey === undefined && await optional(data, 'discord-keys.json')) throw new HostingRefusal('DISCORD_KEYS_FILE');
    // The same of the database: rows of an own app would be opened, sent for or cleaned up by a release that is accepted as having none.
    if (releaseRevision !== undefined && value.discordKey === undefined) {
      let stored;
      try { stored = await logins.ownApps({ databaseUrl: (await getDatabase(value)).connectionString }); } catch (error) {
        throw new HostingRefusal('DB_CONNECT', { cause: error }, 'The database must show that it holds no own Discord app');
      }
      if (stored) throw new HostingRefusal('OWN_APP_ROWS');
    }
    const app = await getService(value, 'app');
    const origin = endpoint(app);
    if (app.imageId !== value.image && app.imageId !== value.replacementImage) {
      throw new Error('Running image does not match deployment record');
    }
    // A test service made before the rehearsal marker would start this image with no marker, and a release file inside the image
    // would win. Refuse before the image is imported: the record must say the service was made with the marker (the platform read does not return its environment).
    if (releaseRevision === undefined && !value.replacementImage && value.rehearsalMarker !== true) {
      throw new HostingRefusal('RELEASE_SETTINGS', {}, 'This test service has no rehearsal marker; recreate it before updating');
    }
    // The first switch: if it fails, the operator must be able to end its logins, so it must reach the database before anything changes.
    let place;
    if (first) {
      if (app.imageId !== value.image) throw new HostingRefusal('PENDING_OPERATION', {}, 'The running image was started for no recorded attempt');
      const databaseUrl = (await getDatabase(value)).connectionString;
      try { place = await logins.inspect({ databaseUrl, settled: settledIn(value) }); } catch (error) {
        throw new HostingRefusal({ LOGINS_UNCLEAR: 'LOGINS_UNCLEAR', DATABASE_CHANGED: 'DATABASE_CHECK' }[error?.code] ?? 'DB_CONNECT', { cause: error }, 'The first switch needs the database before anything changes');
      }
    }
    if (!value.replacementImage) {
      value.replacementSource = pinned;
      await allocate(value, 'replacementImage', async () => (await resources.buildImage('replacementImage', { source: pinned, registryAuth })).imageId);
    }
    // The attempt is recorded before the image starts, so whatever it makes can be told apart and ended.
    if (first) {
      value.loginSwitch = { attempt: randomBytes(16).toString('hex'), place, state: 'open', ...(rehearseFailure ? { rehearsal: rehearseFailure } : {}) };
    }
    const attempt = value.loginSwitch?.attempt;
    // Own Discord apps open with ARCHIE_DISCORD_KEY, so it goes in by its own signed step, only after a release is accepted without it.
    // Archil's reads don't return a service's environment, so the image is started in a way that refuses the key and says, in the answer that
    // shows it healthy, that this very launch has none. Once the key's step was started, it may be there.
    const wantsNoKey = releaseRevision !== undefined && value.discordKey === undefined;
    // An image that was itself accepted this way refuses the key when it starts again. Any other would take it, so from this write, before
    // the new image is started, a failed update may not go back to it until this launch says that there is no key (fallBack). One write with
    // the login attempt, so that no later run finds one without the other. Every run is a launch of its own: an earlier one's answer is not its.
    if (wantsNoKey) {
      value.replacementLaunch = randomBytes(16).toString('hex');
      if (value.keylessLaunch === undefined) value.keyAbsence = 'unknown';
    }
    if (first || wantsNoKey) await record.write(value);
    const launch = { attempt, people: peopleLaunch(value), secrets: carriedSecrets(value), keyless: wantsNoKey ? value.replacementLaunch : undefined };
    const start = command('start', revision(value.replacementImage, 'app'), launch);
    // The new image backs up and migrates its own database when it starts (pre-migration-backup.js, migrate-on-start.js). Here we
    // only read the backup's marker on the data disk; its copy comes after the release is recorded. The operator's own connection is for a first switch's logins only.
    // Each step names itself, so a rollback says where the update stopped; the step code is all the CLI prints.
    let step = 'UPDATE_APP';
    let failure;
    let accepted;
    try {
      if (app.imageId !== value.replacementImage || app.command?.join(' ') !== start.join(' ')) await resources.updateApp({ imageId: value.replacementImage, command: start });
      step = 'READY_TIMEOUT';
      // A start that found the key says so in the day log, with this launch's id. That line can only end the wait, never accept or start anything.
      const stopped = wantsNoKey ? async () => {
        if (value.keyAbsence === 'absent' || !await foundKey(value).catch(() => false)) return false;
        step = 'DISCORD_KEY_PRESENT';
        return true;
      } : undefined;
      const address = await ready(value, 'app', value.replacementImage, 'start', 'app', launch, { stopped, heard: wantsNoKey ? heardAbsent(value) : undefined });
      step = 'ADDRESS';
      if (address !== origin) throw new Error('Service address changed');
      step = 'MARKER_MISSING';
      const marker = await data.getObject(preMigrationMarkerKey(revision(value.replacementImage, 'app')));
      step = 'MARKER_INVALID';
      accepted = checkPreMigrationMarker(marker, revision(value.replacementImage, 'app'), releaseRevision === undefined ? undefined : releaseSettings);
      step = 'LOGINS_MISSING';
      if (!saysProgramLogins(marker)) throw new Error('The image does not give each program its own database login');
      let confirmed;
      if (first) {
        step = 'LOGINS_UNUSED';
        confirmed = await logins.confirm({ databaseUrl: (await getDatabase(value)).connectionString, place: value.loginSwitch.place, attempt, settled: settledIn(value), wake: () => wakeWeb(origin) });
      }
      if (rehearseFailure !== undefined) {
        // Test only: the candidate is healthy and serving. Whoever rehearses captures it, and then it is always rejected.
        step = 'REHEARSED_FAILURE';
        await hold({ attempt, sessions: confirmed?.sessions });
        throw new Error('Rejected as the rehearsal asked');
      }
    } catch (error) {
      if (step === 'LOGINS_UNUSED' && error?.code === 'LOGINS_MISSING') step = 'LOGINS_MISSING';
      if (step === 'MARKER_INVALID' && error?.code === 'MARKER_NO_DUMP') step = 'MARKER_NO_DUMP';
      if (step === 'MARKER_INVALID' && error?.code === 'MARKER_SETTINGS') step = 'SETTINGS_MISMATCH';
      failure = new HostingRefusal(step, { cause: error }, 'Update failed and the old image was restored');
    }
    if (failure) return fallBack(value, origin, failure, { unreachable: rehearseFailure === 'cleanup-unreachable' });
    // Which backups the copy below must find, and the launcher's word on the one its start took. In the record, for a later copy-backups too.
    const ownBackups = expectedBackups(value, revision(value.replacementImage, 'app'), accepted, await readBackup(origin, revision(value.replacementImage, 'app'), { sleep: keyWait.sleep }).catch(() => undefined));
    if (ownBackups.length) value.ownBackups = ownBackups;
    value.source = pinned;
    value.image = value.replacementImage;
    value.programLogins = value.image;
    if (value.peopleList) value.peopleList = { ...value.peopleList, image: value.image }; // the floor goes along, by its own label
    value.namedReads = value.image; // by its label, read above: from this write on no image before the named reads starts again
    // Recorded in the same write as the image: from here on a failed update goes back to this one, and the key's step may follow.
    if (wantsNoKey) value.withoutDiscordKey = value.image; else delete value.withoutDiscordKey;
    if (wantsNoKey) value.keylessLaunch = launch.keyless; else delete value.keylessLaunch;
    delete value.replacementLaunch;
    delete value.keyAbsence;
    // A restart of this image keeps its command, so the attempt stays with it until another image is recorded.
    if (first) value.launchAttempt = attempt; else delete value.launchAttempt;
    if (launch.secrets === undefined) delete value.secretsFile;
    delete value.loginSwitch;
    if (releaseRevision !== undefined) { value.settingsRevision = releaseRevision; value.settingsDigest = releaseSettings; }
    resources.finishImage(true);
    delete value.replacementImage;
    delete value.replacementSource;
    await record.write(value);
    // Last, with the release accepted and recorded: a copy that fails takes nothing back, but the answer says so.
    const copies = await copyOwnBackups(value, [revision(value.image, 'app')]);
    return copies.notCopied.length ? copies : { ...copies, ...await expireBackups(value) };
  }

  /** The last step of an update: old backups go (release-backups.js). What fails takes nothing back; the next update tries again. */
  async function expireBackups(value) {
    try {
      const { deleted, problems } = await expireReleaseBackups({ resources, maintenance, state: value, now: Date.now(),
        from: await resources.getOwnBackups(value.data), backups: await getDisk(value, 'backups'), liveFolder: preMigrationFolder(revision(value.image, 'app')),
        // Written down before a copy goes, so that copy-backups never calls it lost; the entry itself goes once the copy is seen gone.
        async marking(names) {
          value.ownBackups = (value.ownBackups ?? []).map((one) => (one.settled && names.includes(archiveName(one.createdAt)) ? { ...one, expiring: true } : one));
          await record.write(value);
        },
        async reconcile(there) {
          value.ownBackups = (value.ownBackups ?? []).filter((one) => !one.expiring || there.has(archiveName(one.createdAt))).map(({ expiring: _, ...one }) => one);
          await record.write(value);
        } });
      return { deleted, notDeleted: problems.map(describeFailure) };
    } catch (error) { return { deleted: { data: [], backups: [] }, notDeleted: [describeFailure(refusal('BACKUP_EXPIRE', error))] }; }
  }

  /**
   * Copies the backups that the starts of these images took of the database, from the data disk to the backups disk, sealed. Deletes
   * nothing and writes nothing on the data disk. One that fails does not keep the others from being copied. One that an update recorded and
   * that is neither on the data disk nor, whole, on the backups disk counts as not copied: it is lost, not "nothing to back up".
   */
  async function copyOwnBackups(value, releases) {
    const result = { copied: [], alreadyThere: [], notCopied: [] };
    let settledNow = false;
    const failed = (where, error) => result.notCopied.push({ ...where, reason: describeFailure(refusal('BACKUP_COPY', error)) });
    let from;
    let backups;
    try {
      from = await resources.getOwnBackups(value.data);
      backups = await getDisk(value, 'backups');
    } catch (error) { failed({}, error); return result; }
    for (const release of new Set(releases)) {
      const expected = (value.ownBackups ?? []).filter((one) => one.release === release);
      const found = new Set();
      const add = (where, { copied, backup, createdAt, restorable }) => {
        found.add(createdAt);
        result[copied ? 'copied' : 'alreadyThere'].push({ ...where, backup, restorable });
        for (const one of expected) if (one.createdAt === createdAt && !one.settled) one.settled = settledNow = true;
      };
      for (const folder of ['', '/retry'].map((part) => `${BACKUPS_FOLDER}/${preMigrationFolder(release)}${part}`)) {
        try {
          const copy = await maintenance.copyBackup({ from, backups, folder, release, expected });
          if (copy) add({ folder }, copy);
        } catch (error) { failed({ folder }, error); }
      }
      for (const one of expected.filter(({ createdAt }) => !found.has(createdAt))) {
        try { add({}, await maintenance.checkCopy({ backups, expected: one })); } catch (error) { if (!(one.expiring && error?.status === 404)) failed({ takenAt: one.createdAt }, error); }
      }
    }
    // Not written down, it is only looked at again next time: no reason to fail what was done.
    if (settledNow) await record.write(value).catch(() => {});
    return result;
  }

  /** The same for every image in the record: also after an update that failed, or for backups from before updates copied them. */
  async function copyBackups() {
    const value = await state();
    await resources.preflight({ checkNames: false });
    return copyOwnBackups(value, [...resources.recordedImages().map(({ id }) => revision(id, 'app')), ...(value.ownBackups ?? []).map(({ release }) => release)]);
  }

  /**
   * Switches the list of people on: the accepted image starts again and goes by the list in the database.
   * Written down before that start is sent, and never taken back once it is (Red Team, Dec 23): the start may already have changed the list
   * when its answer is lost. So nothing falls back here. The start has a number of its own and stays recorded as an open change until the
   * service shows it, as for a secret (switchSecrets): sent twice, or followed by another write, a late one would put back what was before.
   * Run again, it sends nothing if that start is there or may still arrive.
   */
  async function switchPeople({ source, releaseSettings, peopleOwner, env }) {
    const value = await state();
    requireSecretsSettled(value, 'people');
    const target = requirePeopleStep(value, { source: imageRef(source), releaseSettings, peopleOwner, env });
    await checkFloor(value.source, { people: true, secretsFile: true }); // the start's number is the secrets file's
    await resources.preflight({ checkNames: false });
    const app = await getService(value, 'app');
    const origin = endpoint(app);
    const { secretsChange: change } = value;
    const use = change ? change.to : value.secretsFile;
    const failed = (cause) => new HostingRefusal('READY_TIMEOUT', { cause }, 'The start that goes by the list did not become healthy');
    if (value.peopleList && runsWith(app, value, use)) {
      if (change) await closeSecretsChange(value, use); // it arrived, so it can't arrive later
      try { await (change ? startOf(value, origin, use) : ready(value, 'app', value.image, 'start', 'app', recordedLaunch(value))); } catch (error) { throw failed(error); }
    } else {
      if (!runsWith(app, value, change ? change.from ?? undefined : use, { unlisted: true })) throw new HostingRefusal('PENDING_OPERATION', {}, 'The app does not run the recorded release');
      if (change) throw new HostingRefusal('PEOPLE_UNCLEAR', {}, 'The start that goes by the list may still arrive');
      const to = secretsUse(usedFile(use));
      const { used, failure } = await switchSecrets(value, origin, use, to, { peopleList: { ...target, image: value.image } });
      await closeSecretsChange(value, to);
      if (!used) throw failed(failure);
    }
    return { origin, peopleList: 'on', owner: target.owner };
  }

  /** A file of the data disk, or null when there is none. */
  async function optional(disk, key) {
    try { return await disk.getObject(key); } catch (error) { if (error?.status === 404) return null; throw error; }
  }

  /** The live vault file as it is (sealed), or null when there is none yet: only then may a new ARCHIE_VAULT_KEY be made. */
  async function readVault() {
    return optional(await getDisk(await state(), 'data'), 'keys.json');
  }
  /** The bots' own Discord app tokens, sealed the same way with ARCHIE_DISCORD_KEY, or null when there are none yet. */
  const readDiscordVault = async () => optional(await getDisk(await state(), 'data'), 'discord-keys.json');

  /**
   * One look at the running start from both sides: its launcher's own word on its programs, read twice, and between those the database's on
   * what their logins can do. Whatever is not exactly right throws. The answer is what the record keeps as the pass (livePass).
   * discordKey: what the start must say of the Discord key; undefined: either, and the answer says which.
   */
  async function lookAtStart(value, discordKey, place) {
    const app = await getService(value, 'app');
    // Between the record of the key's step and its write, the service still has the command that refuses the key.
    const commands = [recordedLaunch(value), ...(value.discordKey?.keylessLaunch ? [{ ...recordedLaunch(value), keyless: value.discordKey.keylessLaunch }] : [])]
      .flatMap((launch) => possibleStarts(value).map(({ secrets, unlisted }) => command('start', revision(value.image, 'app'), { ...launch, ...(unlisted ? { people: undefined } : {}), secrets }).join(' ')));
    if (app.imageId !== value.image || !commands.includes(app.command?.join(' '))) {
      throw new HostingRefusal('ISOLATION_PASS', {}, 'The app does not run the recorded release');
    }
    const read = () => readPass(endpoint(app), revision(value.image, 'app'), { settings: value.settingsDigest });
    const said = await read();
    if (!said || (discordKey !== undefined && said.discordKey !== discordKey)) throw new HostingRefusal('ISOLATION_PASS', {}, 'The running start does not say that its programs are apart');
    const database = await getDatabase(value);
    let here;
    try {
      here = await logins.rights({ databaseUrl: database.connectionString, place, startup: said.startup, digest: said.logins, noOwnApps: said.discordKey === 'absent' });
    } catch (error) {
      throw new HostingRefusal(error?.code === 'OWN_APP_ROWS' ? 'OWN_APP_ROWS' : 'ISOLATION_PASS', { cause: error }, 'The database does not show the running start\'s logins with exactly their rights');
    }
    const again = await read();
    if (!again || ['startup', 'logins', 'discordKey'].some((key) => again[key] !== said[key])) throw new HostingRefusal('ISOLATION_PASS', {}, 'The service started again meanwhile');
    return { discordKey: said.discordKey, service: value.app, image: value.image, settingsDigest: value.settingsDigest, startup: said.startup, logins: said.logins, database: { id: value.database, ...here } };
  }
  const samePass = (a, b) => JSON.stringify([a.service, a.image, a.settingsDigest, a.startup, a.logins, ...['id', 'system', 'oid', 'name', 'schema'].map((key) => a.database?.[key])])
    === JSON.stringify([b.service, b.image, b.settingsDigest, b.startup, b.logins, ...['id', 'system', 'oid', 'name', 'schema'].map((key) => b.database?.[key])]);

  /**
   * isolation-check: the pass that the Discord key's plan shows and its step then compares with (requireDiscordKeyStep). It changes nothing on
   * Archil or in the database, only the record. It belongs to one start: after any restart it has to be taken, and the plan signed, again.
   */
  async function checkIsolation({ releaseSettings } = {}) {
    const value = await state();
    if (!value.configured || value.replacementImage || keyHeld(value)) throw new HostingRefusal('PENDING_OPERATION', {}, 'Finish the update first');
    // Also when the key's step was started and the running start still has no key: what is sent next may be the first that arrives.
    if ((value.discordKey === undefined ? value.withoutDiscordKey !== value.image : value.discordKey.state !== 'started') || value.namedReads !== value.image) {
      throw new HostingRefusal('DISCORD_KEY_EARLY', {}, 'The pass is for a release that was accepted without the Discord key, before the key goes in');
    }
    if (releaseSettings === undefined || releaseSettings !== value.settingsDigest) throw new HostingRefusal('RELEASE_SETTINGS_CHANGED', {}, 'The release settings file is not the running release\'s');
    delete value.livePass; // an earlier one does not outlive a look that finds something wrong
    await record.write(value);
    const pass = await lookAtStart(value, 'absent');
    delete pass.discordKey;
    value.livePass = { ...pass, at: new Date().toISOString() };
    await record.write(value);
    return { livePass: value.livePass };
  }

  /**
   * The start that runs now, if the Discord key may be sent to it: one that proves it already has a key, or, because this may then be the
   * first key that arrives, exactly the one whose pass two people signed. One that does not answer is neither.
   */
  async function mayTakeKey(value, withPass) {
    const seen = await lookAtStart(value, undefined, value.livePass?.database);
    if (seen.discordKey === 'web-worker' && value.discordKey !== undefined) return seen;
    if (seen.discordKey !== 'absent' || !withPass || !value.livePass || !samePass(seen, value.livePass)) throw new HostingRefusal('ISOLATION_PASS', {}, 'The running start is not the one the pass was given to');
    return seen;
  }

  /** Waits for a start that is none of these and proves, from both sides, that it has the Discord key and its programs are apart. */
  async function confirmKey(value, earlier) {
    const deadline = keyWait.now() + keyWait.windowMs;
    let failure;
    do {
      try {
        const seen = await lookAtStart(value, 'web-worker', value.livePass?.database);
        if (!earlier.includes(seen.startup)) return seen;
      } catch (error) {
        failure = error;
        if (error?.cause?.code === 'RIGHTS_DIFFER') break; // the start is there, and it is wrong
      }
      await keyWait.sleep(5000);
    } while (keyWait.now() < deadline);
    throw new HostingRefusal('DISCORD_KEY_UNCONFIRMED', { cause: failure?.cause }, 'No new start has proven that it received the Discord key');
  }

  // Luca's typed secrets (archil-cli.js secrets): one guarded update of the running revision, then its health check.
  // A vault key that doesn't open every entry of the live vault file is refused before anything changes: sending it
  // would lock away every saved tool key and sign-in.
  // discordKeyStep: this is the Discord key's own action. It is recorded as started before anything is sent, so after a crash or a lost
  // answer nothing takes the service for one without the key; there is no way back from it, only the same step again or a newer release.
  // 'started' does not say that a key ever arrived. So until it is 'set', nothing carries the key, this step or an ordinary update, but to a
  // start that mayTakeKey allows, looked at again when everything for the write has been read. Archil's update takes no condition on the
  // running start: a restart between that look's last answer and Archil's handling of the update cannot be seen here (docs/operator-runbook.md).
  async function setSecrets(secrets, { releaseSettings, discordKeyStep = false } = {}) {
    const value = await state();
    if (!value.configured || value.replacementImage) throw new Error('Secrets go only to a configured service with no update in progress');
    if (keyHeld(value)) throw new HostingRefusal('DISCORD_KEY_UNKNOWN', {}, 'The recorded image may not start again: finish an update first');
    // The prompts were derived from the checkout's release file: it must be the file the running release was recorded with.
    if (releaseSettings !== value.settingsDigest) throw new HostingRefusal('RELEASE_SETTINGS_CHANGED', {}, 'The release settings file is not the running release\'s');
    requirePeopleSettled(value);
    if (discordKeyStep) requireDiscordKeyStep(value);
    const discordKey = discordKeyStep || value.discordKey !== undefined;
    await resources.preflight({ checkNames: false });
    if (discordKey) {
      const tokens = await readDiscordVault();
      if (tokens && value.discordKey === undefined) throw new HostingRefusal('DISCORD_KEYS_FILE');
      try { checkVaultSealedWith(secrets?.ARCHIE_DISCORD_KEY, tokens); } catch {
        throw new HostingRefusal('SECRETS', {}, 'ARCHIE_DISCORD_KEY does not open the Discord token file archie already has');
      }
    }
    try { checkVaultSealedWith(secrets?.ARCHIE_VAULT_KEY, await readVault()); } catch {
      throw new HostingRefusal('SECRETS', {}, 'ARCHIE_VAULT_KEY does not open the vault file archie already has');
    }
    const app = await getService(value, 'app');
    if (app.imageId !== value.image) throw new Error('Running image does not match deployment record');
    const origin = endpoint(app);
    const fileBefore = value.secretsFile !== undefined || value.secretsChange ? { file: serviceSecrets(value, app) } : undefined;
    const unsure = discordKeyStep || value.discordKey?.state === 'started';
    // The form is filled by now, which can take a while.
    const before = unsure ? await mayTakeKey(value, discordKeyStep) : undefined;
    if (discordKeyStep) {
      const { startups = [], startup, keylessLaunch = value.keylessLaunch } = value.discordKey ?? {};
      // startups: every start that is known from before a submission. None of them can be the one that received it.
      value.discordKey = {
        state: 'started', image: value.image, startups: [...new Set([...startups, startup, value.livePass?.startup, before.startup].filter(Boolean))],
        ...(keylessLaunch ? { keylessLaunch } : {}),
      };
      delete value.withoutDiscordKey;
      delete value.keylessLaunch; // its command would refuse the key
      await record.write(value);
    }
    // The last thing before the write: still the same start.
    const lastLook = async () => {
      if ((await mayTakeKey(value, discordKeyStep)).startup !== before.startup) throw new HostingRefusal('ISOLATION_PASS', {}, 'The service started again meanwhile');
    };
    // The full form starts without a secrets file: every value was typed again, and the file's would take their place. The start before
    // still has the file's, so the form is finished only when a start of this very write says that it has none.
    const use = fileBefore ? secretsUse() : undefined;
    const changeBefore = value.secretsChange;
    let sent = false;
    if (fileBefore) await openSecretsChange(value, fileBefore.file, use);
    try {
      await resources.setAppSecrets(secrets, { discordKey, use, ...(unsure || fileBefore ? { lastLook: async () => { if (unsure) await lastLook(); sent = true; } } : {}) });
    } catch (error) {
      if (fileBefore && !sent) {
        if (changeBefore) value.secretsChange = changeBefore; else delete value.secretsChange;
        await record.write(value);
      }
      throw error;
    }
    if (fileBefore) {
      try { await startOf(value, origin, use); } catch (error) {
        throw new HostingRefusal('READY_TIMEOUT', { cause: error }, 'No start of this form became healthy');
      }
      await closeSecretsChange(value, use);
    }
    if (await ready(value, 'app', value.image, 'start', 'app', recordedLaunch(value)) !== origin) throw new Error('Service address changed');
    // The process from before the key has the same image and may be the one that answered, so a healthy answer does not finish the key's step:
    // it stays 'started' until a new start says itself that it has the key, and the database shows its logins with exactly their rights.
    if (discordKeyStep) {
      const { startup, logins: digest } = await confirmKey(value, value.discordKey.startups);
      value.discordKey = { state: 'set', image: value.image, startups: value.discordKey.startups, startup, logins: digest, at: new Date().toISOString() };
      await record.write(value);
    }
    return { origin, set: Object.keys(secrets).sort(), ...(discordKeyStep ? { discordKey: value.discordKey.state } : {}) };
  }

  // Until the Discord key's step has arrived, the service still has the launch from before it (setSecrets).
  const runsWith = (service, value, secrets, { unlisted = false } = {}) => service.imageId === value.image
    && [value.keylessLaunch, ...(value.discordKey?.keylessLaunch ? [value.discordKey.keylessLaunch] : [])].some((keyless) => isDeepStrictEqual(service.command, command('start', revision(value.image, 'app'), { ...recordedLaunch(value), ...(unlisted ? { people: undefined } : {}), secrets, keyless })));
  // Recorded before the write it is about, so that an unanswered one is never forgotten. from, to: secretsUse, or null for nothing named.
  // people: the write also switches the list of people on.
  async function openSecretsChange(value, from, to, people = false) {
    value.secretsChange = { from: from ?? null, to: to ?? null, at: new Date().toISOString(), ...(people ? { people } : {}) };
    await record.write(value);
  }
  async function closeSecretsChange(value, use) {
    if (use === undefined) delete value.secretsFile; else value.secretsFile = use;
    delete value.secretsChange;
    await record.write(value);
  }

  /**
   * What the service's command names, also after a step that stopped anywhere. The last write arrived if the service has it, number and all.
   * If not, it may still arrive: Archil's update takes no condition and can't be called back, so nothing else is sent until it is there
   * or somebody has given it up (giveUpSecretsChange).
   */
  function serviceSecrets(value, service) {
    const { secretsChange: change } = value;
    const files = possibleStarts(value).map(({ secrets }) => secrets);
    const found = files.findIndex((file) => runsWith(service, value, file));
    if (found < 0) throw new HostingRefusal('PENDING_OPERATION', {}, 'The app does not run the recorded release');
    if (change && files[found] !== (change.to ?? undefined)) {
      throw new HostingRefusal('SECRET_UNCLEAR', {}, 'The last change of the secrets file may still arrive');
    }
    return files[found];
  }

  /** Waits until the start of this write says itself that it runs. Another one's answer, of the same image and file, is waited out. */
  async function startOf(value, origin, use) {
    if (await ready(value, 'app', value.image, 'start', 'app', { ...recordedLaunch(value), secrets: use }) !== origin) throw new Error('Service address changed');
    const deadline = keyWait.now() + keyWait.windowMs;
    while ((await readSecrets(origin, revision(value.image, 'app')))?.use !== use) {
      if (keyWait.now() >= deadline) throw new Error('No start of this write is heard');
      await keyWait.sleep(5000);
    }
  }

  /**
   * Starts the recorded image with `to` in place of `from` (secretsUse). Returns whether its own start said that it runs. Throws if nothing was
   * sent (the record is then as it was), or if it is not known whether Archil has the write (the record then keeps the change open).
   * peopleList: recorded with the change, whose start is then the first to name the list.
   */
  async function switchSecrets(value, origin, from, to, { peopleList } = {}) {
    const before = structuredClone(value);
    delete value.livePass; // it was given to the start that ends now
    if (peopleList) value.peopleList = peopleList;
    await openSecretsChange(value, from, to, peopleList !== undefined);
    let sent = false;
    let failure;
    try {
      await resources.updateApp({ command: command('start', revision(value.image, 'app'), { ...recordedLaunch(value), secrets: to }) }, {
        lastLook: async (service) => {
          if (!runsWith(service, value, from, { unlisted: peopleList !== undefined })) throw new HostingRefusal('PENDING_OPERATION', {}, 'The app changed meanwhile; nothing was sent');
          sent = true;
        },
      });
    } catch (error) {
      if (!sent) { await record.write(before); throw error; }
      failure = error;
    }
    try { await startOf(value, origin, to); return { used: true }; } catch (error) { failure ??= error; }
    // An error does not say that Archil won't still do it. What the service has now does say that it did.
    const now = await getService(value, 'app').catch(() => undefined);
    if (!now || !runsWith(now, value, to)) throw new HostingRefusal(peopleList ? 'PEOPLE_UNCLEAR' : 'SECRET_UNCLEAR', { cause: failure }, 'It is not known whether Archil has the change; nothing else was sent');
    return { used: false, failure };
  }

  /**
   * secret: one changed value, sealed into a new file on the data disk, and a restart that names it. secrets-file-off (no name): a restart
   * without any. No environment is sent. askValue: asks for the value, only after everything that can be checked first.
   */
  async function setSecret(name, askValue, { cfg }) {
    const value = await state();
    requireSecretStep(value, cfg, name);
    if (cfg.releaseSettings !== value.settingsDigest) throw new HostingRefusal('RELEASE_SETTINGS_CHANGED', {}, 'The release settings file is not the running release\'s');
    await resources.preflight({ checkNames: false });
    const app = await getService(value, 'app');
    const before = serviceSecrets(value, app);
    const origin = endpoint(app);
    const said = await readSecrets(origin, revision(value.image, 'app'));
    let next;
    if (name !== undefined) {
      if (!said) throw new HostingRefusal('SECRETS_FILE', {}, 'The running start does not say that it takes a secrets file');
      if (said.use !== before) throw new HostingRefusal('PENDING_OPERATION', {}, 'The running start does not use the secrets file its service names');
      // An earlier step that stopped ends here: its file is in use, and this value is added to it.
      if (value.secretsChange) await closeSecretsChange(value, before);
      const data = await getDisk(value, 'data');
      const used = usedFile(before);
      const file = used === undefined ? null : await optional(data, secretsFileName(used));
      if (used !== undefined && (!file || fingerprintOf(file) !== used)) throw new HostingRefusal('SECRETS_FILE', {}, 'The secrets file in use is not on the data disk as it was written');
      let made;
      try { made = addSecret(file, said.key, name, await askValue()); } catch (error) {
        throw error?.code === 'SECRETS_FILE' ? new HostingRefusal('SECRETS_FILE', {}, error.message) : error;
      }
      next = fingerprintOf(made);
      await data.putObject(secretsFileName(next), made);
    }
    const to = secretsUse(next);
    const { used, failure } = await switchSecrets(value, origin, before, to);
    if (!used) {
      if (name === undefined) throw new HostingRefusal('READY_TIMEOUT', { cause: failure }, 'No start without the secrets file became healthy');
      const again = secretsUse(usedFile(before));
      const back = await switchSecrets(value, origin, to, again);
      if (!back.used) throw new HostingRefusal('READY_TIMEOUT', { cause: back.failure }, 'Neither the new secrets file nor the one before became healthy');
      await closeSecretsChange(value, again);
      throw new HostingRefusal('SECRET_RETURNED', { cause: failure }, 'The new value was not used; archie runs as before');
    }
    await closeSecretsChange(value, to);
    return { origin, ...(name === undefined ? {} : { set: [name] }), secretsFile: next ?? 'none' };
  }

  // An update stopped because its image found the Discord key, or never said whether it is there. This sends the environment again without the
  // key, with the update's own image, which refuses it, as a new launch; the image before is never started here. Only that launch's own answer
  // records the key as gone, and then update may be run again. Archil may merge an environment instead of replacing it: then the key is
  // still there, this says so, and nothing else happens.
  async function removeDiscordKey(secrets, { source, releaseSettings }) {
    const value = await state();
    requireKeyRemoval(value, imageRef(source));
    if (releaseSettings === undefined) throw new HostingRefusal('RELEASE_SETTINGS');
    await resources.preflight({ checkNames: false });
    try { checkVaultSealedWith(secrets?.ARCHIE_VAULT_KEY, await readVault()); } catch {
      throw new HostingRefusal('SECRETS', {}, 'ARCHIE_VAULT_KEY does not open the vault file archie already has');
    }
    const app = await getService(value, 'app');
    if (app.imageId !== value.replacementImage) throw new HostingRefusal('PENDING_OPERATION', {}, 'The app does not run the image of the stopped update');
    value.replacementLaunch = randomBytes(16).toString('hex');
    value.keyAbsence = 'unknown';
    await record.write(value);
    const leaves = value.secretsFile !== undefined || value.secretsChange;
    if (leaves) await openSecretsChange(value, value.secretsFile, undefined);
    await resources.setAppSecrets(secrets, { keyless: value.replacementLaunch });
    // Archil took the environment and the command together. Below only this launch's own answer counts, and it has no file.
    if (leaves) await closeSecretsChange(value, undefined);
    const launch = { attempt: value.loginSwitch?.attempt, people: peopleLaunch(value), keyless: value.replacementLaunch };
    let found = false;
    await ready(value, 'app', value.replacementImage, 'start', 'app', launch, { heard: heardAbsent(value), stopped: async () => {
      found = keyHeld(value) && await foundKey(value).catch(() => false);
      return found || !keyHeld(value);
    } }).catch(() => {});
    if (keyHeld(value)) throw new HostingRefusal(found ? 'DISCORD_KEY_PRESENT' : 'DISCORD_KEY_UNKNOWN', {}, 'The Discord key is not proven gone');
    return { origin: endpoint(app), discordKey: 'absent', next: 'update' };
  }

  // What the stopped image of release-1-return leaves in the day log when it stops at its disk step (release.js), with one of the words that
  // only it has. A start with no-discord-key looks for the key before that step, and stops there with another line if it is present.
  const PAST_KEY_CHECK = new RegExp(`^(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z) start: stopped before serving \\(preparing the disk or giving up root: (?:${RELEASE_1_RETURN.stops.join('|')})\\)$`);
  const release1Versions = Array.from({ length: RELEASE_1_RETURN.applied }, (_, i) => String(i + 1).padStart(4, '0'));
  async function release1Evidence(value, writtenAt) {
    const refuse = (what) => new HostingRefusal('RETURN_EVIDENCE', {}, what);
    const data = await getDisk(value, 'data');
    const release = revision(value.replacementImage, 'app');
    if (await optional(data, 'discord-keys.json')) throw new HostingRefusal('DISCORD_KEYS_FILE');
    for (const key of [preMigrationMarkerKey(release), preMigrationFailedKey(release)]) {
      if (await optional(data, key)) throw refuse('The stopped image got further than its disk step');
    }
    const days = [1, 0].map((ago) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10));
    const logs = await Promise.all(days.map((day) => optional(data, `logs/${day}.log`)));
    const lines = logs.filter(Boolean).flatMap((log) => Buffer.from(log).toString('utf8').split('\n')).filter(Boolean);
    if (lines.some((line) => line.includes('DISCORD_KEY_PRESENT'))) throw new HostingRefusal('DISCORD_KEY_PRESENT');
    if (lines.some((line) => line.includes(`start: release ${release.slice(0, 16)} starting`))) throw refuse('The stopped image got further than its disk step');
    // Only lines from well after the update's write, and each start once: a line that is there twice is one stop.
    const from = new Date(writtenAt + RELEASE_1_RETURN.settleMs).toISOString();
    const times = new Set();
    for (const line of lines.reverse()) {
      const at = PAST_KEY_CHECK.exec(line)?.[1];
      if (!(at > from)) break;
      times.add(at);
    }
    if (times.size < 20) throw refuse('The day log does not end with the stopped image at its disk step');
    let stored;
    let applied;
    try {
      const { connectionString: databaseUrl } = await getDatabase(value);
      stored = await logins.ownApps({ databaseUrl });
      applied = await logins.applied({ databaseUrl });
    } catch (error) {
      throw new HostingRefusal('DB_CONNECT', { cause: error }, 'The database must show its migrations and that it holds no own Discord app');
    }
    if (!isDeepStrictEqual(applied, release1Versions)) throw refuse('The database is not at the migration that release 1 left');
    if (stored) throw new HostingRefusal('OWN_APP_ROWS');
    return times.size;
  }

  // A stopped update to the image of RELEASE_1_RETURN is taken back by a signed step: what fallBack does once the launch has said that there is no
  // key, on other evidence that the approvers accepted. The image and the command are sent, never an environment.
  async function returnToRelease1({ source, releaseSettings, writtenAt: signed }) {
    const value = await state();
    requireRelease1Return(value, imageRef(source));
    returnWrittenAt(signed);
    if (releaseSettings === undefined) throw new HostingRefusal('RELEASE_SETTINGS');
    await resources.preflight({ checkNames: false });
    const app = await getService(value, 'app');
    const origin = endpoint(app);
    const runs = (service, imageId, launch) => service.imageId === imageId && isDeepStrictEqual(service.command, command('start', revision(imageId, 'app'), launch));
    const { replacementLaunch: launch, replacementImage: stopped } = value;
    // An earlier run of this step may have sent it already. Then nothing is sent again: only its health is asked, and the record finished.
    if (!(value.release1Return?.launch === launch && runs(app, value.image, recordedLaunch(value)))) {
      const untouched = async () => {
        let service;
        try { service = await resources.readServiceWrite('app', app.id); } catch (error) {
          throw new HostingRefusal('RETURN_EVIDENCE', { cause: error }, 'Archil gives no time for the last write of the service');
        }
        if (!runs(service, stopped, { keyless: launch })) throw new HostingRefusal('PENDING_OPERATION', {}, 'The app does not run the stopped launch');
        // As text, to the last digit.
        if (service.writtenAt !== signed) throw new HostingRefusal('RETURN_EVIDENCE', {}, 'The last write of the service is not the stopped update\'s');
      };
      await untouched();
      // From here until well after the update is sent, no start of the stopped image can migrate (archil-plan.js RELEASE_1_RETURN).
      let lock;
      try { lock = await logins.holdMigrations({ databaseUrl: (await getDatabase(value)).connectionString }); } catch (error) {
        throw error?.code === 'MIGRATING' ? new HostingRefusal('RETURN_EVIDENCE', { cause: error }, 'The stopped image is migrating')
          : new HostingRefusal('DB_CONNECT', { cause: error }, 'The migration lock could not be taken');
      }
      let sent = false;
      try {
        value.release1Return = { launch, image: stopped, stops: await release1Evidence(value, returnWrittenAt(signed)), writtenAt: signed, at: new Date().toISOString() };
        await record.write(value);
        try {
          // Looked at again right before it is sent. Archil's update takes no condition, so the approvers also keep everyone else off the service.
          await resources.updateApp({ imageId: value.image, command: command('start', revision(value.image, 'app'), recordedLaunch(value)) }, {
            lastLook: async () => {
              await untouched();
              try { await lock.held(); } catch (error) { throw new HostingRefusal('DB_CONNECT', { cause: error }, 'The migration lock was lost'); }
              sent = true;
            },
          });
        } catch (error) {
          if (['PENDING_OPERATION', 'RETURN_EVIDENCE', 'DB_CONNECT'].includes(error?.reason)) throw error;
          throw new HostingRefusal('UPDATE_APP', { cause: error });
        }
      } finally {
        // Held for the whole time, whatever Archil answered. A look that fails says nothing sure: the server may still hold the lock for this
        // session, so only the deadline ends it. A lock can't be lost and come back in one session, so one look that starts after the deadline speaks for all of it.
        const until = keyWait.now() + RELEASE_1_RETURN.holdMs;
        const look = () => lock.held().then(() => true, () => false);
        while (sent && keyWait.now() < until) { await keyWait.sleep(5000); if (keyWait.now() < until) await look(); } // keeps the connection in use
        const fenced = sent && await look();
        await lock.release().catch(() => {});
        // Not recorded counts as not known, also for a later run that only waits for release 1's health.
        if (fenced) { value.release1Return.fenced = true; await record.write(value).catch(() => { delete value.release1Return.fenced; }); }
      }
    }
    let address;
    try { address = await ready(value, 'app', value.image, 'start', 'app', recordedLaunch(value)); } catch (error) {
      throw new HostingRefusal('READY_TIMEOUT', { cause: error }, 'Release 1 did not become healthy; the update is still recorded as stopped');
    }
    if (address !== origin) throw new HostingRefusal('ADDRESS');
    let after;
    try { after = await logins.applied({ databaseUrl: (await getDatabase(value)).connectionString }); } catch (error) {
      throw new HostingRefusal('DB_CONNECT', { cause: error }, 'Release 1 is healthy, but the database did not show its migrations');
    }
    resources.finishImage(false);
    for (const field of ['replacementImage', 'replacementSource', 'replacementLaunch', 'keyAbsence']) delete value[field];
    await record.write(value);
    // Release 1 runs and the record says so, but this must not look like a full way back.
    if (!isDeepStrictEqual(after, release1Versions)) throw new HostingRefusal('RETURN_MIGRATED', {}, 'Release 1 is healthy, but the stopped image had migrated the database');
    if (value.release1Return.fenced !== true) throw new HostingRefusal('RETURN_UNFENCED', {}, 'Release 1 is healthy and the database is as it was, but the migration lock is not known to have held');
    return { origin, restored: value.image, retained: stopped };
  }

  async function status() {
    const value = await record.read();
    if (value.region && value.region !== region) throw new Error('Deployment record belongs to a different region');
    const app = value.app ? await getService(value, 'app') : null;
    // Env NAMES only, never values: once Luca types secrets in the Archil console, a read of the service may return them.
    const envNames = app && app.env && typeof app.env === 'object' ? Object.keys(app.env).sort() : undefined;
    // A change of the secrets file that was given up may still arrive, and archie then runs well on older values: only this comparison says so.
    // Not while an operation is unfinished, when the service may rightly be on either side of it.
    const settled = value.configured && !value.pending && !value.replacementImage && !value.loginSwitch;
    const runsRecorded = app && settled ? possibleStarts(value).some(({ secrets, unlisted }) => runsWith(app, value, secrets, { unlisted })) : undefined;
    return { recorded: value, ...(app ? { origin: endpoint(app), serviceStatus: app.status, ...(runsRecorded === undefined ? {} : { runsRecorded }), ...(envNames ? { envNames } : {}) } : {}) };
  }

  async function restore(backup) {
    if (!/^\d{4}-\d{2}-\d{2}T[\d-]+Z$/.test(backup)) throw new Error('Use a recorded backup name');
    const value = await state();
    await resources.preflight();
    if (value.restoreComplete === backup) return { diskId: value.restoreDisk, databaseId: value.restoreDatabase };
    if (value.restoreFrom && value.restoreFrom !== backup) throw new Error('Use a separate record to restore another backup');
    const backups = await getDisk(value, 'backups');
    await maintenance.checkBackup({ backups, backup }); // a wrong key or an incomplete backup, before anything is made
    value.restoreFrom = backup;
    await allocate(value, 'restoreDisk', () => newDisk('restoreDisk'));
    await allocate(value, 'restoreDatabase', () => newDatabase('restoreDatabase'));
    if (value.restoreDisk === value.data || value.restoreDatabase === value.database) throw new Error('Restore needs separate resources');
    const data = await getDisk(value, 'restoreDisk');
    const db = await getDatabase(value, 'restoreDatabase');
    await maintenance.restore({ data, backups, databaseUrl: db.connectionString, backup });
    value.restoreComplete = backup;
    await record.write(value);
    return { diskId: data.id, databaseId: db.id };
  }

  // Clears a pending service marker only when the account shows the service was never made: the guard reads the
  // owner disk by its recorded ID and finds no service with the planned name. The evidence stays in the record.
  async function clearPending() {
    const value = await record.read();
    if (!value.pending && value.replacementImage) return dropPendingImage(value);
    if (!value.pending && value.loginSwitch) {
      await resources.preflight({ checkNames: false });
      return { cleared: await settleSwitch(value) };
    }
    if (!value.pending && value.secretsChange) return giveUpSecretsChange(value);
    const slot = value.pending;
    if (!['app', 'keeper'].includes(slot) || value[slot] || value.pendingIdentity) throw new HostingRefusal('PENDING_SLOT');
    // A request that left may still be carried out later, so no listing clears it. Only the sealed record's own
    // mark that the guard stopped before the request lets a marker go; a record without that mark (older records,
    // a mark for another slot, or #47's installSent) is fenced, since its request may have left.
    if (!(value.install?.slot === slot && value.install.sent === false && !value.installSent)) throw new HostingRefusal('REQUEST_SENT');
    await resources.preflight();
    const evidence = { ...await resources.pendingServiceAbsent(slot), requestSent: 'no' };
    delete value.pending;
    delete value.install;
    value.clearedPending = [...(Array.isArray(value.clearedPending) ? value.clearedPending : []), evidence];
    await record.write(value);
    return { cleared: evidence };
  }

  /**
   * Gives up a change of the secrets file that Archil never answered and the service does not show. Nothing can prove that it won't arrive
   * any more: that is what the one who confirms this plan decides. If it does, the service no longer runs what the record says, every secret
   * step refuses, and the next release puts the recorded file back. The start that switches the list of people on is given up the same way;
   * the list stays recorded, so no image from before it starts, and the people action sends a new start.
   */
  async function giveUpSecretsChange(value) {
    await resources.preflight({ checkNames: false });
    const app = await getService(value, 'app');
    const { from, to, at, people = false } = value.secretsChange;
    if (!runsWith(app, value, from ?? undefined, { unlisted: people }) || !(Date.now() - Date.parse(at) >= SECRETS_CHANGE_WAIT_MS)) throw new HostingRefusal('PENDING_SLOT', {}, 'The change is there, or was sent less than 15 minutes ago');
    const evidence = { secretsChange: { from, to, at, ...(people ? { people } : {}) }, requestSent: 'unknown' };
    value.clearedPending = [...(Array.isArray(value.clearedPending) ? value.clearedPending : []), evidence];
    await closeSecretsChange(value, from ?? undefined);
    return { cleared: evidence };
  }

  // An update that built its replacement image and stopped before the switch leaves it recorded, and update then
  // refuses any other source. When the app still runs the recorded image, the replacement ran nowhere: it moves to
  // the retained images (never deleted) and the record forgets the update. Nothing on Archil changes.
  async function dropPendingImage(value) {
    await resources.preflight({ checkNames: false });
    const app = await getService(value, 'app');
    if (app.imageId !== value.image || app.imageId === value.replacementImage) throw new HostingRefusal('PENDING_SLOT');
    // The request to start it may still be carried out: its attempt is ended first, so a late start makes no logins.
    if (value.loginSwitch) await settleSwitch(value);
    const evidence = { droppedImage: value.replacementImage, source: value.replacementSource ?? null, appImage: app.imageId };
    resources.finishImage(false);
    // A switch whose answer was lost may still be there, and the recorded image would take a key: that stays open until an update proves it.
    if (keyHeld(value)) value.keyAbsence = 'unknown'; else delete value.keyAbsence;
    delete value.replacementImage;
    delete value.replacementSource;
    delete value.replacementLaunch;
    value.clearedPending = [...(Array.isArray(value.clearedPending) ? value.clearedPending : []), evidence];
    await record.write(value);
    return { cleared: evidence };
  }

  // A record from before the install mark cannot say whether its request left, so clear-pending refuses it. Adopt
  // keeps that record and every ID in it, and drops only the pending marker, on evidence read from Archil: every
  // recorded resource reads back by ID, name and creation time, no planned name is in use elsewhere, and the owner
  // disk, read directly, lists no service with the planned name. Nothing is created or deleted on Archil.
  async function adoptPending() {
    const value = await record.read();
    const slot = value.pending;
    if (!['app', 'keeper'].includes(slot) || value[slot] || value.pendingIdentity || 'install' in value || 'installSent' in value) {
      throw new HostingRefusal('PENDING_SLOT');
    }
    // Only a floor: the install request left at some time after the last recorded creation, and on a resumed run
    // that can be much later. The approvers give the actual time of the run that sent it (see the plan).
    const last = Math.max(...Object.values(record.entries).map((item) => Date.parse(item.createdAt)));
    if (!(Date.now() - last >= 60 * 60_000)) throw new HostingRefusal('ADOPT_TOO_RECENT');
    await resources.preflight();
    const evidence = {
      ...await resources.pendingServiceAbsent(slot), requestSent: 'unknown: the record predates the install mark',
      lastRecordedCreation: new Date(last).toISOString(),
      verified: Object.entries(record.entries).map(([name, item]) => [name, item.id]),
    };
    delete value.pending;
    value.adoptedPending = [...(Array.isArray(value.adoptedPending) ? value.adoptedPending : []), evidence];
    await record.write(value);
    return { adopted: evidence };
  }

  // Read-only: why a release stopped. For an image this record made, it reads that release's pre-migration marker and
  // start failure (codes only) and the last lines of the service log on the data disk, scrubbed (log-scan.js). Never
  // the dump or the vault, and nothing is written.
  async function diagnose(imageId) {
    const value = await record.read();
    if (value.region && value.region !== region) throw new Error('Deployment record belongs to a different region');
    const image = resources.recordedImages().find((item) => item.id === imageId);
    if (!image) throw new Error('Diagnose takes an image recorded for this deployment');
    const release = revision(image.id, 'app');
    const data = await getDisk(value, 'data');
    const read = async (key) => {
      try { return Buffer.from(await data.getObject(key)).toString('utf8'); } catch (error) {
        if (error?.status === 404) return null;
        throw error;
      }
    };
    const json = (text, pick) => {
      if (text === null) return null;
      try { return pick(JSON.parse(text)); } catch { return { unreadable: true }; }
    };
    const marker = json(await read(preMigrationMarkerKey(release)), (m) => ({
      release: m.release === release ? 'this release' : 'another release',
      pending: Array.isArray(m.pending) ? m.pending.filter((v) => /^[0-9A-Za-z_.-]{1,40}$/.test(String(v))).map(String) : null,
      dump: m.dump === true, dumpBytes: Number.isInteger(m.dumpBytes) ? m.dumpBytes : null, vault: m.vault === true,
      createdAt: safeTime(m.createdAt),
    }));
    const failed = json(await read(preMigrationFailedKey(release)), (f) => ({
      release: f.release === release ? 'this release' : 'another release',
      step: ['backup', 'migrate', 'logins'].includes(f.step) ? f.step : null,
      reason: /^[A-Z][A-Z0-9_]{1,40}$/.test(String(f.reason)) ? f.reason : null,
      detail: typeof f.detail === 'string' && /^[\w ,.-]{1,80}$/.test(f.detail) ? f.detail : null,
      facts: typeof f.facts === 'string' && FACTS_PATTERN.test(f.facts) ? f.facts : null,
      at: safeTime(f.at),
    }));
    // The service writes one log a day (start.js): the day the image was made and the next.
    const made = Date.parse(image.createdAt);
    const days = Number.isFinite(made) ? [0, 1].map((n) => new Date(made + n * 86_400_000).toISOString().slice(0, 10))
      .filter((day) => day <= new Date().toISOString().slice(0, 10)) : [new Date().toISOString().slice(0, 10)];
    const logs = [];
    for (const day of days) {
      const text = await read(`logs/${day}.log`);
      logs.push(text === null ? { day, found: false } : { day, found: true, ...scrubbedTail(text, 200) });
    }
    return { image: image.id, release, marker, failed, logs };
  }

  return { create, update, status, restore, copyBackups, clearPending, adoptPending, setSecrets, setSecret, checkIsolation, removeDiscordKey, returnToRelease1, switchPeople, readVault, readDiscordVault, diagnose };
}
