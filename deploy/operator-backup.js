// The operator's own backup right before an update, for when the service can't take one itself. It is stored sealed on
// the backups disk, read back, restored into a separate database and compared with the snapshot it came from. Only then
// is a statement signed that lets the new image migrate without its own dump. Design and conditions: the team's notes.
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { connect } from '@archie/db';
import { sha256 } from './archil-maintenance.js';
import { CONNECT_TIMEOUT_MS, step } from './backup-pair.js';
import { HostingRefusal } from './hosting-reason.js';
import { MemorySink } from './memory-sink.js';
import { postgresTool } from './pg-tools.js';
import { restorePair } from './restore-pair.js';

const TOOLS_TIMEOUT_MS = 10 * 60_000;
const MAX_SCHEMA_BYTES = 16 * 1024 * 1024;

/** Which database this is, told by the server itself: a copy or a recycled name has another system or OID. */
export async function databaseIdentity(db) {
  const { rows: [row] } = await db.query(`SELECT (SELECT system_identifier::text FROM pg_control_system()) AS system,
    (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS oid, current_database()::text AS name`);
  return { system: row.system, oid: row.oid, name: row.name };
}

// One check of a table, read as text: quoted parts, groups in parentheses and what is between them.
function readParts(sql, from = 0) {
  const parts = [];
  let i = from;
  let plain = i;
  const flush = () => { if (i > plain) parts.push(sql.slice(plain, i)); };
  while (i < sql.length && sql[i] !== ')') {
    if (sql[i] === '(') {
      flush();
      const inner = readParts(sql, i + 1);
      parts.push({ group: inner.parts });
      i = plain = inner.end;
    } else if (sql[i] === "'" || sql[i] === '"') {
      flush();
      const escapes = sql[i] === "'" && /(^|\W)E$/i.test(sql.slice(0, i));
      let end = i + 1;
      while (end < sql.length && sql[end] !== sql[i]) end += escapes && sql[end] === '\\' ? 2 : 1;
      parts.push({ quoted: sql.slice(i, end + 1) }); // a doubled quote reads as two quoted parts, which is the same text
      i = plain = end + 1;
    } else i++;
  }
  flush();
  return { parts, end: i + 1 };
}
function operands(parts) {
  const found = [[]];
  for (const part of parts) {
    if (typeof part !== 'string') { found.at(-1).push(part); continue; }
    part.split(' AND ').forEach((piece, n) => { if (n) found.push([]); if (piece) found.at(-1).push(piece); });
  }
  // Postgres never writes AND next to OR without parentheses; if something does, it is left as it is.
  if (found.length > 1 && parts.some((part) => typeof part === 'string' && / OR /.test(part))) return [parts];
  return found;
}
/**
 * (a AND b) AND c as a AND b AND c, inside one check constraint. Postgres prints a BETWEEN the first way when the
 * check was typed and the second way once it was restored; the two mean the same. Nothing else is changed.
 */
export function flattenAnd(sql) {
  const flat = (parts) => operands(parts).flatMap((one) => (one.length === 1 && one[0].group && operands(one[0].group).length > 1 ? flat(one[0].group) : [one]));
  const write = (parts) => flat(parts).map((one) => one.map((p) => (typeof p === 'string' ? p : p.quoted ?? `(${write(p.group)})`)).join('')).join(' AND ');
  const { parts, end } = readParts(sql);
  const plain = (all) => all.map((p) => (typeof p === 'string' ? p : p.quoted ?? `(${plain(p.group)})`)).join('');
  // A line this can't read back exactly is compared as it is.
  return end === sql.length + 1 && plain(parts) === sql ? write(parts) : sql;
}
const CHECK_LINE = /^\s+(ADD )?CONSTRAINT .* CHECK \(.*\)(,|;| NOT VALID;?)?$/;

/** The schema as pg_dump writes it, so nothing it would restore is left out of the comparison. Hashed, never kept. */
async function schemaDigest(databaseUrl, snapshot, signal) {
  const output = new MemorySink(MAX_SCHEMA_BYTES);
  await postgresTool('pg_dump', ['--schema-only', '--no-owner', '--no-privileges', '--no-password', '--exclude-schema', 'archie_restore',
    '--snapshot', snapshot], databaseUrl, { output, signal });
  // Newer clients wrap the script in a random key, different on every run.
  return sha256(output.bytes().toString('utf8').split('\n').filter((line) => !/^\\(un)?restrict /.test(line))
    .map((line) => (CHECK_LINE.test(line) ? flattenAnd(line) : line)).join('\n'));
}

/**
 * What a database holds, as digests made inside its own server, all from one snapshot: the schema, every row of every
 * table and every sequence's position. No row leaves the server. db must be in the transaction that exported snapshot.
 */
export async function observe({ db, databaseUrl, snapshot, signal }) {
  // How a value is written as text depends on these, so both sides use the same. With row security off, a row the
  // login may not see is an error instead of a silent gap.
  await db.query(`SELECT set_config('TimeZone', 'UTC', true), set_config('DateStyle', 'ISO, YMD', true), set_config('IntervalStyle', 'iso_8601', true),
    set_config('extra_float_digits', '1', true), set_config('bytea_output', 'hex', true), set_config('row_security', 'off', true)`);
  const { rows: relations } = await db.query(`SELECT format('%I.%I', n.nspname, c.relname) AS name, c.relkind::text AS kind
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'S') AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'archie_restore')
      AND n.nspname !~ '^pg_(toast|temp)' ORDER BY 1`);
  const contents = [];
  for (const { name, kind } of relations) {
    // Names come from the catalog, quoted by the server's own format('%I').
    const { rows: [row] } = kind === 'S'
      ? await db.query(`SELECT 1 AS rows, last_value::text || ' ' || is_called::text AS digest FROM ${name}`)
      : await db.query(`SELECT count(*)::text AS rows, encode(sha256(convert_to(coalesce(string_agg(h, '' ORDER BY h COLLATE "C"), ''), 'UTF8')), 'hex') AS digest
          FROM (SELECT md5(t::text) AS h FROM ${name} AS t) AS hashed`);
    contents.push([name, kind, String(row.rows), row.digest]);
  }
  const { rows: [{ objects, version }] } = await db.query(`SELECT (SELECT count(*)::int FROM pg_largeobject_metadata) AS objects,
    current_setting('server_version_num')::int / 10000 AS version`);
  // archie has none, and the row digests above would not cover them.
  if (objects !== 0) throw new Error('Large objects are not covered by the restore proof');
  return { version, schema: await schemaDigest(databaseUrl, snapshot, signal), contents };
}

/** Runs read in a read-only snapshot of its own. */
async function inSnapshot(databaseUrl, read) {
  const db = await connect(databaseUrl, { connectTimeoutMs: CONNECT_TIMEOUT_MS });
  try {
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const { rows: [{ snapshot }] } = await db.query('SELECT pg_export_snapshot() AS snapshot');
    return await read({ db, snapshot });
  } finally { await db.close(); }
}

/**
 * Takes the backup and proves it: what is on the backups disk, read back, restores to exactly the snapshot's contents.
 * proofUrl is a new, empty database made for this attempt only (its caller records it). Throws at the first doubt.
 * @returns {Promise<object>} the facts a statement is made of: source, applied, snapshotAt, backup, contentsSha256
 */
export async function provenBackup({ maintenance, data, backups, databaseUrl, proofUrl, appliedVersions }) {
  const signal = AbortSignal.timeout(2 * TOOLS_TIMEOUT_MS);
  const target = await step('DB_CONNECT', () => inSnapshot(proofUrl, ({ db }) => databaseIdentity(db)));
  let source; let applied; let snapshotAt; let before;
  const stored = await maintenance.backup({ data, backups, databaseUrl, inspect: async ({ db, snapshot }) => {
    source = await databaseIdentity(db);
    applied = await appliedVersions(db);
    // The transaction's own start on the source's clock: never later than the snapshot, so the age is never understated.
    snapshotAt = new Date((await db.query('SELECT now() AS at')).rows[0].at).toISOString();
    before = await observe({ db, databaseUrl, snapshot, signal });
  } });
  if (source.system === target.system && source.oid === target.oid) throw new HostingRefusal('PROOF_TARGET', {}, 'The proof database is the source');
  const back = await step('PROOF_READ_BACK', async () => {
    const read = await maintenance.checkBackup({ backups, backup: stored.name });
    if (read.sealedSha256 !== stored.sealedSha256 || read.manifestSha256 !== stored.manifestSha256
      || (read.vault ? sha256(read.vault) : null) !== stored.vaultSha256) throw new Error('The stored backup is not the one written');
    return read;
  });
  await step('PROOF_RESTORE', () => restorePair({
    // The vault is proven by its digest: the proof has no disk of its own to put it on.
    databaseUrl: proofUrl, backup: stored.name, dump: back.dump, vault: back.vault, readVault: async () => null, writeVault: async () => {}, signal,
  }));
  const after = await step('PROOF_RESTORE', () => inSnapshot(proofUrl, ({ db, snapshot }) => observe({ db, databaseUrl: proofUrl, snapshot, signal })));
  if (JSON.stringify(after) !== JSON.stringify(before)) throw new HostingRefusal('PROOF_MISMATCH', {}, 'The restored database differs from its snapshot');
  return { source, applied, snapshotAt, backup: stored, contentsSha256: sha256(JSON.stringify(before)) };
}

// The statement: the facts as JSON, signed with an Ed25519 key only the operator holds. The image has the public half,
// so the service can check a statement and never make one. One text argument: base64url(JSON) "." base64url(signature).
const PURPOSE = Buffer.from('archie operator backup statement v1\n');
/** The longest statement the service reads. */
export const MAX_STATEMENT_CHARS = 8192;
const HEX64 = /^[a-f0-9]{64}$/;
const VERSION = /^[A-Za-z0-9_.-]{1,60}$/;
const text = (max) => (v) => typeof v === 'string' && v.length > 0 && v.length <= max;
const matches = (pattern) => (v) => typeof v === 'string' && pattern.test(v);
const versions = (v) => Array.isArray(v) && v.length <= 500 && v.every(matches(VERSION));
const orNull = (check) => (v) => v === null || check(v);
const shape = (fields) => (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
  && Object.keys(v).length === Object.keys(fields).length && Object.entries(fields).every(([k, check]) => Object.hasOwn(v, k) && check(v[k]));
const isStatement = shape({
  v: (v) => v === 1,
  attempt: matches(/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/),
  mode: matches(/^(live|test)$/),
  deployment: text(100),
  release: matches(HEX64),
  releaseSettings: orNull(matches(HEX64)),
  source: shape({ system: matches(/^\d{1,20}$/), oid: matches(/^\d{1,10}$/), name: text(63) }),
  applied: versions,
  pending: versions,
  snapshotAt: matches(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
  backup: shape({ disk: text(200), name: text(40), sealedSha256: matches(HEX64), vaultSha256: orNull(matches(HEX64)), manifestSha256: matches(HEX64) }),
  proof: shape({ database: text(200), contentsSha256: matches(HEX64) }),
});

/** @param {object} statement @param {string} privateKey Ed25519, PEM (PKCS 8) */
export function signStatement(statement, privateKey) {
  if (!isStatement(statement)) throw new Error('The backup statement is incomplete');
  const key = createPrivateKey(privateKey);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('The evidence key must be Ed25519');
  const body = Buffer.from(JSON.stringify(statement));
  const signed = `${body.toString('base64url')}.${sign(null, Buffer.concat([PURPOSE, body]), key).toString('base64url')}`;
  if (signed.length > MAX_STATEMENT_CHARS) throw new Error('The backup statement is too long');
  return signed;
}

/**
 * The statement in signed, or null when it is not exactly one the operator signed. It says nothing about whether the
 * statement fits this start: release, source, ledger, vault, age and reuse are the caller's checks.
 */
export function openStatement(signed, publicKey) {
  if (typeof signed !== 'string' || signed.length > MAX_STATEMENT_CHARS || !/^[\w-]+\.[\w-]{86}$/.test(signed)) return null;
  const [body, signature] = signed.split('.').map((part) => Buffer.from(part, 'base64url'));
  try {
    const key = createPublicKey(publicKey);
    if (key.asymmetricKeyType !== 'ed25519' || !verify(null, Buffer.concat([PURPOSE, body]), key, signature)) return null;
    const statement = JSON.parse(body.toString('utf8'));
    return isStatement(statement) ? statement : null;
  } catch { return null; }
}
