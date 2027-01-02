import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { RUNTIME_ROLES, RUNTIME_ROUTINES, applyRuntimeLayout, connect, migrateUp } from '@archie/db';
import { openVault } from '../../apps/web/src/vault.js';
import { capturePair } from '../backup-pair.js';
import { adaptRestorePrologue, restorePair } from '../restore-pair.js';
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
      CREATE TABLE page_files (id int, bytes text);
      INSERT INTO page_files VALUES (1, 'what-is-in-a-file');
      CREATE TABLE where_i_am (user_id int, lat double precision, lon double precision);
      INSERT INTO where_i_am VALUES (1, 52.516, -13.378);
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
  assert.match(await readFile(decodedSql, 'utf8'), /CREATE TABLE public\.page_files/);
  assert.equal((await readFile(decodedSql, 'utf8')).includes('what-is-in-a-file'), false, 'the files sent on the page stay out of every backup');
  assert.match(await readFile(decodedSql, 'utf8'), /CREATE TABLE public\.where_i_am/);
  assert.equal(/52\.516|13\.378/.test(await readFile(decodedSql, 'utf8')), false, 'nor is where somebody is');
  assert.equal(Buffer.from(toolsVault).includes(toolKey), false);
  const archivedVault = join(workspace, 'tools-vault.json');
  await writeFile(archivedVault, toolsVault, { mode: 0o600 });
  assert.deepEqual(JSON.parse(await openVault({ file: archivedVault, key }).get(toolRef)), { access: toolKey });
  const toolsDestination = await emptyDatabase();
  const toolsRestored = join(workspace, 'tools-restored.json');
  await restorePair({
    databaseUrl: toolsDestination, backup: 'tools-archive', dump: await readFile(toolsArchive), vault: toolsVault,
    readVault: () => readFile(toolsRestored).catch((error) => { if (error.code === 'ENOENT') return null; throw error; }),
    writeVault: (value) => writeFile(toolsRestored, value, { mode: 0o600 }),
  });
  const withTools = await connect(toolsDestination);
  try {
    for (const table of ['page_files', 'where_i_am']) assert.equal((await withTools.query(`SELECT count(*)::int AS count FROM ${table}`)).rows[0].count, 0, `${table} is there and empty`);
  } finally { await withTools.close(); }
});


test('only the unsupported restore startup setting is omitted on PostgreSQL 16', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'archie-restore-prologue-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'fixture.sql');
  const sql = [
    'SET statement_timeout = 0;', 'SET idle_in_transaction_session_timeout = 0;', 'SET transaction_timeout = 0;',
    "SET client_encoding = 'UTF8';", '', 'COPY public.data (description) FROM stdin;', 'SET transaction_timeout = 0;',
  ].join('\n');
  await writeFile(file, sql);
  await adaptRestorePrologue(file, 180000);
  assert.equal(await readFile(file, 'utf8'), sql);
  await adaptRestorePrologue(file, 160000);
  assert.equal(await readFile(file, 'utf8'), sql.replace('SET transaction_timeout = 0;', ' '.repeat('SET transaction_timeout = 0;'.length)));
});

test('after a real dump and restore, the layout leaves the programs only the owner-right routines given to one', { skip: !testUrl }, async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'archie-restore-rights-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const admin = await connect(testUrl);
  const names = [];
  t.after(async () => {
    try { for (const name of names) await admin.query(`DROP DATABASE ${name}`); }
    finally { await admin.close(); }
  });
  const emptyDatabase = async () => {
    const name = 'backup_test_' + randomBytes(8).toString('hex');
    await admin.query(`CREATE DATABASE ${name}`);
    names.push(name);
    const url = new URL(testUrl);
    url.pathname = '/' + name;
    return url.href;
  };
  const open = async (db) => (await db.query(`SELECT DISTINCT p.oid::regprocedure::text AS name FROM pg_proc p, unnest($1::text[]) r(role)
    WHERE p.pronamespace = current_schema()::regnamespace AND p.prosecdef AND has_function_privilege(r.role, p.oid, 'EXECUTE')`, [Object.values(RUNTIME_ROLES)])).rows.map((r) => r.name.replaceAll(' ', '')).sort();
  const given = Object.entries(RUNTIME_ROUTINES).filter(([, services]) => services.length).map(([name]) => name.replaceAll(' ', '')).sort();

  const [source, destination] = [await emptyDatabase(), await emptyDatabase()];
  const db = await connect(source);
  try { await migrateUp(db); assert.deepEqual(await open(db), given); } finally { await db.close(); }
  const archive = join(workspace, 'database.dump');
  await postgresTool('pg_dump', ['--format=custom', '--no-password'], source, { output: createWriteStream(archive, { flags: 'wx', mode: 0o600 }) });
  await restorePair({ databaseUrl: destination, backup: 'rights', dump: await readFile(archive), readVault: async () => null });
  const restored = await connect(destination);
  try {
    assert.ok((await open(restored)).some((name) => name.startsWith('slack_managed_')), 'control: the restore opened the managed Slack routines');
    await applyRuntimeLayout(restored);
    assert.deepEqual(await open(restored), given);
  } finally { await restored.close(); }
});
