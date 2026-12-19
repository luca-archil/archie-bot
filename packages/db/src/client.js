// A minimal database handle: { query(sql, params) → { rows }, exec(sql), close() }.
// The migrator and tests only depend on this shape, so the driver can change.
import pg from 'pg';
import { pgConnectionString } from './tls.js';

/**
 * TCP keepalive on every connection. A service can sit idle for hours, and a network device between it and the database
 * may then quietly forget the connection: the next query hung until its timeout, which made Luca's first DM slow and
 * failed it twice. A probe every few seconds while idle keeps the connection known along the way.
 */
const KEEP_ALIVE = { keepAlive: true, keepAliveInitialDelayMillis: 10_000 };

/** Connect to Postgres with node-postgres. Uses one client so session locks work. */
/**
 * `statementTimeoutMs` makes the server itself stop any statement, lock wait or open transaction that runs longer,
 * so the work ends even when the caller has already hung up.
 */
export async function connect(databaseUrl, { connectTimeoutMs, statementTimeoutMs } = {}) {
  if (statementTimeoutMs !== undefined && !(Number.isInteger(statementTimeoutMs) && statementTimeoutMs > 0)) {
    throw new Error('statementTimeoutMs must be a positive whole number of milliseconds');
  }
  const client = new pg.Client({ connectionString: pgConnectionString(databaseUrl), ...KEEP_ALIVE, ...(connectTimeoutMs ? { connectionTimeoutMillis: connectTimeoutMs } : {}) });
  // A connection that breaks later emits 'error' on the client; without a listener that crashes the process.
  // The handle rejects `lost` instead, so callers can stop waiting and retry.
  let markLost;
  const lost = new Promise((_, reject) => { markLost = reject; });
  lost.catch(() => {});
  client.on('error', (error) => markLost(error));
  await client.connect();
  if (statementTimeoutMs) {
    try {
      await client.query(`SET statement_timeout = ${statementTimeoutMs}; SET lock_timeout = ${statementTimeoutMs}; `
        + `SET idle_in_transaction_session_timeout = ${statementTimeoutMs}`);
    } catch (error) {
      await client.end().catch(() => {});
      throw error;
    }
  }
  return {
    lost,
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

  function retire(session, error = new Error('Database connection was lost')) {
    if (current !== session) return;
    current = undefined;
    session.rejectStartup(error);
    nextAttemptAt = Date.now() + backoffMs;
    backoffMs = Math.min(backoffMs * 2, 5000);
    return session.client.end().catch(() => {});
  }

  async function available() {
    if (closed) throw new Error('Database connection is closed');
    if (!current && Date.now() < nextAttemptAt) throw new Error('Database reconnect is backed off');
    if (!current) {
      const client = new pg.Client({ connectionString: pgConnectionString(databaseUrl), connectionTimeoutMillis: connectTimeoutMs, ...KEEP_ALIVE });
      let rejectStartup;
      const stopped = new Promise((_, reject) => { rejectStartup = reject; });
      const session = { client, rejectStartup, ready: null };
      current = session;
      client.on('error', (error) => retire(session, error));
      client.once('end', () => retire(session));
      // Ending pg during startup can leave its connect promise unsettled.
      // The session lifetime independently releases all waiting queries.
      session.ready = Promise.race([client.connect(), stopped]).then(() => {
        if (current !== session) throw new Error('Database connection was lost during startup');
        backoffMs = 250;
      }).catch((error) => {
        retire(session, error);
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
      const expiresAt = performance.now() + queryTimeoutMs;
      const timeout = new Error('Database query timed out');
      let timer;
      let started;
      let timedOut = false;
      try {
        const deadline = new Promise((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(timeout);
            if (started) retire(started, timeout);
          }, queryTimeoutMs);
        });
        const work = available().then((session) => {
          if (timedOut || performance.now() >= expiresAt) throw timeout;
          if (current !== session) throw new Error('Database connection was lost');
          started = session;
          return session.client.query(sql, params);
        });
        return await Promise.race([work, deadline]);
      } finally {
        clearTimeout(timer);
      }
    },
    async close() {
      closed = true;
      if (current) await retire(current, new Error('Database connection is closed'));
    },
  };
}
