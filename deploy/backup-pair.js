import { connect } from '@archie/db';
import { postgresTool } from './pg-tools.js';

export async function capturePair({ databaseUrl, readVault, output, signal }) {
  const db = await connect(databaseUrl);
  try {
    const vault = await readVault();
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const { rows: [{ snapshot }] } = await db.query('SELECT pg_export_snapshot() AS snapshot');
    // Pending credentials remain fenced by their status in the SQL snapshot.
    // Only an active credential promises a usable key in the sealed file.
    // Read the tool auth mode without assuming the connector migration has run.
    const { rows } = await db.query(`
      SELECT secret_ref FROM connections AS c
      WHERE status = 'active' AND (
        provider = 'anthropic'
        OR (provider LIKE 'mcp:%' AND to_jsonb(c)->>'auth' IN ('key', 'sign_in'))
      )`);
    const entries = vault ? JSON.parse(Buffer.from(vault).toString('utf8')) : {};
    if (rows.some(({ secret_ref }) => !secret_ref || !Object.hasOwn(entries, secret_ref))) {
      throw new Error('Sealed credential state changed during backup');
    }
    await postgresTool('pg_dump', ['--format=custom', '--no-password', '--exclude-schema', 'archie_restore', '--snapshot', snapshot], databaseUrl, { output: output(), signal });
    const after = await readVault();
    if (!!vault !== !!after || (vault && !Buffer.from(vault).equals(Buffer.from(after)))) {
      throw new Error('Sealed vault changed during backup');
    }
    return vault;
  } finally { await db.close(); }
}
