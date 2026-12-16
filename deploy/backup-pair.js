import { connect } from '@archie/db';
import { postgresTool } from './pg-tools.js';

export async function capturePair({ databaseUrl, readVault, output, signal }) {
  const db = await connect(databaseUrl);
  try {
    const vault = await readVault();
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const { rows: [{ snapshot }] } = await db.query('SELECT pg_export_snapshot() AS snapshot');
    const { rows } = await db.query("SELECT status, secret_ref FROM connections WHERE provider = 'anthropic'");
    const refs = Object.keys(vault ? JSON.parse(vault) : {}).filter((key) => key.startsWith('anthropic/'));
    const active = new Set(rows.map(({ secret_ref }) => secret_ref));
    if (rows.some(({ status, secret_ref }) => status !== 'active' || !secret_ref)
        || refs.some((ref) => !active.has(ref)) || [...active].some((ref) => !refs.includes(ref))) {
      throw new Error('Claude credential state changed during backup');
    }
    await postgresTool('pg_dump', ['--format=custom', '--no-password', '--snapshot', snapshot], databaseUrl, { output: output(), signal });
    const after = await readVault();
    if (!!vault !== !!after || (vault && !Buffer.from(vault).equals(Buffer.from(after)))) {
      throw new Error('Sealed vault changed during backup');
    }
    return vault;
  } finally { await db.close(); }
}
