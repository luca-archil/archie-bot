import { randomBytes } from 'node:crypto';
import { parsePeople } from './people-start.js';
import { CONSOLE_SECRETS, consoleHeld, hostingNames, keyless, liveSecretProblem, separateUsersEnv, serviceEnv } from './archil-plan.js';
import { HostingRefusal, refusal } from './hosting-reason.js';
import { DISK_OWNER, dropBackups, writeDiskFile } from './disk-files.js';
import { GROUPS, USERS } from './isolate.js';
import { fingerprintOf, isSecretsFile, isSecretsUse, secretsFileName, usedFile } from './secrets-file.js';

const DISKS = ['data', 'backups', 'keeperDisk', 'restoreDisk'];
const DATABASES = ['database', 'restoreDatabase'];
const IMAGES = ['image', 'replacementImage'];
const SERVICES = { app: 'data', keeper: 'keeperDisk' };
const BACKUP_MEMBER = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\/(database\.dump|vault\.json|complete\.json)$/;
// Reads only, on the data disk: a release's pre-migration marker or start failure, and a day's service log (diagnose).
const DATA_READS = [/^backups\/pre-[a-f0-9]{16}\/(complete|failed)\.json$/, /^logs\/\d{4}-\d{2}-\d{2}\.log$/];
// The backups the service takes of itself (pre-migration-backup.js), whole. Only through getOwnBackups, which can't write.
const OWN_BACKUP = /^backups\/pre-[a-f0-9]{16}\/(retry\/)?(complete\.json|database\.dump|vault\.json)$/;
// Whether a start that was cut off left an older backup aside, for the release check (daily-check.js). A fixed command that opens no file
// and prints no name.
export const leftAsideCommand = (root = '/mnt/archil') => `cd -P ${root} || exit 3
for p in backups/.replaced-* backups/pre-*/.replaced-*; do
  if [ -e "$p" ] || [ -L "$p" ]; then echo aside; fi
done
echo listed`;
// The database backups that releases made, for the release check too: on the data disk (pre-migration-backup.js, with the dumps that a cut-off
// start left) or their copies on the backups disk. A line for each that holds a dump: name, whether a dump in it is whole (its marker, written
// last, is there), the time of its newest dump in seconds, and bytes. Opens no file and follows no link. It looks by path, so archie's
// programs, which can write the data disk, could swap a folder meanwhile: good enough to tell a person, not to delete by.
const some = (one, times) => one.repeat(times);
const BACKUP_NAMES = { data: `backups/pre-${some('[0-9a-f]', 16)} backups/.pending-${some('[A-Za-z0-9]', 6)}`,
  backups: `${some('[0-9]', 4)}-${some('[0-9]', 2)}-${some('[0-9]', 2)}T${some(`${some('[0-9]', 2)}-`, 3)}${some('[0-9]', 3)}Z` };
export const releaseBackupsCommand = (slot, root = '/mnt/archil') => `LC_ALL=C; cd -P ${root} || exit 3
if [ -L backups ]; then exit 3; fi
for p in ${BACKUP_NAMES[slot]}; do
  if [ -L "$p" ] || [ ! -d "$p" ]; then continue; fi
  bytes=0; newest=; whole=partial
  for part in "$p" "$p/retry"; do
    if [ -L "$part" ]; then continue; fi
    for file in database.dump vault.json; do
      if [ -L "$part/$file" ] || [ ! -f "$part/$file" ]; then continue; fi
      size=$(stat -c %s "$part/$file") || exit 4
      bytes=$((bytes + size))
      if [ $file = vault.json ]; then continue; fi
      time=$(stat -c %Y "$part/$file") || exit 4
      if [ -z "$newest" ] || [ "$time" -gt "$newest" ]; then newest=$time; fi
      if [ -f "$part/complete.json" ] && [ ! -L "$part/complete.json" ]; then whole=whole; fi
    done
  done
  if [ -n "$newest" ]; then echo "\${p#backups/} $whole $newest $bytes"; fi
done
echo listed`;
const RELEASE_BACKUP = { data: /^(pre-[a-f0-9]{16}|\.pending-[A-Za-z0-9]{6}) (whole|partial) (\d{1,12}) (\d{1,15})$/, backups: /^(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z) (whole|partial) (\d{1,12}) (\d{1,15})$/ };
const RELEASE_BACKUP_NAME = { data: /^pre-[a-f0-9]{16}$/, backups: /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/ };
/** When the backup in this folder of the backups disk was taken: its name says so (archil-maintenance.js archiveName). NaN when that is no real time. */
const takenAt = (name) => {
  const at = Date.parse(name.replace(/T(\d\d)-(\d\d)-(\d\d)-/, 'T$1:$2:$3.'));
  return Number.isFinite(at) && new Date(at).toISOString().replace(/[:.]/g, '-') === name ? at : NaN;
};
// After the release, on an app only: the attempt of a first switch to a database login per program (switch-logins.js), then whose list of
// people it goes by (archil-plan.js peopleLaunch), then the launch id of an image step that must have no Discord key (archil.js update).
// Each can be there without the others.
const isAttempt = (value) => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
const isKeyless = (value) => typeof value === 'string' && /^no-discord-key:[a-f0-9]{32}$/.test(value);
const isPeople = (value) => parsePeople(value) !== undefined;
// Between the last two: the secrets file (secrets-file.js).
const isSecrets = (value) => typeof value === 'string' && value.startsWith('secrets:') && isSecretsUse(value.slice(8));
const inOrder = (parts, kinds) => parts.every((part) => { while (kinds.length && !kinds[0](part)) kinds.shift(); return kinds.shift() !== undefined; });
const launchCommand = (command, entry) => Array.isArray(command)
  && (command.length === 4 || (entry === 'start' && inOrder(command.slice(4), [isAttempt, isPeople, isSecrets, isKeyless])))
  && command[0] === 'node' && command[1] === 'deploy/release.js' && command[2] === entry
  && typeof command[3] === 'string' && /^[a-f0-9]{64}$/.test(command[3]);
const SECRETS_NAME = /^secrets-[a-f0-9]{32}\.json$/;
/** Who may write at the top of the data disk: its owner, or once the programs have users of their own (isolate.js prepare) the worker, whose group may. */
async function dataWriter(exec) {
  const { exitCode, stdout } = await exec('stat -c %u:%g /mnt/archil');
  const owner = exitCode === 0 ? String(stdout).trim() : '';
  if (owner === `${DISK_OWNER.uid}:${DISK_OWNER.gid}`) return DISK_OWNER;
  required(owner === `0:${GROUPS.app}`, 'OWNER_DISK_CHECK');
  return { uid: USERS.worker.uid, gid: GROUPS.app };
}
const identifier = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value);
const timestamp = (value) => {
  const parsed = value == null ? NaN : +new Date(value);
  if (!Number.isFinite(parsed)) throw new Error('Resource has no creation timestamp');
  return new Date(parsed).toISOString();
};
const missing = (error) => error?.status === 404;
const INSTALL_FIELDS = ['imageId', 'command', 'env', 'mounts', 'port', 'authMode', 'stopSignal', 'stopTimeoutSeconds'];
// The only variables a health-only app may hold: the ones the deployment generates itself.
const HEALTH_FILES = { ARCHIE_VAULT_FILE: '/mnt/archil/keys.json', ARCHIE_DISCORD_FILE: '/mnt/archil/discord-keys.json', ARCHIE_LOG_DIR: '/mnt/archil/logs' };
const required = (condition, reason = 'RECORD_MISMATCH') => { if (!condition) throw new HostingRefusal(reason); };
// Runs one step of an operation and names it in the refusal, keeping a more specific reason from inside the step.
const step = async (reason, run) => {
  try { return await run(); } catch (error) { throw refusal(reason, error); }
};

export function createHostingGuard({ archil, postgres, diskControl, imageControl, record, cfg, fence }) {
  const names = hostingNames(cfg);
  const separate = separateUsersEnv(cfg);
  // What create sends (archil.js): a practice run has no ARCHIE_DISCORD_FILE, as live has none.
  const files = Object.entries(HEALTH_FILES).filter(([name]) => cfg.mode !== 'test' || name !== 'ARCHIE_DISCORD_FILE');
  // The app's environment has separate users exactly as these settings say: on, or no such name at all.
  const asChosen = (env) => env?.ARCHIE_SEPARATE_USERS === separate.ARCHIE_SEPARATE_USERS && ('ARCHIE_SEPARATE_USERS' in (env ?? {})) === ('ARCHIE_SEPARATE_USERS' in separate);
  const expected = (slot, kind) => {
    const item = record.entries[slot];
    required(item?.kind === kind && item.name === (kind === 'image' ? null : names[slot])
      && identifier(item.id) && typeof item.createdAt === 'string');
    return item;
  };

  // The one place every start goes through: once the list of people is recorded, a start says exactly the recorded one, and before that none.
  const saysPeople = (command) => required(Array.isArray(command) && command.filter((part) => String(part).startsWith('people:')).join(' ') === (record.peopleLaunch ?? ''), 'PEOPLE_LAUNCH');

  function matched(item, resource) {
    required(resource && (resource.id ?? resource.imageId) === item.id
      && (item.name === null || resource.name === item.name) && timestamp(resource.createdAt) === item.createdAt);
    return resource;
  }

  function remember(slot, kind, value, extra = {}) {
    const id = value?.id ?? value?.imageId;
    required(!record.entries[slot] && identifier(id)
      && (kind === 'image' || value.name === names[slot])
      && !Object.values(record.entries).some((item) => item.id === id));
    record.entries[slot] = { kind, id, name: names[slot] ?? null, createdAt: timestamp(value.createdAt), ...extra };
    return value;
  }

  async function disk(slot) {
    required(DISKS.includes(slot));
    const item = expected(slot, 'disk');
    return matched(item, await archil.disks.get(item.id));
  }

  async function database(slot) {
    required(DATABASES.includes(slot));
    const item = expected(slot, 'database');
    return matched(item, await postgres.get(item.id));
  }

  async function image(slot) {
    required(IMAGES.includes(slot));
    const item = expected(slot, 'image');
    const current = matched(item, await imageControl.get(item.id));
    required(current.status === 'ready' && current.source === item.source && current.marker === item.marker);
    return current;
  }

  async function service(slot) {
    const owner = SERVICES[slot];
    required(owner);
    const item = expected(slot, 'service');
    const parent = await disk(owner);
    required(parent.id === item.diskId);
    return matched(item, await parent.services.get(item.id));
  }

  const created = { disk, database, service, image };

  async function preflight({ checkNames = true } = {}) {
    for (const [slot, item] of Object.entries(record.entries)) {
      required(Object.hasOwn(created, item.kind));
      await created[item.kind](slot);
    }
    if (!checkNames) return;
    const [allDisks, allDatabases] = await Promise.all([archil.disks.list(), postgres.list()]);
    for (const [resources, slots] of [[allDisks, DISKS], [allDatabases, DATABASES]]) {
      for (const slot of slots) {
        if (resources.some((item) => item.name === names[slot] && item.id !== record.entries[slot]?.id)) {
          throw new HostingRefusal('RESOURCE_NAME_IN_USE', {}, 'A planned resource name is already in use');
        }
      }
    }
    // Service inventory is per disk. Only read lists here, including on other
    // owner disks, and keep the sweep bounded before the first mutation.
    for (let offset = 0; offset < allDisks.length; offset += 8) {
      const owners = allDisks.slice(offset, offset + 8);
      const serviceLists = await Promise.all(owners.map((owner) => owner.services.list()));
      for (const [index, list] of serviceLists.entries()) {
        for (const slot of Object.keys(SERVICES)) {
          const entry = record.entries[slot];
          if (list.some((item) => item.name === names[slot] && (item.id !== entry?.id || owners[index].id !== entry.diskId))) {
            throw new HostingRefusal('SERVICE_NAME_IN_USE', {}, 'A planned service name is already in use');
          }
        }
      }
    }
  }

  async function buildImage(slot, { source, registryAuth }) {
    required(IMAGES.includes(slot) && !record.entries[slot] && source === cfg.source);
    const marker = randomBytes(32).toString('hex');
    const result = await imageControl.build({ source, registryAuth, marker, onAccepted: async (accepted) => {
      required(accepted.source === source && accepted.marker === marker);
      remember(slot, 'image', accepted, { source, marker });
      await record.checkpoint();
    } });
    required(result.status === 'ready' && result.source === source && result.marker === marker
      && expected(slot, 'image').id === result.imageId);
    return { imageId: result.imageId };
  }

  async function verifyImage(imageId) {
    const slot = IMAGES.find((name) => record.entries[name]?.id === imageId);
    required(slot);
    await image(slot);
  }

  async function installService(slot, options) {
    const owner = SERVICES[slot];
    required(Object.keys(options).every((key) => INSTALL_FIELDS.includes(key)), 'INSTALL_FIELDS');
    required(owner && !record.entries[slot], 'INSTALL_SETTINGS');
    // Until the request leaves, clear-pending may remove the marker; once it has, nothing can.
    await record.checkpoint({ install: { slot, sent: false } });
    required(owner && !record.entries[slot]
      && launchCommand(options.command, slot === 'app' ? 'start' : 'keeper')
      && options.port === 8080 && options.authMode === 'public'
      && options.stopSignal === 'SIGTERM' && options.stopTimeoutSeconds === 30, 'INSTALL_SETTINGS');
    if (slot === 'app') saysPeople(options.command);
    await step('IMAGE_CHECK', () => verifyImage(options.imageId));
    if (cfg.healthOnly && slot === 'app') {
      const unhealthy = await healthEnv(options.env, []);
      required(!unhealthy, unhealthy);
    }
    if (slot === 'app') required(asChosen(options.env), 'INSTALL_SETTINGS');
    const parent = await step('OWNER_DISK_CHECK', () => disk(owner));
    const existing = await step('SERVICE_LIST', () => parent.services.list());
    if (existing.some((item) => item.name === names[slot])) {
      throw new HostingRefusal('SERVICE_NAME_IN_USE', {}, 'A planned service name is already in use');
    }
    if (slot === 'app') {
      // Only the documented default: the owning disk at /mnt/archil. No second disk, no explicit disk ID.
      required(options.mounts === undefined, 'MOUNTS');
    } else {
      required(!options.mounts && Object.keys(options.env ?? {}).join(' ') === 'ARCHIE_HEALTH_URL', 'INSTALL_SETTINGS');
      const app = await step('INSTALL_SETTINGS', () => service('app'));
      required(options.env.ARCHIE_HEALTH_URL === `https://${app.hostname}/healthz`, 'INSTALL_SETTINGS');
    }
    // From here Archil may make the service even if its answer is lost, so the marker can no longer be cleared.
    await record.checkpoint({ install: { slot, sent: true, at: new Date().toISOString() } });
    const result = await step('INSTALL_REFUSED', () => parent.services.install({ ...options, name: names[slot] }));
    await step('INSTALL_RESULT', () => remember(slot, 'service', result, { diskId: parent.id }));
    return { id: result.id };
  }

  // Before a pending service marker is cleared: the record has no such service, and the disk that would own it,
  // read by its recorded ID, lists no service with the planned name. Returns the evidence to record.
  async function pendingServiceAbsent(slot) {
    required(Object.hasOwn(SERVICES, slot) && !record.entries[slot], 'PENDING_SLOT');
    const parent = await step('OWNER_DISK_CHECK', () => disk(SERVICES[slot]));
    const listed = await step('SERVICE_LIST', () => diskControl.listServices(parent.id));
    required(Array.isArray(listed), 'SERVICE_LIST');
    required(!listed.some((item) => item.name === names[slot]), 'SERVICE_EXISTS');
    return {
      slot, diskId: parent.id, plannedName: names[slot], servicesOnDisk: listed.length, checkedAt: new Date().toISOString(),
    };
  }

  // The reason a health-only environment is refused, or null when it holds only what the deployment generates.
  async function healthEnv(env, extra) {
    const names = Object.keys(env ?? {});
    if (!keyless(env, cfg)) return 'HEALTH_ENV_KEY';
    if (!names.every((name) => ['DATABASE_URL', 'ARCHIE_SETTINGS', ...files.map(([name]) => name), 'ARCHIE_SEPARATE_USERS', ...extra].includes(name))) return 'HEALTH_ENV_NAMES';
    // The marker is exactly the mode's: a rehearsal has it, a live service never does.
    if ((env.ARCHIE_SETTINGS === 'env') !== (cfg.mode === 'test') || (env.ARCHIE_SETTINGS !== undefined && env.ARCHIE_SETTINGS !== 'env')) return 'HEALTH_ENV_SETTINGS';
    if (!files.every(([name, value]) => env[name] === value) || !asChosen(env)) return 'HEALTH_ENV_FILES';
    const current = await step('DATABASE_CHECK', async () => (await database('database')).connectionString);
    return env.DATABASE_URL === current ? null : 'HEALTH_ENV_DATABASE_URL';
  }

  // lastLook: is given the service as Archil has it right before the update is sent; throwing sends nothing.
  async function updateApp(options, { lastLook } = {}) {
    required(Object.keys(options).every((key) => ['imageId', 'command', 'env'].includes(key))
      && launchCommand(options.command, 'start'));
    saysPeople(options.command);
    const parent = await disk('data');
    const app = await service('app');
    const imageId = options.imageId ?? app.imageId;
    await verifyImage(imageId);
    if (options.env) {
      const { ARCHIL_API_KEY, ARCHIE_KEEPER_URL } = options.env;
      required((cfg.healthOnly
        ? !await healthEnv(options.env, ['ARCHIE_WEB_URL', 'ARCHIE_WATCH_PEOPLE', 'ARCHIE_KEEPER_URL'])
          && options.env.ARCHIE_WATCH_PEOPLE === ''
        : consoleHeld(cfg) ? !CONSOLE_SECRETS.some((name) => name in options.env) : ARCHIL_API_KEY === cfg.runtimeApiKey)
        && asChosen(options.env) && options.env.ARCHIE_WEB_URL === `https://${app.hostname}`);
      if (ARCHIE_KEEPER_URL) required(ARCHIE_KEEPER_URL === `https://${(await service('keeper')).hostname}`);
    }
    if (lastLook) await lastLook(await service('app'));
    await parent.services.update(app.id, options);
  }

  // Live secrets, typed by Luca (deploy/archil-cli.js secrets). Archil doesn't say whether an env update replaces the
  // service's environment or merges into it, and reads never return env, so this one update resends everything create
  // set, rebuilt here from the settings and fresh reads (never from the caller), plus the secrets, with the running
  // image and command: right either way, and nothing else changes.
  // discordKey: whether ARCHIE_DISCORD_KEY must be among them (archil.js says, from the record); otherwise it is refused by name.
  // lastLook: called when everything for the update has been read, right before it is sent; throwing sends nothing.
  async function setAppSecrets(secrets, { discordKey = false, keyless: launch, use, lastLook } = {}) {
    required(use === undefined || (isSecretsUse(use) && usedFile(use) === undefined));
    required(launch === undefined || (!discordKey && isKeyless(`no-discord-key:${launch}`)));
    required(consoleHeld(cfg) && liveSecretProblem(secrets, cfg, { discordKey }) === null, 'SECRETS');
    const parent = await disk('data');
    const app = await service('app');
    await verifyImage(app.imageId);
    required(launchCommand(app.command, 'start') && typeof app.hostname === 'string' && /^[a-z0-9.-]+$/i.test(app.hostname));
    const databaseUrl = await step('DATABASE_CHECK', async () => (await database('database')).connectionString);
    required(typeof databaseUrl === 'string' && databaseUrl.length > 0, 'DATABASE_CHECK');
    // Separate users are the release file's to say. When it says off the name is left out: sent as on, the image would refuse its own
    // file at the next start (live-settings.js never turns them off over an environment that has them on).
    const fileOff = cfg.releaseSettings !== undefined && cfg.env.ARCHIE_SEPARATE_USERS === 'off';
    const env = {
      ...serviceEnv(cfg), DATABASE_URL: databaseUrl, ...HEALTH_FILES, ...(fileOff ? {} : separate), ARCHIE_WEB_URL: `https://${app.hostname}`,
      ...(cfg.keeper ? { ARCHIE_KEEPER_URL: `https://${(await service('keeper')).hostname}` } : {}), ARCHIE_WATCH_PEOPLE: '',
      ...secrets,
    };
    // Archil's answer to a refused update may echo the request, secrets included: only its status and code go on.
    // With the Discord key the image must not be started as one that refuses it.
    // keyless: a new launch id for one that refuses it (archil.js removeDiscordKey).
    // Never with a secrets file: its values would take the place of the ones typed now. use: no file, with the number of this write.
    const keyless = launch ? [`no-discord-key:${launch}`] : discordKey ? [] : app.command.filter(isKeyless);
    const command = [...app.command.filter((part) => !isSecrets(part) && !isKeyless(part)), ...(use ? [`secrets:${use}`] : []), ...keyless];
    saysPeople(command);
    await lastLook?.();
    try {
      await parent.services.update(app.id, { imageId: app.imageId, command, env });
    } catch (error) {
      const cause = { status: Number.isInteger(error?.status) ? error.status : undefined, code: typeof error?.code === 'string' ? error.code : undefined };
      throw new HostingRefusal('SECRETS_UPDATE', { cause }, 'Archil did not accept the secrets update');
    }
  }

  const deployment = Object.freeze({
    preflight,
    buildImage,
    async resumeImage(slot) {
      const item = expected(slot, 'image');
      required(item.source === cfg.source);
      return (await image(slot)).imageId;
    },
    installService,
    pendingServiceAbsent,
    updateApp,
    setAppSecrets,
    // Before any service exists, a recorded image of an older source runs nowhere. It stays recorded as retained
    // (images are never deleted) and the image slot is free for an import of the confirmed source.
    retireUnusedImage() {
      required(Object.keys(SERVICES).every((slot) => !record.entries[slot]) && !record.entries.replacementImage);
      const previous = expected('image', 'image');
      required(previous.source !== cfg.source);
      record.retainImage(previous);
      delete record.entries.image;
    },
    // The images this record made (running, pending and retained), for a read-only diagnose by ID.
    recordedImages() {
      return [...record.retainedImages, ...IMAGES.map((slot) => record.entries[slot]).filter(Boolean)]
        .map(({ id, createdAt }) => ({ id, createdAt }));
    },
    finishImage(promote) {
      const replacement = expected('replacementImage', 'image');
      const previous = expected('image', 'image');
      record.retainImage(promote ? previous : replacement);
      if (promote) record.entries.image = replacement;
      delete record.entries.replacementImage;
    },
    async createDisk(slot, rootAttrs) {
      required(DISKS.includes(slot) && !record.entries[slot]);
      const id = await diskControl.create({ name: names[slot], rootAttrs });
      required(identifier(id));
      await record.checkpoint({ pendingIdentity: { kind: 'disk', name: names[slot], id } });
      const result = await archil.disks.get(id);
      required(result.id === id);
      return { id: remember(slot, 'disk', result).id };
    },
    async createDatabase(slot) {
      required(DATABASES.includes(slot) && !record.entries[slot]);
      return { id: remember(slot, 'database', await postgres.create({ name: names[slot] })).id };
    },
    async getDisk(slot, id) {
      const item = await disk(slot);
      required(item.id === id);
      // On the data disk, besides the vault file, only a release's marker or failure and a day's log: never a dump (getOwnBackups).
      const permittedKey = (key) => slot === 'data' && (SECRETS_NAME.test(key) || DATA_READS.some((pattern) => pattern.test(key))) ? true
        : slot === 'data' || slot === 'restoreDisk' ? key === 'keys.json' || (slot === 'data' && key === 'discord-keys.json')
        : slot === 'backups' && BACKUP_MEMBER.test(key);
      return {
        id: item.id, name: item.name,
        // Through the control host (files API, exec), never S3: see disk-files.js.
        async getObject(key) {
          required(permittedKey(key));
          return diskControl.readFile((await disk(slot)).id, key);
        },
        async putObject(key, value) {
          // Of the data disk the operator writes only a new secrets file, under the name its content gives it.
          const secrets = slot === 'data';
          required(secrets ? isSecretsFile(value) && key === secretsFileName(fingerprintOf(value)) : permittedKey(key));
          const { id: diskId } = await disk(slot);
          required(diskId === id);
          const owner = secrets ? await dataWriter((command) => diskControl.exec(diskId, command)) : DISK_OWNER;
          await writeDiskFile((command) => diskControl.exec(diskId, command), key, value, {
            owner, fence: fence && ((untilMs) => fence.hold(untilMs)),
          });
        },
      };
    },
    /** Reads the service's own backups on the data disk, dump included, to copy them off it (archil.js copyBackups). Nothing else, and no writes. */
    async getOwnBackups(id) {
      required((await disk('data')).id === id);
      return {
        async getObject(key) {
          required(OWN_BACKUP.test(key));
          return diskControl.readFile((await disk('data')).id, key);
        },
      };
    },
    /** Whether the data disk has a backup that a cut-off start left aside. Reads only. */
    async backupLeftAside(id) {
      required((await disk('data')).id === id);
      const { exitCode, stdout } = await diskControl.exec(id, leftAsideCommand());
      const lines = stdout.split('\n').filter(Boolean);
      if (exitCode !== 0 || lines.pop() !== 'listed' || lines.some((line) => line !== 'aside')) throw new Error('The data disk did not list its backups');
      return lines.length > 0;
    },
    /** The database backups on the data disk or the backups disk: [{ name, whole, at, bytes }], at in ms: its newest dump's. Reads names, times and sizes only. */
    async listReleaseBackups(slot, id) {
      required(Object.hasOwn(RELEASE_BACKUP, slot) && (await disk(slot)).id === id);
      const { exitCode, stdout } = await diskControl.exec(id, releaseBackupsCommand(slot));
      const lines = stdout.split('\n').filter(Boolean);
      const found = lines.slice(0, -1).map((line) => RELEASE_BACKUP[slot].exec(line));
      const backups = found.map((match) => match && { name: match[1], whole: match[2] === 'whole', at: slot === 'backups' ? takenAt(match[1]) : Number(match[3]) * 1000, bytes: Number(match[4]) });
      if (exitCode !== 0 || lines.at(-1) !== 'listed' || !backups.every((one) => Number.isFinite(one?.at))) throw new Error('The disk did not list its backups');
      return backups;
    },
    /** Deletes these backups ({ name, at }, as listed) that releases made, whole folders, on the data disk or the backups disk. Which ones: release-backups.js. */
    async dropReleaseBackups(slot, id, backups) {
      required(Object.hasOwn(RELEASE_BACKUP_NAME, slot) && backups.every(({ name }) => RELEASE_BACKUP_NAME[slot].test(name)) && (await disk(slot)).id === id);
      const exec = (command) => diskControl.exec(id, command);
      await dropBackups(exec, { backups, inside: slot === 'data' ? 'backups' : undefined, owner: slot === 'data' ? await dataWriter(exec) : DISK_OWNER,
        fence: fence && ((untilMs) => fence.hold(untilMs)) });
    },
    async getDatabase(slot, id) {
      const item = await database(slot);
      required(item.id === id);
      return { id: item.id, name: item.name, connectionString: item.connectionString };
    },
    async getService(slot, id) {
      const item = await service(slot);
      required(item.id === id);
      const { name, hostname, status, imageId, command } = item;
      return { id, name, hostname, status, imageId, command };
    },
    // Its image, command and the exact time of its last write, from one answer (archil-disk-control.js readService).
    async readServiceWrite(slot, id) {
      const parent = await disk(SERVICES[slot]);
      const item = expected(slot, 'service');
      required(item.id === id && item.diskId === parent.id);
      return diskControl.readService(parent.id, id);
    },
  });

  async function cleanup(state) {
    if (cfg.mode !== 'test' || state.mode !== 'test' || state.pending) throw new Error('Cleanup requires an unambiguous test record');
    for (const [slot, item] of Object.entries(record.entries)) {
      required(Object.hasOwn(created, item.kind));
      await created[item.kind](slot).catch((error) => { if (!missing(error)) throw error; });
    }
    const ownDisks = DISKS.filter((slot) => record.entries[slot]);
    for (const slot of ownDisks) {
      const parent = await disk(slot).catch((error) => { if (!missing(error)) throw error; });
      if (!parent) continue;
      const own = Object.entries(SERVICES).filter(([, owner]) => owner === slot).map(([role]) => record.entries[role]);
      if ((await parent.services.list()).some((item) => !own.some((entry) => entry?.id === item.id && entry.name === item.name && entry.createdAt === timestamp(item.createdAt)))) {
        throw new Error('A recorded disk has an unrecorded service');
      }
    }

    async function remove(slot, read, drop) {
      if (!(slot in record.entries)) return;
      const item = await read(slot).catch((error) => { if (!missing(error)) throw error; });
      if (item) await drop(item);
      delete record.entries[slot];
      delete state[slot];
      await record.write(state);
    }
    // Remove the keeper endpoint first, so the main service cannot wake it.
    for (const slot of ['keeper', 'app']) {
      await remove(slot, service, async (item) => (await disk(SERVICES[slot])).services.delete(item.id));
    }
    // The API does not provide a conditional delete for a backing disk or
    // database. Leave them recorded rather than risk cascading to a resource
    // installed by another operator between a check and a delete.
    return {
      retainedDisks: ownDisks.map((slot) => record.entries[slot]),
      retainedDatabases: DATABASES.map((slot) => record.entries[slot]).filter(Boolean),
      retainedImageIds: [...record.retainedImages, ...IMAGES.map((slot) => record.entries[slot]).filter(Boolean)].map((item) => item.id),
    };
  }

  return { deployment, cleanup };
}
