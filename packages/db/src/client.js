// A minimal database handle: { query(sql, params) → { rows }, exec(sql), close() }.
// The migrator and tests only depend on this shape, so the driver can change.
import pg from 'pg';

/** Connect to Postgres with node-postgres. Uses one client so session locks work. */
export async function connect(databaseUrl) {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  return {
    query: (sql, params) => client.query(sql, params),
    // Multi-statement SQL (migration files) goes through the simple query protocol.
    exec: async (sql) => { await client.query(sql); },
    close: () => client.end(),
  };
}
