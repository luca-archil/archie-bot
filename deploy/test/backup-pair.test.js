import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createWriteStream, watch } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { test } from 'node:test';
import { connect } from '@archie/db';
import { openVault } from '../../apps/web/src/vault.js';
import { createMaintenance, openDump, sealDump } from '../archil-maintenance.js';
import { capturePair } from '../backup-pair.js';
import { describeFailure } from '../hosting-reason.js';
import { MemorySink } from '../memory-sink.js';
import { adaptRestorePrologue, restorePair, restoreScript } from '../restore-pair.js';
import { postgresTool } from '../pg-tools.js';

const testUrl = process.env.TEST_DATABASE_URL;
test('matching vault and SQL capture restores atomically and rejects vault changes', { skip: !testUrl }, async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'archie-backup-pair-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const admin = await connect(testUrl);
  const names = [];
  t.after(async () => {
    try { for (const name of names) await admin.query(`DROP DATABASE ${name}`); }
    finally { await admin.close(); }
  });
  async function emptyDatabase() {
    const name = 'backup_test_' + randomBytes(8).toString('hex');
    await admin.query(`CREATE DATABASE ${name}`);
    names.push(name);
    const url = new URL(testUrl);
    url.pathname = '/' + name;
    return url.href;
  }

  const source = await emptyDatabase();
  const destination = await emptyDatabase();
  const db = await connect(source);
  try {
    await db.exec(`CREATE TABLE connections (provider text, status text, secret_ref text);
      INSERT INTO connections (provider, status, secret_ref) VALUES ('anthropic', 'active', 'anthropic/fixture'),
        ('anthropic', 'revoked', 'anthropic/pending-removal'),
        ('anthropic', 'error', 'anthropic/pending-replacement');`);
  } finally { await db.close(); }

  const key = Buffer.alloc(32, 43).toString('base64');
  const sourceVault = join(workspace, 'source-vault.json');
  await openVault({ file: sourceVault, key }).set('anthropic/fixture', 'stand-in-value');
  const ciphertext = new Uint8Array(await readFile(sourceVault));
  const archivePath = join(workspace, 'database.dump');
  const capture = (readVault, path) => capturePair({
    databaseUrl: source, readVault, output: () => createWriteStream(path, { flags: 'wx', mode: 0o600 }),
  });
  const vault = await capture(async () => ciphertext, archivePath);
  assert.deepEqual(vault, ciphertext);
  let reads = 0;
  await assert.rejects(capture(async () => ++reads === 1 ? ciphertext : Buffer.from('{}'), join(workspace, 'discard.dump')),
    /vault changed during backup/);
  await assert.rejects(capture(async () => Buffer.from('{}'), join(workspace, 'invalid.dump')), /credential state changed/);

  const dump = new Uint8Array(await readFile(archivePath));
  const restoredVault = join(workspace, 'restored-vault.json');
  const readRestoredVault = () => readFile(restoredVault).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  const options = {
    databaseUrl: destination, backup: 'stand-in-archive', dump, vault,
    readVault: readRestoredVault,
    writeVault: (value) => writeFile(restoredVault, value, { mode: 0o600 }),
  };
  await restorePair(options);
  await restorePair(options); // Retries after a crash before the operator record is updated.
  assert.equal(await openVault({ file: restoredVault, key }).get('anthropic/fixture'), 'stand-in-value');
  const restored = await connect(destination);
  try {
    assert.deepEqual((await restored.query('SELECT status FROM connections ORDER BY status')).rows,
      [{ status: 'active' }, { status: 'error' }, { status: 'revoked' }]);
  } finally { await restored.close(); }

  const secondDestination = await emptyDatabase();
  const secondArchive = join(workspace, 'previous-format.dump');
  // A legacy archive may still contain the receipt schema from an earlier restore.
  await postgresTool('pg_dump', ['--format=custom', '--no-password'], destination, {
    output: createWriteStream(secondArchive, { flags: 'wx', mode: 0o600 }),
  });
  await restorePair({
    ...options, databaseUrl: secondDestination, backup: 'second-archive', dump: await readFile(secondArchive),
  });
  const second = await connect(secondDestination);
  try {
    assert.equal((await second.query('SELECT count(*)::int AS count FROM connections')).rows[0].count, 3);
    assert.equal((await second.query('SELECT count(*)::int AS count FROM archie_restore.receipt')).rows[0].count, 1);
  } finally { await second.close(); }

  const toolKey = 'stand-in-tool-key';
  const toolRef = 'tools/fixture';
  const toolsDb = await connect(source);
  const toolVault = openVault({ file: sourceVault, key });
  const readToolsVault = () => readFile(sourceVault);
  try {
    await toolsDb.exec(`ALTER TABLE connections ADD COLUMN auth text;
      CREATE TABLE connection_secrets (ref text PRIMARY KEY);
      INSERT INTO connection_secrets VALUES ('tools/retired');
      INSERT INTO connections VALUES ('mcp:open', 'active', NULL, 'none'),
        ('mcp:removed', 'revoked', 'tools/removed', 'key'),
        ('mcp:pending', 'error', 'tools/pending', 'sign_in'),
        ('mcp:fixture', 'active', NULL, 'key');`);
    await assert.rejects(capture(readToolsVault, join(workspace, 'missing-ref.dump')), /credential state changed/);
    await toolsDb.query("UPDATE connections SET secret_ref = $1 WHERE provider = 'mcp:fixture'", [toolRef]);
    await assert.rejects(capture(readToolsVault, join(workspace, 'missing-tool-key.dump')), /credential state changed/);
    await toolVault.set(toolRef, JSON.stringify({ access: toolKey }));
    await toolsDb.exec("INSERT INTO connections VALUES ('mcp:login', 'active', 'tools/login', 'sign_in')");
    await assert.rejects(capture(readToolsVault, join(workspace, 'missing-tool-login.dump')), /credential state changed/);
    await toolVault.set('tools/login', JSON.stringify({ access: 'stand-in-login-token' }));
  } finally { await toolsDb.close(); }
  const toolsArchive = join(workspace, 'tools.dump');
  const toolsVault = await capture(readToolsVault, toolsArchive);
  const decodedSql = join(workspace, 'tools.sql');
  await postgresTool('pg_restore', ['--file', '-', toolsArchive], source, {
    output: createWriteStream(decodedSql, { flags: 'wx', mode: 0o600 }),
  });
  assert.equal((await readFile(decodedSql, 'utf8')).includes(toolKey), false);
  assert.equal(Buffer.from(toolsVault).includes(toolKey), false);
  const archivedVault = join(workspace, 'tools-vault.json');
  await writeFile(archivedVault, toolsVault, { mode: 0o600 });
  assert.deepEqual(JSON.parse(await openVault({ file: archivedVault, key }).get(toolRef)), { access: toolKey });
});


test('only the unsupported restore startup setting is omitted on PostgreSQL 16', () => {
  const sql = [
    'SET statement_timeout = 0;', 'SET idle_in_transaction_session_timeout = 0;', 'SET transaction_timeout = 0;',
    "SET client_encoding = 'UTF8';", '', 'COPY public.data (description) FROM stdin;', 'SET transaction_timeout = 0;',
  ].join('\n');
  const adapted = (version) => { const bytes = Buffer.from(sql); adaptRestorePrologue(bytes, version); return bytes.toString(); };
  assert.equal(adapted(180000), sql);
  assert.equal(adapted(160000), sql.replace('SET transaction_timeout = 0;', ' '.repeat('SET transaction_timeout = 0;'.length)));
});

test('a restore cut short anywhere commits nothing, even when psql itself reports success', { skip: !testUrl }, async (t) => {
  const admin = await connect(testUrl);
  const name = 'backup_test_' + randomBytes(8).toString('hex');
  t.after(async () => { try { await admin.query(`DROP DATABASE IF EXISTS ${name}`); } finally { await admin.close(); } });
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(testUrl);
  url.pathname = '/' + name;
  const script = Buffer.concat(restoreScript(Buffer.from('CREATE TABLE rows (id int);\nCOPY rows (id) FROM stdin;\n1\n2\n3\n\\.\n'), 'stand-in'));
  const run = (bytes) => postgresTool('psql', ['--no-psqlrc', '--no-password', '--set', 'ON_ERROR_STOP=1', '--file', '-'], url.href, { input: Readable.from([bytes]) });
  const tables = async () => {
    const db = await connect(url.href);
    try { return (await db.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname IN ('public', 'archie_restore')")).rows[0].n; } finally { await db.close(); }
  };
  // In the middle of the rows, after them, and just before the commit.
  for (const cut of ['\n2\n', '\\.\n', 'COMMIT;']) {
    await run(script.subarray(0, script.indexOf(cut)));
    assert.equal(await tables(), 0, `cut before ${JSON.stringify(cut)}`);
  }
  await run(script);
  assert.equal(await tables(), 2);
});

test('the operator backup and restore write no file of their own, and refuse a dump too large to store', { skip: !testUrl }, async (t) => {
  const admin = await connect(testUrl);
  const names = [];
  const scratch = await mkdtemp(join(tmpdir(), 'archie-no-files-'));
  const before = process.env.TMPDIR;
  t.after(async () => {
    if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before;
    await rm(scratch, { recursive: true, force: true });
    try { for (const name of names) await admin.query(`DROP DATABASE ${name}`); } finally { await admin.close(); }
  });
  const database = async () => {
    const name = 'backup_test_' + randomBytes(8).toString('hex');
    await admin.query(`CREATE DATABASE ${name}`);
    names.push(name);
    const url = new URL(testUrl);
    url.pathname = '/' + name;
    return url.href;
  };
  const [source, target, untouched] = [await database(), await database(), await database()];
  const db = await connect(source);
  try {
    await db.exec(`CREATE TABLE connections (provider text, status text, secret_ref text);
      CREATE TABLE notes (id int PRIMARY KEY, body text);
      INSERT INTO notes SELECT n, md5(n::text) FROM generate_series(1, 5000) AS n;`);
  } finally { await db.close(); }

  const memoryDisk = () => {
    const files = new Map();
    return { files, async getObject(k) { if (!files.has(k)) throw Object.assign(new Error('missing'), { status: 404 }); return files.get(k); },
      async putObject(k, value) { files.set(k, Buffer.from(value)); } };
  };
  // The temp folder can't be written: anything that still tried to stage a file there would fail.
  await chmod(scratch, 0o500);
  process.env.TMPDIR = scratch;
  const watched = watch(scratch);
  t.after(() => watched.close());
  const seen = [];
  watched.on('change', (event, file) => seen.push(file));

  const backupKey = randomBytes(32).toString('base64');
  const backups = memoryDisk();
  const maintenance = createMaintenance({ backupKey });
  await maintenance.backup({ data: memoryDisk(), backups, databaseUrl: source });
  const backup = [...backups.files.keys()].find((k) => k.endsWith('/complete.json')).split('/')[0];
  await maintenance.restore({ data: memoryDisk(), backups, databaseUrl: target, backup });
  const restored = await connect(target);
  try {
    assert.deepEqual((await restored.query('SELECT count(*)::int AS n, bool_and(body = md5(id::text)) AS same FROM notes')).rows, [{ n: 5000, same: true }]);
  } finally { await restored.close(); }

  // A dump cut short before it was sealed is refused, and leaves the target empty.
  const whole = openDump(backupKey, backup, backups.files.get(`${backup}/database.dump`), null);
  backups.files.set(`${backup}/database.dump`, sealDump(backupKey, backup, whole.subarray(0, whole.length / 2), null));
  await assert.rejects(maintenance.restore({ data: memoryDisk(), backups, databaseUrl: untouched, backup }), /pg_restore did not complete/);
  const empty = await connect(untouched);
  try { assert.equal((await empty.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public'")).rows[0].n, 0); } finally { await empty.close(); }

  const none = memoryDisk();
  await assert.rejects(createMaintenance({ backupKey, maxDumpBytes: 1000 }).backup({ data: memoryDisk(), backups: none, databaseUrl: source }),
    (error) => describeFailure(error).startsWith('Reason: BACKUP_SIZE'));
  assert.equal(none.files.size, 0, 'nothing is stored for a dump that is too large');
  assert.deepEqual(seen, []);
});

test('memory sink: whole output only, never more than its limit', async () => {
  const sink = new MemorySink(4);
  assert.throws(() => sink.bytes(), /not complete/);
  await pipeline(Readable.from([Buffer.from('ab'), Buffer.from('cd')]), sink);
  assert.equal(sink.bytes().toString(), 'abcd');
  const small = new MemorySink(3);
  await assert.rejects(pipeline(Readable.from([Buffer.from('ab'), Buffer.from('cd')]), small), RangeError);
  assert.equal(small.overflowed, true);
  assert.throws(() => small.bytes(), /not complete/);
});
