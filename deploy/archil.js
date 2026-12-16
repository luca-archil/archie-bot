// Operator-side deployment. All resource calls are supplied by the caller.
import { open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const names = { data: 'archie-data', backups: 'archie-backups', keeperDisk: 'archie-keeper', database: 'archie-db', app: 'archie', keeper: 'archie-keeper', restoreDisk: 'archie-restore-data', restoreDatabase: 'archie-restore-db' };
const dataPath = '/mnt/archil';
const backupsPath = '/mnt/archie-backups';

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
function verify(resource, id, name) {
  if (!resource || resource.id !== id || resource.name !== name) throw new Error(`Recorded resource does not match ${name}`);
  return resource;
}
const revision = (id, phase) => createHash('sha256').update(id).update(':').update(phase).digest('hex');
const command = (entry, build) => ['node', 'deploy/release.js', entry, build];
const imageRef = (source) => {
  if (typeof source !== 'string' || !/^[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}$/i.test(source)) {
    throw new Error('Use an OCI image reference pinned by digest');
  }
  return source;
};

export function createArchilDeployment({ archil, postgres, record, maintenance, checkHealth, region }) {
  async function state() {
    const value = await record.read();
    if (value.region && value.region !== region) throw new Error('Deployment record belongs to a different region');
    if (value.pending) throw new Error(`Resolve the recorded incomplete ${value.pending} operation before continuing`);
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
    await record.write(value);
    return id;
  }

  const getDisk = async (value, key) => verify(await archil.disks.get(value[key]), value[key], names[key]);
  const getDatabase = async (value, key = 'database') => verify(await postgres.get(value[key]), value[key], names[key]);
  const getService = async (disk, value, key) => verify(await disk.services.get(value[key]), value[key], names[key]);

  const newDisk = async (key) => (await archil.disks.create({ name: names[key], rootAttrs: { uid: 1000, gid: 1000, mode: 0o700 } })).disk.id;
  const newDatabase = async (key) => (await postgres.create({ name: names[key] })).id;
  async function ready(disk, value, key, image, entry, phase) {
    const build = revision(image, phase);
    const service = await getService(disk, value, key);
    if (service.imageId !== image || service.command?.join(' ') !== command(entry, build).join(' ') || !await checkHealth(endpoint(service), build)) {
      throw new Error('Expected revision did not become healthy');
    }
    return endpoint(service);
  }
  async function create({ source, registryAuth, env = {}, keeper = false }) {
    const pinned = imageRef(source);
    const value = await state();
    if (value.source && value.source !== pinned) throw new Error('Use update to change the installed image');
    value.source = pinned;
    if (value.keeperDisk && !keeper) throw new Error('Resume creation with the recorded keeper');
    await allocate(value, 'data', () => newDisk('data'));
    const data = await getDisk(value, 'data');
    await allocate(value, 'backups', () => newDisk('backups'));
    const backups = await getDisk(value, 'backups');
    await allocate(value, 'database', () => newDatabase('database'));
    const database = await getDatabase(value);
    await allocate(value, 'image', async () => (await archil.images.build({ source: pinned, registryAuth })).imageId);
    const baseEnv = {
      DATABASE_URL: database.connectionString,
      ARCHIE_VAULT_FILE: `${dataPath}/keys.json`,
      ARCHIE_LOG_DIR: `${dataPath}/logs`,
      ARCHIE_BACKUP_DIR: backupsPath,
    };
    if (!value.app) await maintenance.migrate(database.connectionString);
    const service = { imageId: value.image, port: 8080, authMode: 'public', stopSignal: 'SIGTERM', stopTimeoutSeconds: 30 };
    await allocate(value, 'app', async () => (await data.services.install({
      ...service, name: names.app, command: command('start', revision(value.image, 'initial')), env: baseEnv,
      mounts: [{ diskId: data.id, path: dataPath }, { diskId: backups.id, path: backupsPath }],
    })).id);
    const app = await getService(data, value, 'app');
    const origin = endpoint(app);
    let keeperOrigin;
    if (keeper) {
      await allocate(value, 'keeperDisk', () => newDisk('keeperDisk'));
      const disk = await getDisk(value, 'keeperDisk');
      await allocate(value, 'keeper', async () => (await disk.services.install({
        ...service, name: names.keeper, command: command('keeper', revision(value.image, 'keeper')), env: { ARCHIE_HEALTH_URL: `${origin}/healthz` },
      })).id);
      keeperOrigin = value.configured ? endpoint(await getService(disk, value, 'keeper'))
        : await ready(disk, value, 'keeper', value.image, 'keeper', 'keeper');
    }
    if (!value.configured) {
      await data.services.update(app.id, { command: command('start', revision(value.image, 'app')), env: {
        ...env, ...baseEnv, ARCHIE_WEB_URL: origin, ...(keeperOrigin ? { ARCHIE_KEEPER_URL: keeperOrigin } : {}),
        ARCHIE_WATCH_PEOPLE: '',
      } });
      await ready(data, value, 'app', value.image, 'start', 'app');
      value.configured = true;
      await record.write(value);
    }
    return { origin, keeperOrigin };
  }

  async function update({ source, registryAuth, migrationPolicy }) {
    const pinned = imageRef(source);
    const value = await state();
    if (!value.configured) throw new Error('Finish creating the service before updating');
    if (pinned === value.source && !value.replacementImage) return;
    if (migrationPolicy !== 'backward-compatible') throw new Error('Image rollback requires backward-compatible migrations');
    if (value.replacementSource && pinned !== value.replacementSource) throw new Error('Finish the recorded update before selecting another image');
    const data = await getDisk(value, 'data');
    const backups = await getDisk(value, 'backups');
    const db = await getDatabase(value);
    const app = await getService(data, value, 'app');
    const origin = endpoint(app);
    if (app.imageId !== value.image && app.imageId !== value.replacementImage) {
      throw new Error('Running image does not match deployment record');
    }
    if (!value.replacementImage) {
      value.replacementSource = pinned;
      await allocate(value, 'replacementImage', async () => (await archil.images.build({ source: pinned, registryAuth })).imageId);
    }
    if (app.imageId === value.image) {
      await maintenance.backup({ data, backups, databaseUrl: db.connectionString });
      await maintenance.migrate(db.connectionString);
    }
    try {
      if (app.imageId !== value.replacementImage) await data.services.update(app.id, {
        imageId: value.replacementImage, command: command('start', revision(value.replacementImage, 'app')),
      });
      if (await ready(data, value, 'app', value.replacementImage, 'start', 'app') !== origin) throw new Error('Service address changed');
    } catch {
      await data.services.update(app.id, { imageId: value.image, command: command('start', revision(value.image, 'app')) });
      if (await ready(data, value, 'app', value.image, 'start', 'app') !== origin) throw new Error('Rollback service address changed');
      delete value.replacementImage;
      delete value.replacementSource;
      await record.write(value);
      throw new Error('Update failed and the old image was restored');
    }
    value.source = pinned;
    value.image = value.replacementImage;
    delete value.replacementImage;
    delete value.replacementSource;
    await record.write(value);
  }

  async function status() {
    const value = await record.read();
    if (value.region && value.region !== region) throw new Error('Deployment record belongs to a different region');
    const data = value.data ? await getDisk(value, 'data') : null;
    const app = data && value.app ? await getService(data, value, 'app') : null;
    return { recorded: value, ...(app ? { origin: endpoint(app), serviceStatus: app.status } : {}) };
  }

  async function restore(backup) {
    if (!/^\d{4}-\d{2}-\d{2}T[\d-]+Z$/.test(backup)) throw new Error('Use a recorded backup name');
    const value = await state();
    if (value.restoreComplete === backup) return { diskId: value.restoreDisk, databaseId: value.restoreDatabase };
    if (value.restoreFrom && value.restoreFrom !== backup) throw new Error('Use a separate record to restore another backup');
    const backups = await getDisk(value, 'backups');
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

  return { create, update, status, restore };
}
