import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { connect } from '@archie/db';
import { MemorySink } from './memory-sink.js';
import { postgresTool } from './pg-tools.js';

// The SQL is the dump uncompressed, held in memory; far above what a dump within the backup limit expands to.
const MAX_SQL_BYTES = 512 * 1024 * 1024;

// pg_restore 17+ emits transaction_timeout even for a dump taken from
// PostgreSQL 16. Omit only that generated prologue line for older targets.
// Keep the archive's DDL and COPY payload byte for byte. Changes sql in place.
export function adaptRestorePrologue(sql, serverVersion) {
  if (serverVersion >= 170000) return;
  const before = '\nSET idle_in_transaction_session_timeout = 0;\n';
  const timeout = 'SET transaction_timeout = 0;';
  const after = '\nSET client_encoding = ';
  const prefix = sql.subarray(0, 4096);
  const position = prefix.indexOf(before + timeout + after);
  if (position !== -1 && position + before.length + timeout.length === prefix.indexOf(after)) {
    sql.fill(' ', position + before.length, position + before.length + timeout.length);
  }
}

/**
 * What psql reads on its standard input: the schema, the rows and the receipt in one transaction. psql can't tell a
 * pipe that broke from one that ended, so the COMMIT is the last line it reads: a script cut short anywhere commits
 * nothing. (--single-transaction would commit whatever had arrived.)
 */
export function restoreScript(sql, receipt) {
  return [
    Buffer.from('BEGIN;\n'),
    sql,
    // Older pg_restore versions can still emit the excluded schema itself.
    Buffer.from(`
DROP SCHEMA IF EXISTS archie_restore CASCADE;
CREATE SCHEMA archie_restore;
CREATE TABLE archie_restore.receipt (archive text PRIMARY KEY);
INSERT INTO archie_restore.receipt VALUES ('${receipt}');
COMMIT;
`),
  ];
}

export async function restorePair({ databaseUrl, backup, dump, vault, readVault, writeVault, signal }) {
  const receipt = createHash('sha256').update(backup).update(dump).update(vault ?? '').digest('hex');
  const existing = await readVault();
  if (existing && (!vault || !Buffer.from(existing).equals(Buffer.from(vault)))) {
    throw new Error('Restore requires an empty vault destination');
  }
  let serverVersion;
  const db = await connect(databaseUrl);
  try {
    const { rows: [state] } = await db.query(`SELECT current_setting('server_version_num')::int AS version,
      to_regclass('archie_restore.receipt') IS NOT NULL AS recorded,
      (EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public')
        OR to_regnamespace('archie_restore') IS NOT NULL) AS occupied`);
    if (state.recorded) {
      const { rows } = await db.query('SELECT archive FROM archie_restore.receipt');
      if (rows.length === 1 && rows[0].archive === receipt && (!!vault === !!existing)) return;
      throw new Error('Restore receipt does not match this archive');
    }
    if (state.occupied) throw new Error('Restore requires an empty database');
    serverVersion = state.version;
  } finally { await db.close(); }

  const output = new MemorySink(MAX_SQL_BYTES);
  await postgresTool('pg_restore', ['--no-owner', '--no-privileges', '--exclude-schema', 'archie_restore', '--file', '-'], databaseUrl, {
    input: Readable.from([Buffer.from(dump)]), output, signal,
  });
  const sql = output.bytes();
  adaptRestorePrologue(sql, serverVersion);
  if (vault && !existing) await writeVault(vault);
  // The receipt and the restored schema commit together. An interrupted
  // record write can recover by checking the same receipt on the next call.
  await postgresTool('psql', ['--no-psqlrc', '--no-password', '--set', 'ON_ERROR_STOP=1', '--file', '-'], databaseUrl, {
    input: Readable.from(restoreScript(sql, receipt)), signal,
  });
}
