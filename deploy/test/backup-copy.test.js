// The backups the service takes of itself, copied off its disk (archil-maintenance.js copyBackup), and the proof that such a copy restores:
// a made-up database, the service's own backup step, the sealed copy, and a restore of it into an empty database. Nothing here is real data.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { appliedVersions, applyRuntimeLayout, connect, listMigrations, migrateUp } from '@archie/db';
import { openVault } from '../../apps/web/src/vault.js';
import { createMaintenance } from '../archil-maintenance.js';
import { preMigrationBackup, preMigrationFolder } from '../pre-migration-backup.js';

const testUrl = process.env.TEST_DATABASE_URL;
const release = 'a'.repeat(64);
const folder = `backups/${preMigrationFolder(release)}`;
const missing = () => Object.assign(new Error('not found'), { status: 404 });
const newKey = () => randomBytes(32).toString('base64');

/** A disk in memory that says what was read and written. */
function memoryDisk(files = new Map()) {
  const reads = [];
  const writes = [];
  return { files, reads, writes,
    async getObject(key) { reads.push(key); if (!files.has(key)) throw missing(); return Buffer.from(files.get(key)); },
    async putObject(key, value) { writes.push(key); files.set(key, Buffer.from(value)); } };
}
/** The data disk as the copy may see it: reads, and no way to write. */
const readsOf = (path) => ({
  async getObject(key) { return readFile(join(path, key)).catch((error) => { throw error.code === 'ENOENT' ? missing() : error; }); },
});

const DUMP = Buffer.from('PGDMP made-up dump');
const CREATED = '2026-12-23T06:54:31.061Z';
const NAME = '2026-12-23T06-54-31-061Z';
const VAULT = Buffer.from('{"k":"sealed"}');
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
/** What the update recorded from the launcher of the start that took it. */
const expected = [{ release, createdAt: CREATED, dump: digest(DUMP), vault: digest(VAULT) }];
function ownBackup({ marker = {}, dump = DUMP, vault = Buffer.from('{"k":"sealed"}'), at = folder } = {}) {
  return memoryDisk(new Map([
    [`${at}/complete.json`, JSON.stringify({ release, pending: ['0042'], dump: true, dumpBytes: DUMP.length, vault: true, createdAt: CREATED, ...marker })],
    ...(dump ? [[`${at}/database.dump`, dump]] : []), ...(vault ? [[`${at}/vault.json`, vault]] : []),
  ]));
}

test('a backup is copied sealed, under the time it was taken, with its completion mark last; again, the copy is checked and nothing is written', async () => {
  const { copyBackup, checkBackup } = createMaintenance({ backupKey: newKey() });
  for (const at of [folder, `${folder}/retry`]) {
    const [from, backups] = [ownBackup({ at }), memoryDisk()];
    assert.deepEqual(await copyBackup({ from, backups, folder: at, release, expected }), { backup: NAME, createdAt: CREATED, copied: true, restorable: true });
    assert.deepEqual(backups.writes, [`${NAME}/database.dump`, `${NAME}/vault.json`, `${NAME}/complete.json`]);
    for (const [name, text] of [['database.dump', 'made-up'], ['vault.json', 'sealed']]) assert.equal(backups.files.get(`${NAME}/${name}`).includes(text), false, `${name} leaves sealed`);
    assert.deepEqual(await checkBackup({ backups, backup: NAME }), { dump: DUMP, vault: Buffer.from('{"k":"sealed"}') });
    assert.deepEqual(await copyBackup({ from, backups, folder: at, release, expected }), { backup: NAME, createdAt: CREATED, copied: false, restorable: true });
    assert.equal(backups.writes.length, 3);
    assert.deepEqual(from.writes, []);
  }
});

test('the newest copy to keep is one that opens and that restore takes; only a copy with a release in its sealed mark is a release\'s', async () => {
  const maintenance = createMaintenance({ backupKey: newKey() });
  const at = (day) => ({ iso: `2026-12-${day}T06:54:31.061Z`, name: `2026-12-${day}T06-54-31-061Z` });
  const [good, unverified, damaged] = [at('10'), at('11'), at('12')];
  const backups = memoryDisk();
  for (const [one, vouched] of [[good, true], [unverified, false], [damaged, true]]) {
    await maintenance.copyBackup({ from: ownBackup({ marker: { createdAt: one.iso } }), backups, folder, release, expected: vouched ? [{ ...expected[0], createdAt: one.iso }] : [] });
  }
  const dump = backups.files.get(`${damaged.name}/database.dump`);
  dump[dump.length - 1] ^= 1;
  const copies = [damaged, unverified, good].map(({ name }) => ({ name }));
  assert.equal(await maintenance.newestRestorable({ backups, copies }), copies[2]);
  assert.equal(await maintenance.newestRestorable({ backups, copies: copies.slice(0, 2) }), null);
  assert.equal(await createMaintenance({ backupKey: newKey() }).newestRestorable({ backups, copies }), null);
  assert.equal(await maintenance.releaseOf({ backups, backup: good.name }), release);
  assert.equal(await maintenance.releaseOf({ backups, backup: at('13').name }), null, 'no mark');
  assert.equal(await createMaintenance({ backupKey: newKey() }).releaseOf({ backups, backup: good.name }), null);
  const mark = `${good.name}/complete.json`;
  for (const said of [null, 'b'.repeat(64)]) {
    const changed = memoryDisk(new Map(backups.files));
    changed.files.set(mark, Buffer.from(JSON.stringify({ ...JSON.parse(backups.files.get(mark)), release: said })));
    assert.equal(await maintenance.releaseOf({ backups: changed, backup: good.name }), null);
  }
});

test('no backup, or a start with nothing to back up, copies nothing', async () => {
  const { copyBackup } = createMaintenance({ backupKey: newKey() });
  for (const from of [memoryDisk(), ownBackup({ marker: { dump: false, dumpBytes: 0, vault: false }, dump: null, vault: null })]) {
    const backups = memoryDisk();
    assert.equal(await copyBackup({ from, backups, folder, release }), null);
    assert.deepEqual([backups.reads, backups.writes], [[], []]);
  }
});

test('a backup that is not whole, not this release\'s, or replaced while it is read is not copied', async () => {
  const { copyBackup } = createMaintenance({ backupKey: newKey() });
  const replaced = ownBackup();
  const read = replaced.getObject;
  replaced.getObject = async (key) => {
    const bytes = await read(key);
    if (key.endsWith('database.dump')) replaced.files.set(`${folder}/complete.json`, replaced.files.get(`${folder}/complete.json`).replace('31.061', '59.000'));
    return bytes;
  };
  for (const [from, why] of [
    [ownBackup({ marker: { release: 'b'.repeat(64) } }), /another release/],
    [ownBackup({ marker: { dump: 'yes' } }), /Invalid pre-migration marker/],
    [ownBackup({ marker: { createdAt: '../2026' } }), /Invalid pre-migration marker/],
    [ownBackup({ dump: DUMP.subarray(0, -1) }), /not whole/],
    [ownBackup({ dump: Buffer.from('X'.repeat(DUMP.length)) }), /not whole/],
    [ownBackup({ dump: null }), /not found/],
    [ownBackup({ vault: null }), /not found/],
    [ownBackup({ vault: Buffer.from('{"k":') }), SyntaxError],
    [replaced, /replaced while it was read/],
  ]) {
    const backups = memoryDisk();
    await assert.rejects(copyBackup({ from, backups, folder, release }), why);
    assert.deepEqual(backups.writes, []);
  }
  const from = ownBackup();
  await assert.rejects(createMaintenance({ backupKey: null }).copyBackup({ from, backups: memoryDisk(), folder, release }), { reason: 'BACKUP_KEY' });
  assert.deepEqual(from.reads, [], 'without a key to seal it, no dump is read');
});

test('a copy that is already there and is not the same is reported and left alone; one cut off before its mark is written again', async () => {
  const backupKey = newKey();
  const { copyBackup } = createMaintenance({ backupKey });
  const backups = memoryDisk();
  await copyBackup({ from: ownBackup(), backups, folder, release, expected });
  const whole = new Map(backups.files);
  const other = Buffer.from(DUMP).fill('y', 6);
  await assert.rejects(copyBackup({ from: ownBackup({ dump: other }), backups, folder, release }), /not the same/);
  await assert.rejects(copyBackup({ from: ownBackup({ vault: Buffer.from('{"k":"other"}') }), backups, folder, release }), /not the same/);
  await assert.rejects(createMaintenance({ backupKey: newKey() }).copyBackup({ from: ownBackup(), backups, folder, release }), /different backup key/);
  assert.deepEqual(backups.files, whole);
  assert.equal(backups.writes.length, 3);
  // Damaged on its way to the disk: the read back says so.
  const lossy = memoryDisk();
  const put = lossy.putObject;
  lossy.putObject = (key, value) => put(key, key.endsWith('database.dump') ? value.subarray(0, -1) : value);
  await assert.rejects(copyBackup({ from: ownBackup(), backups: lossy, folder, release }));
  backups.files.delete(`${NAME}/complete.json`);
  assert.deepEqual(await copyBackup({ from: ownBackup(), backups, folder, release, expected }), { backup: NAME, createdAt: CREATED, copied: true, restorable: true });
});

test('without the launcher\'s word a copy is kept but restore refuses it; bytes other than the vouched ones are not copied at all', async () => {
  const { copyBackup, checkBackup, checkCopy, restore } = createMaintenance({ backupKey: newKey() });
  for (const word of [undefined, [], [{ release, createdAt: CREATED }], [{ ...expected[0], createdAt: '2026-12-23T07:00:00.000Z' }]]) {
    const backups = memoryDisk();
    assert.equal((await copyBackup({ from: ownBackup(), backups, folder, release, expected: word })).restorable, false);
    await assert.rejects(checkBackup({ backups, backup: NAME }), { reason: 'BACKUP_UNVERIFIED' });
    const data = memoryDisk();
    await assert.rejects(restore({ data, backups, databaseUrl: 'postgres://nobody@127.0.0.1:1/none', backup: NAME }), { reason: 'BACKUP_UNVERIFIED' });
    assert.deepEqual(data.writes, []);
    // Nor does relabelling it help: the label is in the seal of the manifest and of both files.
    const marker = JSON.parse(backups.files.get(`${NAME}/complete.json`));
    const seal = marker.keyCheck;
    for (const change of [{ trust: 'captured' }, { vaultSha256: null }, { release: 'b'.repeat(64) }, { mac: seal }, { format: undefined, vault: true, dump: 'aes-256-gcm-v1' }]) {
      backups.files.set(`${NAME}/complete.json`, Buffer.from(JSON.stringify({ ...marker, ...change })));
      await assert.rejects(checkBackup({ backups, backup: NAME }), (error) => error.reason !== 'BACKUP_UNVERIFIED');
    }
  }
  const same = (bytes) => Buffer.from(bytes).fill('y', 6);
  for (const change of [{ dump: same(DUMP) }, { vault: Buffer.from('{"k":"other"}') }, { vault: null, marker: { vault: false } }]) {
    const backups = memoryDisk();
    await assert.rejects(copyBackup({ from: ownBackup(change), backups, folder, release, expected }), /not the backup that the start took/);
    assert.deepEqual(backups.writes, []);
  }
  // Once the service has tidied the original away, the copy answers for it, if it is the vouched one.
  const backups = memoryDisk();
  await assert.rejects(checkCopy({ backups, expected: expected[0] }), /not found/);
  await copyBackup({ from: ownBackup(), backups, folder, release, expected });
  assert.deepEqual(await checkCopy({ backups, expected: expected[0] }), { backup: NAME, createdAt: CREATED, copied: false, restorable: true });
  await assert.rejects(checkCopy({ backups, expected: { ...expected[0], dump: 'c'.repeat(64) } }), /not the backup/);
});

test('a vault file that is not sealed leaves the operator sealed all the same, and the two files cannot trade places', async () => {
  const { copyBackup, checkBackup } = createMaintenance({ backupKey: newKey() }); // as live: no vault key here
  const vault = Buffer.from('{"made-up/anthropic":"a value in the clear"}');
  const backups = memoryDisk();
  await copyBackup({ from: ownBackup({ vault }), backups, folder, release, expected: [{ ...expected[0], vault: digest(vault) }] });
  for (const [key, bytes] of backups.files) for (const text of ['clear', 'made-up']) assert.equal(bytes.includes(text), false, key);
  assert.deepEqual((await checkBackup({ backups, backup: NAME })).vault, vault);
  const [dump, sealed] = ['database.dump', 'vault.json'].map((name) => backups.files.get(`${NAME}/${name}`));
  backups.files.set(`${NAME}/database.dump`, sealed).set(`${NAME}/vault.json`, dump);
  await assert.rejects(checkBackup({ backups, backup: NAME }));
});

/** Every row of every table and every counter, as text. */
async function contents(db) {
  const tables = {};
  for (const { name } of (await db.query("SELECT quote_ident(tablename) AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY 1")).rows) {
    tables[name] = (await db.query(`SELECT t::text AS row FROM ${name} t ORDER BY 1`)).rows.map(({ row }) => row);
  }
  const counters = (await db.query("SELECT sequencename AS name, last_value::text AS last FROM pg_sequences WHERE schemaname = 'public' ORDER BY 1")).rows;
  return { tables, counters };
}

test('the off-disk copy of a real backup restores into an empty database, row for row, and the waiting migrations then run on it', { skip: !testUrl }, async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'archie-backup-copy-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const admin = await connect(testUrl);
  const names = [];
  t.after(async () => {
    try { for (const name of names) await admin.query(`DROP DATABASE ${name}`); } finally { await admin.close(); }
  });
  const emptyDatabase = async () => {
    const name = 'backup_test_' + randomBytes(8).toString('hex');
    await admin.query(`CREATE DATABASE ${name}`);
    names.push(name);
    const url = new URL(testUrl);
    url.pathname = '/' + name;
    return url.href;
  };
  const within = async (url, run) => { const db = await connect(url); try { return await run(db); } finally { await db.close(); } };

  // The database of the release before: all migrations but the last two.
  const all = await listMigrations();
  const before = all.slice(0, -2);
  const earlier = join(workspace, 'migrations');
  await mkdir(earlier);
  for (const { up, down } of before) for (const file of [up, down]) await cp(file, join(earlier, basename(file)));
  const source = await emptyDatabase();
  const dataPath = join(workspace, 'data');
  await mkdir(dataPath);
  const vaultPath = join(dataPath, 'keys.json');
  const vaultKey = newKey();
  await openVault({ file: vaultPath, key: vaultKey }).set('made-up/anthropic', 'made-up-value');
  await within(source, async (db) => {
    await migrateUp(db, { dir: earlier });
    await db.exec(`
      INSERT INTO users (id, display_name) SELECT gen_random_uuid(), 'Made up ' || n || E' "quoted", caf\\u00e9\\n\\\\N' FROM generate_series(1, 300) n;
      INSERT INTO users (id, display_name) VALUES (gen_random_uuid(), NULL), (gen_random_uuid(), '');
      INSERT INTO identities (user_id, surface, workspace_id, external_user_id) SELECT id, 'slack', 'T0MADEUP', 'U' || row_number() OVER () FROM users;
      INSERT INTO bots (user_id, name, job, home_channel) SELECT id, 'helper', E'tab\\tand ''quotes''', '{"channel": "C0MADEUP", "n": [1, 2.50, null]}' FROM users LIMIT 40;
      INSERT INTO connections (user_id, provider, secret_ref, status) SELECT user_id, 'anthropic', 'made-up/anthropic', 'active' FROM bots LIMIT 1;
      INSERT INTO triggers (bot_id, kind, spec, next_run_at) SELECT id, 'schedule', '{"every": "day"}', '2026-12-24T06:00:00.123456Z' FROM bots;
      INSERT INTO runs (user_id, bot_id, trigger_kind, event, status) SELECT user_id, id, 'message', '{"text": "hello"}', 'succeeded' FROM bots;
      INSERT INTO usage_events (user_id, kind, quantity) SELECT id, 'model_tokens', 12345678901234567890.123 FROM users;`);
  });
  const taken = await within(source, contents);
  const columns = (await within(source, (db) => db.query("SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position) AS names FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'usage_events'"))).rows[0].names;
  for (const name of ['users', 'identities', 'bots', 'connections', 'triggers', 'runs', 'usage_events', 'schema_migrations']) assert.ok(taken.tables[name].length > 0, `control: rows in ${name}`);

  // The service's own step, as a new release's start runs it.
  let word;
  const marker = await preMigrationBackup({ databaseUrl: source, dataPath, vaultPath, release, connect, appliedVersions, listMigrations, vaultKey, taken: (what) => { word = what; }, log: () => {} });
  assert.deepEqual([marker.dump, marker.vault, marker.pending], [true, true, all.slice(-2).map(({ version }) => version)]);
  // What happens to the database and the vault afterwards is not in the backup.
  await within(source, (db) => db.exec("DELETE FROM usage_events; UPDATE users SET display_name = 'changed later'"));
  await writeFile(vaultPath, '{}');

  const backupKey = newKey();
  const operator = createMaintenance({ backupKey });
  const backups = memoryDisk();
  const { backup, restorable } = await operator.copyBackup({ from: readsOf(dataPath), backups, folder, release, expected: [{ release, ...word }] });
  assert.equal(restorable, true);
  // The same files with nobody's word on them make a copy that is refused below, before the database is touched.
  const unverified = memoryDisk();
  await operator.copyBackup({ from: readsOf(dataPath), backups: unverified, folder, release });
  // The data disk is gone: only the copy is left.
  await rm(dataPath, { recursive: true });

  const target = await emptyDatabase();
  const restoredDisk = memoryDisk();
  // A damaged copy, or another key, is refused before it touches the database.
  const damaged = memoryDisk(new Map(backups.files));
  const sealed = Buffer.from(damaged.files.get(`${backup}/database.dump`));
  sealed[sealed.length >> 1] ^= 1;
  damaged.files.set(`${backup}/database.dump`, sealed);
  await assert.rejects(operator.restore({ data: restoredDisk, backups: damaged, databaseUrl: target, backup }));
  await assert.rejects(operator.restore({ data: restoredDisk, backups: unverified, databaseUrl: target, backup }), { reason: 'BACKUP_UNVERIFIED' });
  await assert.rejects(createMaintenance({ backupKey: newKey() }).restore({ data: restoredDisk, backups, databaseUrl: target, backup }), /different backup key/);
  assert.deepEqual(await within(target, contents), { tables: {}, counters: [] });
  assert.deepEqual(restoredDisk.writes, []);

  await operator.restore({ data: restoredDisk, backups, databaseUrl: target, backup });
  assert.deepEqual(await within(target, contents), taken);
  const restoredVault = join(workspace, 'restored-keys.json');
  await writeFile(restoredVault, restoredDisk.files.get('keys.json'), { mode: 0o600 });
  assert.equal(await openVault({ file: restoredVault, key: vaultKey }).get('made-up/anthropic'), 'made-up-value');

  // archie can go on from it: the migrations that were waiting apply, and so do the programs' rights.
  await within(target, async (db) => {
    assert.deepEqual(await migrateUp(db), marker.pending);
    await applyRuntimeLayout(db);
    assert.deepEqual(await appliedVersions(db), all.map(({ version }) => version));
    // The waiting ones may have added columns; every value there was is still the same.
    assert.deepEqual((await db.query(`SELECT ROW(${columns})::text AS row FROM usage_events ORDER BY 1`)).rows.map(({ row }) => row), taken.tables.usage_events);
  });
});
