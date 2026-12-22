import { connect } from '@archie/db';
import { HostingRefusal, refusal } from './hosting-reason.js';
import { postgresTool } from './pg-tools.js';

// Each step fails with its own code, so an update that stops here says where (hosting-reason.js).
export const step = async (reason, run) => { try { return await run(); } catch (error) { throw refusal(reason, error); } };
export const CONNECT_TIMEOUT_MS = 30_000;

/**
 * The dump and the vault as one pair, from one snapshot. inspect, when given, reads the same snapshot once the dump is
 * done (operator-backup.js): it gets the open connection and the snapshot's name.
 */
export async function capturePair({ databaseUrl, readVault, output, signal, inspect }) {
  const db = await step('DB_CONNECT', () => connect(databaseUrl, { connectTimeoutMs: CONNECT_TIMEOUT_MS }));
  try {
    const vault = await step('BACKUP_VAULT_READ', readVault);
    const snapshot = await step('BACKUP_SNAPSHOT', async () => {
      await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      return (await db.query('SELECT pg_export_snapshot() AS snapshot')).rows[0].snapshot;
    });
    // Pending credentials remain fenced by their status in the SQL snapshot.
    // Only an active credential promises a usable key in the sealed file.
    // Read the tool auth mode without assuming the connector migration has run.
    const { rows } = await step('BACKUP_SNAPSHOT', () => db.query(`
      SELECT secret_ref FROM connections AS c
      WHERE status = 'active' AND (
        provider = 'anthropic'
        OR (provider LIKE 'mcp:%' AND to_jsonb(c)->>'auth' IN ('key', 'sign_in'))
      )`));
    const entries = vault ? JSON.parse(Buffer.from(vault).toString('utf8')) : {};
    if (rows.some(({ secret_ref }) => !secret_ref || !Object.hasOwn(entries, secret_ref))) {
      throw new HostingRefusal('BACKUP_CREDENTIALS', {}, 'Sealed credential state changed during backup');
    }
    await step('PG_DUMP', () => postgresTool('pg_dump', ['--format=custom', '--no-password', '--exclude-schema', 'archie_restore', '--snapshot', snapshot], databaseUrl, { output: output(), signal }));
    if (inspect) await step('BACKUP_INSPECT', () => inspect({ db, snapshot }));
    const after = await step('BACKUP_VAULT_READ', readVault);
    if (!!vault !== !!after || (vault && !Buffer.from(vault).equals(Buffer.from(after)))) {
      throw new HostingRefusal('BACKUP_VAULT_CHANGED', {}, 'Sealed vault changed during backup');
    }
    return vault;
  } finally { await db.close(); }
}
