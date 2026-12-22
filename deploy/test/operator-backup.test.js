import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MIGRATIONS_DIR, appliedVersions, connect, migrateUp } from '@archie/db';
import { createMaintenance, openDump, sealDump } from '../archil-maintenance.js';
import { describeFailure } from '../hosting-reason.js';
import { MAX_STATEMENT_CHARS, databaseIdentity, flattenAnd, openStatement, provenBackup, signStatement } from '../operator-backup.js';

const testUrl = process.env.TEST_DATABASE_URL;
const backupKey = randomBytes(32).toString('base64');
const VAULT = Buffer.from('{"u1/anthropic":"c2VhbGVk"}');

const memoryDisk = (initial = {}) => {
  const files = new Map(Object.entries(initial));
  return { files, async getObject(k) { if (!files.has(k)) throw Object.assign(new Error('missing'), { status: 404 }); return files.get(k); },
    async putObject(k, value) { files.set(k, Buffer.from(value)); } };
};

async function databases(t) {
  const admin = await connect(testUrl);
  const names = [];
  t.after(async () => { try { for (const name of names) await admin.query(`DROP DATABASE ${name}`); } finally { await admin.close(); } });
  return async (sql) => {
    const name = 'operator_test_' + randomBytes(8).toString('hex');
    await admin.query(`CREATE DATABASE ${name}`);
    names.push(name);
    const url = new URL(testUrl);
    url.pathname = '/' + name;
    if (sql) { const db = await connect(url.href); try { await db.exec(sql); } finally { await db.close(); } }
    return url.href;
  };
}
const BASE = `CREATE TABLE connections (provider text, status text, secret_ref text);
  CREATE TABLE notes (id bigserial PRIMARY KEY, body text, at timestamptz DEFAULT now(), amount double precision, raw bytea);
  INSERT INTO notes (body, amount, raw) SELECT md5(n::text), n / 3.0, decode(md5(n::text), 'hex') FROM generate_series(1, 500) AS n;`;
const fails = (reason) => (error) => { assert.match(describeFailure(error), new RegExp(`^Reason: ${reason}\\b`)); return true; };

test('a backup of the real schema at the live ledger is stored, restored and compared', { skip: !testUrl }, async (t) => {
  const make = await databases(t);
  const dir = await mkdtemp(join(tmpdir(), 'archie-migrations-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const file of await readdir(MIGRATIONS_DIR)) if (file.slice(0, 4) <= '0015') await cp(join(MIGRATIONS_DIR, file), join(dir, file));
  const [source, proof] = [await make(), await make()];
  const db = await connect(source);
  let identity;
  try { await migrateUp(db, { dir }); identity = await databaseIdentity(db); } finally { await db.close(); }
  const backups = memoryDisk();
  const facts = await provenBackup({ maintenance: createMaintenance({ backupKey }), data: memoryDisk({ 'keys.json': VAULT }), backups, databaseUrl: source, proofUrl: proof, appliedVersions });
  assert.deepEqual(facts.source, identity);
  assert.equal(facts.applied.length, 15);
  assert.ok(Math.abs(Date.now() - Date.parse(facts.snapshotAt)) < 60_000);
  assert.deepEqual([...backups.files.keys()].map((k) => k.split('/')[1]).sort(), ['complete.json', 'database.dump', 'vault.json']);
  assert.match(facts.backup.vaultSha256, /^[a-f0-9]{64}$/);
  const restored = await connect(proof);
  try { assert.deepEqual(await appliedVersions(restored), facts.applied); } finally { await restored.close(); }
});

test('no proof for the source itself, a used database, or a stored backup that changed', { skip: !testUrl }, async (t) => {
  const make = await databases(t);
  const source = await make(BASE);
  const maintenance = createMaintenance({ backupKey });
  const prove = (proofUrl, backups = memoryDisk()) => provenBackup({ maintenance, data: memoryDisk({ 'keys.json': VAULT }), backups, databaseUrl: source, proofUrl, appliedVersions: async () => [] });
  await assert.rejects(prove(source), fails('PROOF_TARGET'));
  await assert.rejects(prove(await make('CREATE TABLE left_over (id int)')), fails('PROOF_RESTORE'));
  const empty = await make();
  for (const member of ['database.dump', 'vault.json']) {
    const backups = memoryDisk();
    const put = backups.putObject;
    backups.putObject = async (k, value) => {
      const bytes = Buffer.from(value);
      if (k.endsWith(member)) bytes[bytes.length - 3] ^= 1;
      await put(k, bytes);
    };
    await assert.rejects(prove(empty, backups), fails('PROOF_READ_BACK'), member);
  }
  await prove(empty); // nothing above had touched it
});

test('one changed value, with every count the same, is a mismatch; so are a schema and a sequence', { skip: !testUrl }, async (t) => {
  const make = await databases(t);
  const real = createMaintenance({ backupKey });
  for (const change of ["UPDATE notes SET body = 'x' WHERE id = 250", 'CREATE INDEX extra ON notes (body)', "SELECT setval('notes_id_seq', 900)"]) {
    // The stored backup is of a database that differs from the one that was inspected.
    const other = await make(BASE.replace('DEFAULT now()', "DEFAULT 'epoch'"));
    const same = await make(BASE.replace('DEFAULT now()', "DEFAULT 'epoch'"));
    const run = async (from) => provenBackup({ data: memoryDisk(), backups: memoryDisk(), databaseUrl: same, proofUrl: await make(), appliedVersions: async () => [],
      maintenance: { ...real, backup: async (o) => { await real.backup({ ...o, backups: memoryDisk() }); return real.backup({ ...o, databaseUrl: from, inspect: undefined }); } } });
    await run(other); // identical contents pass, so the change below is what fails
    const db = await connect(other);
    try { await db.query(change); } finally { await db.close(); }
    await assert.rejects(run(other), fails('PROOF_MISMATCH'), change);
  }
});

test('only a regrouped AND counts as the same check', () => {
  const same = (a, b) => assert.equal(flattenAnd(a), flattenAnd(b));
  const differ = (a, b) => assert.notEqual(flattenAnd(a), flattenAnd(b));
  same('CHECK ((((a >= 1) AND (a <= 40)) AND (b)))', 'CHECK (((a >= 1) AND (a <= 40) AND (b)))');
  for (const text of ["CHECK ((a = 'x) AND (y'::text) AND (b))", "CHECK ((a = 'it''s (' ::text))", "CHECK ((a ~ E'\\'(\\\\'::text) AND (b))", 'CHECK (("odd (name" > 1))',
    'CHECK (((a) AND (b)) AND (c)', 'CHECK ((a) AND (b))) AND (c)', "CHECK (((a) AND (b)) AND (c = 'open))"]) assert.equal(flattenAnd(text), text);
  differ('CHECK (((a) OR ((b) AND (c))))', 'CHECK ((((a) OR (b)) AND (c)))');
  differ('CHECK ((NOT ((a) AND (b)) AND (c)))', 'CHECK ((NOT (a) AND (b) AND (c)))');
  differ('CHECK (((a >= 1) AND (a <= 40)))', 'CHECK (((a >= 1) AND (a <= 41)))');
  differ("CHECK ((a = '((x) AND (y)) AND (z)'))", "CHECK ((a = '(x) AND (y) AND (z)'))");
});

test('a sealed dump opens only with the vault it was taken with, and never as an older kind', async () => {
  const NAME = '2026-12-18T05-00-00-000Z';
  const dump = Buffer.from('PGDMP');
  const withVault = sealDump(backupKey, NAME, dump, VAULT);
  assert.deepEqual(openDump(backupKey, NAME, withVault, VAULT), dump);
  for (const wrong of [null, undefined, Buffer.from('{}')]) assert.throws(() => openDump(backupKey, NAME, withVault, wrong));
  const without = sealDump(backupKey, NAME, dump, null);
  assert.deepEqual(openDump(backupKey, NAME, without, null), dump);
  for (const wrong of [VAULT, undefined]) assert.throws(() => openDump(backupKey, NAME, without, wrong));
});

const pair = () => generateKeyPairSync('ed25519', { privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const hex = (c) => c.repeat(64);
const statement = () => ({
  v: 1, attempt: randomUUID(), mode: 'test', deployment: 'fixture', release: hex('a'), releaseSettings: null,
  source: { system: '7000000000000000000', oid: '16384', name: 'app' }, applied: ['0001'], pending: ['0002'], snapshotAt: '2026-12-22T06:00:00.000Z',
  backup: { disk: 'dsk-1', name: '2026-12-22T06-00-00-000Z', sealedSha256: hex('b'), vaultSha256: null, manifestSha256: hex('c') },
  proof: { database: 'db-1', contentsSha256: hex('d') },
});

test('a statement opens only as signed, with the matching key', () => {
  const keys = pair();
  const body = statement();
  const signed = signStatement(body, keys.privateKey);
  assert.match(signed, /^[\w.-]+$/);
  assert.deepEqual(openStatement(signed, keys.publicKey), body);
  assert.equal(openStatement(signed, pair().publicKey), null);
  const [payload, signature] = signed.split('.');
  const altered = Buffer.from(JSON.stringify({ ...body, release: hex('e') })).toString('base64url');
  for (const bad of [`${altered}.${signature}`, payload, `${payload}.`, `${signed}.x`, '', undefined, 'x'.repeat(MAX_STATEMENT_CHARS + 1)]) {
    assert.equal(openStatement(bad, keys.publicKey), null);
  }
  assert.equal(openStatement(signed, 'not a key'), null);
});

test('an incomplete or oversized statement, or another kind of key, is never signed', () => {
  const { privateKey } = pair();
  const { proof, ...missing } = statement();
  assert.ok(proof);
  for (const bad of [missing, { ...statement(), extra: 1 }, { ...statement(), mode: 'other' }, { ...statement(), snapshotAt: 'now' }]) {
    assert.throws(() => signStatement(bad, privateKey), /incomplete/);
  }
  assert.throws(() => signStatement({ ...statement(), applied: Array(500).fill('0001_a_long_name') }, privateKey), /too long/);
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  assert.throws(() => signStatement(statement(), rsa.privateKey), /Ed25519/);
});
