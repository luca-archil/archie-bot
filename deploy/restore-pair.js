import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { connect } from '@archie/db';
import { postgresTool } from './pg-tools.js';

// pg_restore 17+ emits transaction_timeout even for a dump taken from
// PostgreSQL 16. Omit only that generated prologue line for older targets.
// Keep the archive's DDL and COPY payload byte for byte.
export async function adaptRestorePrologue(file, serverVersion) {
  if (serverVersion >= 170000) return;
  const header = Buffer.alloc(4096);
  const before = '\nSET idle_in_transaction_session_timeout = 0;\n';
  const timeout = 'SET transaction_timeout = 0;';
  const after = '\nSET client_encoding = ';
  const handle = await open(file, 'r+');
  try {
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    const prefix = header.subarray(0, bytesRead);
    const position = prefix.indexOf(before + timeout + after);
    if (position !== -1 && position + before.length + timeout.length === prefix.indexOf(after)) {
      await handle.write(Buffer.alloc(timeout.length, ' '), 0, timeout.length, position + before.length);
    }
  } finally { await handle.close(); }
}

export async function restorePair({ databaseUrl, backup, dump, vault, readVault, writeVault }) {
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

  const folder = await mkdtemp(join(tmpdir(), 'archie-restore-'));
  try {
    const sql = join(folder, 'restore.sql');
    await postgresTool('pg_restore', ['--no-owner', '--no-privileges', '--exclude-schema', 'archie_restore', '--file', '-'], databaseUrl, {
      input: Readable.from([Buffer.from(dump)]), output: createWriteStream(sql, { mode: 0o600, flags: 'wx' }),
    });
    await adaptRestorePrologue(sql, serverVersion);
    if (vault && !existing) await writeVault(vault);
    // The receipt and the restored schema commit together. An interrupted
    // record write can recover by checking the same receipt on the next call.
    await postgresTool('psql', ['--no-psqlrc', '--no-password', '--set', 'ON_ERROR_STOP=1', '--single-transaction',
      // Older pg_restore versions can still emit the excluded schema itself.
      '--file', sql, '--command', `DROP SCHEMA IF EXISTS archie_restore CASCADE;
        CREATE SCHEMA archie_restore;
        CREATE TABLE archie_restore.receipt (archive text PRIMARY KEY);
        INSERT INTO archie_restore.receipt VALUES ('${receipt}');`], databaseUrl);
  } finally { await rm(folder, { recursive: true, force: true }); }
}
