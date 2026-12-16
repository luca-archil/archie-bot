import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { connect } from '@archie/db';
import { postgresTool } from './pg-tools.js';

export async function restorePair({ databaseUrl, backup, dump, vault, readVault, writeVault }) {
  const receipt = createHash('sha256').update(backup).update(dump).update(vault ?? '').digest('hex');
  const existing = await readVault();
  if (existing && (!vault || !Buffer.from(existing).equals(Buffer.from(vault)))) {
    throw new Error('Restore requires an empty vault destination');
  }
  const db = await connect(databaseUrl);
  try {
    const { rows: [state] } = await db.query(`SELECT to_regclass('archie_restore.receipt') IS NOT NULL AS recorded,
      (EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public')
        OR to_regnamespace('archie_restore') IS NOT NULL) AS occupied`);
    if (state.recorded) {
      const { rows } = await db.query('SELECT archive FROM archie_restore.receipt');
      if (rows.length === 1 && rows[0].archive === receipt && (!!vault === !!existing)) return;
      throw new Error('Restore receipt does not match this archive');
    }
    if (state.occupied) throw new Error('Restore requires an empty database');
  } finally { await db.close(); }

  const folder = await mkdtemp(join(tmpdir(), 'archie-restore-'));
  try {
    const sql = join(folder, 'restore.sql');
    await postgresTool('pg_restore', ['--no-owner', '--no-privileges', '--exclude-schema', 'archie_restore', '--file', '-'], databaseUrl, {
      input: Readable.from([Buffer.from(dump)]), output: createWriteStream(sql, { mode: 0o600, flags: 'wx' }),
    });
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
