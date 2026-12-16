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

/**
 * One reconnecting connection for service queries. A lost query may have
 * committed, so only later calls can use the replacement connection.
 * Session-bound operations such as migrations use connect() instead.
 */
export async function connectRuntime(databaseUrl, { connectTimeoutMs = 60_000, queryTimeoutMs = 15_000 } = {}) {
  let current;
  let closed = false;
  let nextAttemptAt = 0;
  let backoffMs = 250;

  function retire(session) {
    if (current !== session) return;
    current = undefined;
    nextAttemptAt = Date.now() + backoffMs;
    backoffMs = Math.min(backoffMs * 2, 5000);
    return session.client.end().catch(() => {});
  }

  async function available() {
    if (closed) throw new Error('Database connection is closed');
    if (!current && Date.now() < nextAttemptAt) throw new Error('Database reconnect is backed off');
    if (!current) {
      const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: connectTimeoutMs });
      const session = { client, ready: null };
      current = session;
      client.on('error', () => retire(session));
      client.once('end', () => retire(session));
      session.ready = client.connect().then(() => {
        if (current !== session) throw new Error('Database connection was lost during startup');
        backoffMs = 250;
      }).catch((error) => {
        retire(session);
        throw error;
      });
    }
    const session = current;
    await session.ready;
    if (current !== session) throw new Error('Database connection was lost');
    return session;
  }

  await available();

  return {
    async query(sql, params) {
      const session = await available();
      let timer;
      try {
        const deadline = new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error('Database query timed out'));
            retire(session);
          }, queryTimeoutMs);
        });
        return await Promise.race([session.client.query(sql, params), deadline]);
      } finally {
        clearTimeout(timer);
      }
    },
    async close() {
      closed = true;
      if (current) await retire(current);
    },
  };
}
