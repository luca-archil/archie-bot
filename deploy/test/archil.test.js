import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createArchilDeployment, deploymentRecord } from '../archil.js';

const image = (digit) => `ghcr.io/example/archie@sha256:${digit.repeat(64)}`;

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
  let failCreate = false;
  let healthyImage;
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
          async update(id, options) { updates.push(options); Object.assign(services.get(id), options); },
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
      const database = { id: 'database-id', name, connectionString: 'postgresql://stand-in/fixture' };
      calls.push('database');
      databases.set(database.id, database);
      return database;
    },
    async get(id) { return databases.get(id); },
  };
  const maintenance = {
    async backup() { calls.push('backup'); },
    async migrate() { calls.push('migrate'); },
    async restore({ backup }) { calls.push(`restore:${backup}`); },
  };
  const make = () => createArchilDeployment({
    archil, postgres, record, maintenance, region: 'aws-us-west-2',
    checkHealth: async () => services.get('svc-archie').imageId === healthyImage,
  });
  return { make, calls, updates, services, disks, record, path, fail: () => { failCreate = true; },
    healthy: (id) => { healthyImage = id; } };
}

test('creation resumes from recorded IDs and keeps keeper settings and the record free of secrets', async (t) => {
  const f = await fixture(t);
  const settings = { source: image('a'), env: { ARCHIL_API_KEY: 'stand-in-host-key' } };
  assert.deepEqual(await f.make().create(settings), {
    origin: 'https://archie.example.com', keeperOrigin: 'https://archie-keeper.example.com',
  });
  await f.make().create(settings);
  assert.deepEqual(f.calls, ['disk:archie-data', 'disk:archie-backups', 'database', 'build', 'migrate', 'install:archie', 'disk:archie-keeper', 'install:archie-keeper']);
  assert.deepEqual(f.services.get('svc-archie-keeper').env, { ARCHIE_HEALTH_URL: 'https://archie.example.com/healthz' });
  assert.equal(f.updates[0].env.ARCHIE_WATCH_PEOPLE, '');
  assert.doesNotMatch(await readFile(f.path, 'utf8'), /stand-in-host-key|postgresql/);
});

test('an unclear create answer is recorded and never makes a second disk', async (t) => {
  const f = await fixture(t);
  f.fail();
  await assert.rejects(f.make().create({ source: image('a') }), /unclear answer/);
  await assert.rejects(f.make().create({ source: image('a') }), /recorded incomplete data/);
  assert.deepEqual(f.calls, ['disk:archie-data']);
});

test('update backs up and migrates, leaves service settings intact, and rolls back an unhealthy image', async (t) => {
  const f = await fixture(t);
  await f.make().create({ source: image('a'), keeper: false });
  f.healthy(image('a'));
  await assert.rejects(f.make().update({ source: image('b') }), /old image was restored/);
  assert.deepEqual(f.calls.slice(-3), ['build', 'backup', 'migrate']);
  assert.deepEqual(f.updates.slice(-2), [{ imageId: image('b') }, { imageId: image('a') }]);
  f.healthy(image('b'));
  await f.make().update({ source: image('b') });
  assert.equal((await f.make().status()).origin, 'https://archie.example.com');
  assert.equal((await f.record.read()).image, image('b'));
});

test('a recorded ID with a different name refuses restore', async (t) => {
  const f = await fixture(t);
  await f.make().create({ source: image('a'), keeper: false });
  f.disks.get('disk-archie-backups').name = 'someone-elses';
  await assert.rejects(f.make().restore('2026-12-16T12-00-00-000Z'), /does not match archie-backups/);
});
