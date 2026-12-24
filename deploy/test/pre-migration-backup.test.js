// The backup the service takes of itself before it migrates (deploy/pre-migration-backup.js), with stand-ins for the
// database and the capture: no Postgres here. The last test starts deploy/release.js for real against a refused port.
import { FACTS_PATTERN } from '../pg-tls-facts.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { failureCode, preMigrationBackup, preMigrationFailedKey, preMigrationFolder, preMigrationMarkerKey, PRE_MIGRATION_WORST_CASE_MS,
  recordStartFailure, serverMajor } from '../pre-migration-backup.js';
import { HEALTH_WINDOW_MS } from '../health-check.js';
import { vaultIsSealed } from '../own-backup.js';
import { MIGRATION_WORST_CASE_MS } from '../migrate-on-start.js';

const release = (c) => c.repeat(64);
const MIGRATIONS = [{ version: '0001' }, { version: '0002' }, { version: '0003' }];

async function fixture(t, { applied = ['0001', '0002'], vault = '{"k":"sealed"}', capture } = {}) {
  const dataPath = await mkdtemp(join(tmpdir(), 'archie-pre-'));
  t.after(() => rm(dataPath, { recursive: true, force: true }));
  const vaultPath = join(dataPath, 'keys.json');
  if (vault !== null) await writeFile(vaultPath, vault);
  const calls = [];
  const run = (over = {}) => preMigrationBackup({
    databaseUrl: 'postgres://archie:pw-secret@db.example.com:5432/archie?sslmode=verify-full', dataPath, vaultPath,
    release: release('a'), log: () => {},
    connect: async () => { calls.push('connect'); return { close: async () => { calls.push('close'); } }; },
    appliedVersions: async () => applied,
    listMigrations: async () => MIGRATIONS,
    capture: capture ?? (async ({ readVault, output }) => {
      calls.push('capture');
      const v = await readVault();
      await new Promise((resolve, reject) => output().on('error', reject).end('PGDMP-stand-in', resolve));
      return v;
    }),
    ...over,
  });
  return { dataPath, vaultPath, calls, run, backups: join(dataPath, 'backups') };
}

test('pending migrations: the dump, the vault and the marker land on the data disk, private to the service', async (t) => {
  const f = await fixture(t);
  const marker = await f.run();
  assert.deepEqual(marker.pending, ['0003']);
  assert.equal(marker.dump, true);
  assert.equal(marker.vault, true);
  assert.equal(marker.dumpBytes, 'PGDMP-stand-in'.length);
  assert.equal(marker.release, release('a'));
  const folder = join(f.backups, preMigrationFolder(release('a')));
  assert.deepEqual((await readdir(folder)).sort(), ['complete.json', 'database.dump', 'vault.json']);
  assert.equal(await readFile(join(folder, 'vault.json'), 'utf8'), '{"k":"sealed"}');
  assert.deepEqual(JSON.parse(await readFile(join(folder, 'complete.json'), 'utf8')), marker);
  assert.equal((await stat(f.backups)).mode & 0o777, 0o700);
  for (const name of ['complete.json', 'database.dump', 'vault.json']) assert.equal((await stat(join(folder, name))).mode & 0o777, 0o600, name);
  assert.equal(preMigrationMarkerKey(release('a')), `backups/${preMigrationFolder(release('a'))}/complete.json`);
  assert.deepEqual(f.calls, ['connect', 'close', 'capture']);
  // Once it has migrated, a restart asks the database, finds nothing pending and leaves the backup and marker alone.
  f.calls.length = 0;
  assert.deepEqual(await f.run({ appliedVersions: async () => ['0001', '0002', '0003'] }), marker);
  assert.deepEqual(f.calls, ['connect', 'close']);
  assert.deepEqual((await readdir(folder)).sort(), ['complete.json', 'database.dump', 'vault.json']);
});

/** As apps/web/src/vault.js seals an entry. */
function sealedVault(key, name = 'k', value = 'made up') {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'base64'), iv).setAAD(Buffer.from(name));
  return JSON.stringify({ [name]: Buffer.concat([iv, cipher.update(value), cipher.final(), cipher.getAuthTag()]).toString('base64') });
}

test('a start does not vouch for a backup whose vault file holds anything not sealed with its key, and backs up all the same', async (t) => {
  const vaultKey = randomBytes(32).toString('base64');
  const good = sealedVault(vaultKey);
  const value = JSON.parse(good).k;
  assert.equal(vaultIsSealed(vaultKey, good), true);
  assert.equal(vaultIsSealed(vaultKey, '{}'), true);
  for (const bad of ['{"k":"in the clear"}', `{"k":"in the clear","k":"${value}"}`, `{"k":"${value}","x":"in the clear"}`, `{"k":"${value} !"}`, `{"other":"${value}"}`,
    `[${JSON.stringify(value)}]`, '"in the clear"', '12345', 'null', '{"k":{"a":1}}', '{"k":', `${good} `, sealedVault(randomBytes(32).toString('base64'))]) {
    assert.equal(vaultIsSealed(vaultKey, bad), false, bad);
  }
  assert.equal(vaultIsSealed(undefined, good), false);
  const f = await fixture(t, { vault: '{"k":"in the clear"}' });
  const [said, lines] = [[], []];
  assert.equal((await f.run({ vaultKey, taken: (what) => said.push(what), log: (line) => lines.push(line) })).dump, true);
  assert.deepEqual(said, [undefined]);
  assert.ok(lines.some((line) => /not all sealed/.test(line)) && !lines.some((line) => /in the clear/.test(line)));
});

test('a start says what it backed up by digests of what it wrote, not of what is on the disk, and says so when it took nothing', async (t) => {
  const vaultKey = randomBytes(32).toString('base64');
  const sealed = sealedVault(vaultKey);
  const f = await fixture(t, { vault: sealed });
  const said = [];
  const digest = (text) => createHash('sha256').update(text).digest('hex');
  const marker = await f.run({ vaultKey, taken: (what) => said.push(what), sync: async () => {}, move: async (from, to) => {
    await writeFile(join(from, 'database.dump'), 'PGDMP-planted!').catch(() => {}); // another program on the disk, meanwhile
    await rename(from, to);
  } });
  assert.deepEqual(said, [{ createdAt: marker.createdAt, dump: digest('PGDMP-stand-in'), vault: digest(sealed) }]);
  await f.run({ taken: (what) => said.push(what), appliedVersions: async () => ['0001', '0002', '0003'] });
  assert.equal(said[1], null, 'nothing pending: the marker on the disk is not this start\'s');
  const without = await fixture(t, { vault: null });
  await without.run({ taken: (what) => said.push(what) });
  assert.equal(said[2].vault, null);
  await without.run({ taken: (what) => said.push(what), release: release('b'), appliedVersions: async () => [] });
  assert.equal(said[3], null, 'a new database');
  await assert.rejects(f.run({ release: release('c'), taken: () => assert.fail('nothing was taken'), capture: async ({ output }) => { output().on('error', () => {}).destroy(new Error('disk full')); throw new Error('disk full'); } }), /disk full/);
});

const writes = (text) => async ({ readVault, output }) => {
  const vault = await readVault();
  await new Promise((resolve, reject) => output().on('error', reject).end(text, resolve));
  return vault;
};
const dumpAt = (f, ...path) => readFile(join(f.backups, preMigrationFolder(release('a')), ...path, 'database.dump'), 'utf8');

test('a marker never stands in for a backup while migrations are pending', async (t) => {
  const real = { release: release('a'), pending: ['0003'], dump: true, dumpBytes: 3, vault: false, createdAt: '2026-12-01T00:00:00.000Z' };
  for (const [what, marker] of Object.entries({ stale: real, 'without its dump': { ...real, dumpBytes: 999 }, 'nothing was pending': { ...real, pending: [], dump: false, dumpBytes: 0 },
    'claims more pending, no such dump': { ...real, pending: ['0002', '0003'], dumpBytes: 999 }, 'another release': { ...real, release: release('b') } })) {
    const f = await fixture(t, { capture: writes('fresh') });
    const folder = join(f.backups, preMigrationFolder(release('a')));
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'complete.json'), JSON.stringify(marker));
    await writeFile(join(folder, 'database.dump'), 'old');
    assert.equal((await f.run()).dumpBytes, 5, what);
    assert.equal(await dumpAt(f), 'fresh', what);
    assert.ok(!(await readdir(folder)).includes('retry'), what);
    await assert.rejects(f.run({ capture: async () => { throw new Error('no dump'); } }), /no dump/, what);
    assert.equal(await dumpAt(f), 'fresh', what);
  }
});

test('after part of the migrations, the backup from before the first one stays through every retry', async (t) => {
  let applied = ['0001'];
  let now = Date.parse('2026-12-19T06:00:00Z');
  const f = await fixture(t);
  const run = (text, over) => f.run({ appliedVersions: async () => applied, clock: () => (now += 1000), capture: writes(text), ...over });
  const marker = await run('first');
  applied = ['0001', '0002']; // 0002 went in, 0003 failed
  for (const text of ['second', 'third']) {
    assert.deepEqual((await run(text)).pending, ['0003']);
    assert.equal(await dumpAt(f), 'first');
    assert.equal(await dumpAt(f, 'retry'), text);
  }
  await assert.rejects(run('', { capture: async () => { throw new Error('no dump'); } }), /no dump/);
  assert.equal(await dumpAt(f), 'first');
  assert.equal(await dumpAt(f, 'retry'), 'third');
  // The operator reads the same marker as before the retries.
  assert.deepEqual(JSON.parse(await readFile(join(f.dataPath, preMigrationMarkerKey(release('a'))), 'utf8')), marker);
  // A retry counts as recent: two other releases' backups between the first and the last do not push it out.
  now = Date.parse('2026-12-19T05:00:00Z');
  for (const c of ['1', '2']) await run('other', { release: release(c) });
  assert.equal(await dumpAt(f), 'first');
  // Back at the first state, for example after a restore, a fresh backup replaces both.
  applied = ['0001'];
  now = Date.parse('2026-12-20T06:00:00Z');
  await run('again');
  assert.equal(await dumpAt(f), 'again');
  assert.ok(!(await readdir(join(f.backups, preMigrationFolder(release('a'))))).includes('retry'));
});

test('nothing pending, or a new database: no dump, but a marker that says why', async (t) => {
  for (const applied of [['0001', '0002', '0003'], []]) {
    const f = await fixture(t, { applied });
    const marker = await f.run();
    assert.equal(marker.dump, false);
    assert.equal(marker.dumpBytes, 0);
    assert.deepEqual(marker.pending, applied.length ? [] : ['0001', '0002', '0003']);
    assert.ok(!f.calls.includes('capture'));
    assert.deepEqual(await readdir(join(f.backups, preMigrationFolder(release('a')))), ['complete.json']);
  }
});

test('a failed backup leaves no marker and no staging folder, and says only a code', async (t) => {
  const failure = Object.assign(new Error('could not connect to postgres://archie:pw-secret@db.example.com'), { reason: 'PG_DUMP' });
  const f = await fixture(t, { capture: async () => { throw failure; } });
  await assert.rejects(f.run(), (error) => error === failure);
  assert.deepEqual(await readdir(f.backups), []);
  assert.equal(failureCode(failure), 'PG_DUMP');
  assert.equal(failureCode(Object.assign(new Error('x'), { code: 'ECONNREFUSED' })), 'ECONNREFUSED');
  assert.equal(failureCode(new Error('postgres://archie:pw-secret@host')), 'ERROR');
  assert.equal(failureCode({ code: 'postgres://archie:pw-secret@host' }), 'ERROR');
});

test('the backup is bounded: a capture that never ends fails in time and the staging folder goes', async (t) => {
  let aborted = false;
  const f = await fixture(t, { capture: ({ signal }) => new Promise(() => { signal.addEventListener('abort', () => { aborted = true; }); }) });
  await assert.rejects(f.run({ limits: { connectTimeoutMs: 50, checkTimeoutMs: 50, backupTimeoutMs: 50, keep: 2 } }), { code: 'TIMEOUT' });
  assert.ok(aborted, 'pg_dump was not told to stop');
  assert.deepEqual(await readdir(f.backups), []);
  const g = await fixture(t);
  await assert.rejects(g.run({ connect: () => new Promise(() => {}), limits: { connectTimeoutMs: 50, checkTimeoutMs: 50, backupTimeoutMs: 50, keep: 2 } }), { code: 'TIMEOUT' });
  // ready() waits through the backup's worst case, then the migration's.
  assert.ok(HEALTH_WINDOW_MS >= PRE_MIGRATION_WORST_CASE_MS + MIGRATION_WORST_CASE_MS);
});

test('only the newest two backups with a dump, and two without, are kept; leftovers are cleared', async (t) => {
  const f = await fixture(t);
  await mkdir(join(f.backups, '.pending-old'), { recursive: true });
  await mkdir(join(f.backups, 'pre-0000000000000000'), { recursive: true }); // no marker: an interrupted move
  let now = Date.parse('2026-12-19T06:00:00Z');
  for (const c of ['1', '2', '3']) await f.run({ release: release(c), clock: () => (now += 1000) });
  for (const c of ['4', '5', '6']) await preMigrationBackup({ databaseUrl: 'postgres://x', dataPath: f.dataPath, vaultPath: f.vaultPath,
    release: release(c), clock: () => (now += 1000), log: () => {}, connect: async () => ({ close: async () => {} }),
    appliedVersions: async () => ['0001', '0002', '0003'], listMigrations: async () => MIGRATIONS });
  assert.deepEqual((await readdir(f.backups)).sort(),
    ['2', '3', '5', '6'].map((c) => preMigrationFolder(release(c))).sort());
});

test('a failed tidy-up never fails the start, and the backups folder is made private again', async (t) => {
  const f = await fixture(t);
  await mkdir(f.backups, { recursive: true, mode: 0o755 });
  await chmod(f.backups, 0o755);
  const logged = [];
  const marker = await f.run({ log: (line) => logged.push(line), tidy: async () => { throw Object.assign(new Error('postgres://pw-secret'), { code: 'EACCES' }); } });
  assert.equal(marker.dump, true);
  assert.ok(logged.includes('start: old pre-migration backups not tidied (EACCES)'), logged.join('\n'));
  assert.ok(!logged.join('\n').includes('pw-secret'));
  assert.equal((await stat(f.backups)).mode & 0o777, 0o700);
});

test('release.js migrates nothing when the backup fails, and prints no connection string', async (t) => {
  const dataPath = await mkdtemp(join(tmpdir(), 'archie-pre-start-'));
  t.after(() => rm(dataPath, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../release.js', import.meta.url));
  // A pg_dump stand-in that only says its version, ahead of any real one.
  const bin = join(dataPath, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'pg_dump'), '#!/bin/sh\necho "pg_dump (PostgreSQL) 17.6 (Debian 17.6-0+deb13u1)"\n', { mode: 0o755 });
  const env = { ARCHIE_SETTINGS: 'env', PATH: `${bin}:${process.env.PATH}`, DATABASE_URL: 'postgres://archie:pw-secret@127.0.0.1:1/archie',
    ARCHIE_VAULT_FILE: join(dataPath, 'keys.json'), ARCHIE_LOG_DIR: join(dataPath, 'logs') };
  const result = await promisify(execFile)(process.execPath, [script, 'start', release('e')], { env, timeout: 60_000 })
    .then(() => ({ code: 0, stderr: '' }), (error) => ({ code: error.code, stderr: String(error.stderr) }));
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /Pre-migration backup failed \(ECONNREFUSED\); nothing was migrated/);
  assert.doesNotMatch(result.stderr, /pw-secret|127\.0\.0\.1|Database migration failed|schema up to date/);
  // Only failed.json, for the operator's diagnose: the step and a code, never the address.
  assert.deepEqual(await readdir(join(dataPath, 'backups', preMigrationFolder(release('e')))), ['failed.json']);
  const failed = JSON.parse(await readFile(join(dataPath, preMigrationFailedKey(release('e'))), 'utf8'));
  assert.match(failed.facts, FACTS_PATTERN, 'fixed words about the TLS setup, kept with the failure');
  assert.deepEqual({ ...failed, at: undefined, facts: undefined }, { release: release('e'), step: 'backup', reason: 'ECONNREFUSED', detail: 'ECONNREFUSED', at: undefined, facts: undefined });
  assert.doesNotMatch(JSON.stringify(failed), /pw-secret|127\.0\.0\.1/);
  // The day log on the data disk says the same before the service ever runs: the release, pg_dump's version, the stop.
  const [day] = await readdir(join(dataPath, 'logs'));
  assert.match(day, /^\d{4}-\d{2}-\d{2}\.log$/);
  assert.equal((await stat(join(dataPath, 'logs', day))).mode & 0o777, 0o600);
  const lines = (await readFile(join(dataPath, 'logs', day), 'utf8')).trim().split('\n');
  assert.ok(lines.every((line) => /^\d{4}-\d{2}-\d{2}T[\d:.]+Z start: /.test(line)), lines.join('\n'));
  const said = lines.map((line) => line.replace(/^\S+ /, ''));
  const factsLine = said.findIndex((line) => line.startsWith('start: database tools tls: '));
  assert.ok(factsLine > 0, 'the TLS facts are in the day log');
  assert.match(said[factsLine].slice('start: database tools tls: '.length), FACTS_PATTERN);
  assert.deepEqual(said.filter((_, i) => i !== factsLine), [
    `start: release ${'e'.repeat(16)} starting`,
    'start: pg_dump version 17',
    'start: Pre-migration backup failed (ECONNREFUSED); nothing was migrated',
  ]);
  assert.doesNotMatch(lines.join('\n'), /pw-secret|127\.0\.0\.1/);
});

test('a backup that can not be put in place, or a crash while it is, never costs the one before it', async (t) => {
  const eio = () => Object.assign(new Error('disk'), { code: 'EIO' });
  const partly = async () => ['0001', '0002'];
  // The same state again (the release's folder is replaced), and a second retry after part of the migrations (retry/ is).
  for (const path of [[], ['retry']]) {
    const f = await fixture(t);
    const folder = join(f.backups, preMigrationFolder(release('a')));
    const at = join(folder, ...path);
    await f.run({ appliedVersions: async () => ['0001'], capture: writes('first') });
    const again = (text, over) => f.run({ appliedVersions: path.length ? partly : async () => ['0001'], capture: writes(text), ...over });
    if (path.length) await again('good');
    const good = path.length ? 'good' : 'first';
    const intact = async (what) => {
      assert.equal(await dumpAt(f, ...path), good, what);
      if (path.length) assert.equal(await dumpAt(f), 'first', what);
      assert.ok(JSON.parse(await readFile(join(at, 'complete.json'), 'utf8')).dump, what);
    };
    for (const failing of [1, 2]) {
      let n = 0;
      await assert.rejects(again('new', { move: async (from, to) => { if (++n === failing) throw eio(); await rename(from, to); } }), { code: 'EIO' });
      await intact(`rename ${failing} failed`);
      assert.deepEqual((await readdir(f.backups)).filter((name) => name.startsWith('.')), []);
    }
    // Cut off between the two renames; the start after it also fails, with and without a failed.json in the way.
    const aside = join(at, '..', `.replaced-${path[0] ?? preMigrationFolder(release('a'))}`);
    for (const note of [false, true]) {
      await rename(at, aside);
      if (note) { await mkdir(at); await writeFile(join(at, 'failed.json'), '{}'); }
      await assert.rejects(again('', { connect: async () => { throw eio(); } }), { code: 'EIO' });
      await intact('cut off');
    }
    // Both renames work but a parent folder can't be synced: the new one may not be on the disk, so the old one stays,
    // also when the next start still can't sync. Once it can, the new one is complete and the old one goes.
    for (const failing of path.length ? [folder, f.backups] : [f.backups]) {
      const sync = async (what) => { if (what === failing) throw eio(); };
      await cp(at, join(f.dataPath, 'copy'), { recursive: true });
      for (let start = 0; start < 2; start++) {
        await assert.rejects(again('unsynced', { sync }), { code: 'EIO' });
        assert.equal(await readFile(join(aside, 'database.dump'), 'utf8'), good, `start ${start} without a sync`);
        assert.ok(JSON.parse(await readFile(join(aside, 'complete.json'), 'utf8')).dump);
      }
      await assert.rejects(again('', { connect: async () => { throw eio(); } }), { code: 'EIO' });
      assert.equal(await dumpAt(f, ...path), 'unsynced');
      await assert.rejects(readdir(aside), { code: 'ENOENT' });
      await rm(at, { recursive: true });
      await rename(join(f.dataPath, 'copy'), at);
    }
    // Cut off after the second rename: the new one is complete, so the old one goes.
    await cp(at, aside, { recursive: true });
    await recordStartFailure({ dataPath: f.dataPath, release: release('a'), step: 'migrate', error: eio() });
    await again('new');
    assert.equal(await dumpAt(f, ...path), 'new');
    assert.deepEqual((await readdir(folder)).sort(), ['complete.json', 'database.dump', ...path, 'vault.json']);
    assert.deepEqual(await readdir(f.backups), [preMigrationFolder(release('a'))]);
  }
});

test('release.js migrates nothing on a retry whose backup fails, whatever marker is there', { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  const { MIGRATIONS_DIR, connect, migrateUp } = await import('@archie/db');
  const name = `retry_test_${randomBytes(8).toString('hex')}`;
  const admin = await connect(process.env.TEST_DATABASE_URL);
  t.after(async () => { try { await admin.query(`DROP DATABASE IF EXISTS ${name}`); } finally { await admin.close(); } });
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.pathname = `/${name}`;
  const dataPath = await mkdtemp(join(tmpdir(), 'archie-pre-retry-'));
  t.after(() => rm(dataPath, { recursive: true, force: true }));
  // The real schema, part of the way: every later migration is pending.
  const dir = join(dataPath, 'migrations');
  await mkdir(dir);
  for (const file of await readdir(MIGRATIONS_DIR)) if (file.slice(0, 4) <= '0015') await cp(join(MIGRATIONS_DIR, file), join(dir, file));
  const inDatabase = async (what) => { const db = await connect(url.href); try { return await what(db); } finally { await db.close(); } };
  const versions = () => inDatabase(async (db) => (await db.query('SELECT version FROM schema_migrations ORDER BY version')).rows.map((r) => r.version));
  await inDatabase((db) => migrateUp(db, { dir }));
  const before = await versions();
  const folder = join(dataPath, 'backups', preMigrationFolder(release('e')));
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'complete.json'), JSON.stringify({ release: release('e'), pending: ['0016'], dump: true, dumpBytes: 3, vault: false }));
  await writeFile(join(folder, 'database.dump'), 'old');
  const bin = join(dataPath, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'pg_dump'), '#!/bin/sh\n[ "$1" = --version ] && echo "pg_dump (PostgreSQL) 99.0" && exit 0\nexit 1\n', { mode: 0o755 });
  const env = { ARCHIE_SETTINGS: 'env', PATH: `${bin}:${process.env.PATH}`, DATABASE_URL: url.href, ARCHIE_VAULT_FILE: join(dataPath, 'keys.json'), ARCHIE_LOG_DIR: join(dataPath, 'logs') };
  const stderr = await promisify(execFile)(process.execPath, [fileURLToPath(new URL('../release.js', import.meta.url)), 'start', release('e')], { env, timeout: 30_000 })
    .then(() => 'it started', (error) => String(error.stderr));
  assert.deepEqual(await versions(), before);
  assert.match(stderr, /Pre-migration backup failed \(PG_DUMP.*nothing was migrated/);
});

test('the server\'s major version goes to the start log; a stand-in or a refusal gives none', async (t) => {
  const answer = (value) => ({ query: async (sql) => { assert.equal(sql, 'SHOW server_version_num'); return { rows: [{ server_version_num: value }] }; } });
  assert.equal(await serverMajor(answer('180001')), 18);
  assert.equal(await serverMajor(answer('170006')), 17);
  assert.equal(await serverMajor(answer('nonsense')), null);
  assert.equal(await serverMajor({ query: async () => { throw new Error('denied'); } }), null);
  assert.equal(await serverMajor({}), null);
  const f = await fixture(t);
  const lines = [];
  await f.run({ log: (line) => lines.push(line), connect: async () => ({ ...answer('180001'), close: async () => {} }) });
  assert.equal(lines[0], 'start: database server version 18');
});

test('failed.json keeps a pg_dump refusal\'s class, stays private, and a later backup for the release replaces it', async (t) => {
  const f = await fixture(t);
  const { dataPath } = f;
  const refusal = Object.assign(new Error('pg_dump: error: aborting because of server version mismatch, host db.internal pw-secret'),
    { toolName: 'pg_dump', toolExit: 1, toolClass: 'version-mismatch' });
  const failed = await recordStartFailure({ dataPath, release: release('f'), step: 'backup', error: refusal, clock: () => 0 });
  assert.deepEqual(failed, { release: release('f'), step: 'backup', reason: 'ERROR', detail: 'pg_dump exit 1, version-mismatch', at: '1970-01-01T00:00:00.000Z' });
  const file = join(dataPath, preMigrationFailedKey(release('f')));
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(join(dataPath, 'backups', preMigrationFolder(release('f'))))).mode & 0o777, 0o700);
  assert.doesNotMatch(await readFile(file, 'utf8'), /pw-secret|db\.internal|server version/);
  await assert.rejects(recordStartFailure({ dataPath, release: release('f'), step: 'other', error: refusal }), /Unknown start step/);
  // A restart that gets through replaces the folder: the marker, and no stale failure.
  await f.run({ release: release('f') });
  assert.deepEqual((await readdir(join(dataPath, 'backups', preMigrationFolder(release('f'))))).sort(), ['complete.json', 'database.dump', 'vault.json']);
});

test('a pg_dump older than the server stops the backup before it runs, naming both majors and nothing else', async (t) => {
  const answer = (value) => async () => ({ query: async () => ({ rows: [{ server_version_num: value }] }), close: async () => {} });
  const f = await fixture(t);
  const error = await f.run({ dumpMajor: 17, connect: answer('180001') }).then(() => null, (e) => e);
  assert.ok(error);
  assert.equal(failureCode(error), 'PG_DUMP');
  assert.ok(!f.calls.includes('capture'));
  assert.deepEqual(await readdir(f.backups), []);
  const failed = await recordStartFailure({ dataPath: f.dataPath, release: release('a'), step: 'backup', error, clock: () => 0 });
  assert.equal(failed.reason, 'PG_DUMP');
  assert.equal(failed.detail, 'pg_dump 17, server 18, version-mismatch');
  // Same or newer pg_dump, an unknown version on either side, or nothing to dump: the backup goes on as before.
  for (const [dumpMajor, server] of [[18, '180001'], [19, '180001'], [null, '180001'], [17, 'nonsense']]) {
    const g = await fixture(t);
    assert.equal((await g.run({ dumpMajor, connect: answer(server) })).dump, true, `${dumpMajor} ${server}`);
  }
  const fresh = await fixture(t, { applied: [] });
  assert.equal((await fresh.run({ dumpMajor: 17, connect: answer('180001') })).dump, false);
});
