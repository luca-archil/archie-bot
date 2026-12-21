// A minimal database handle: { query(sql, params) → { rows }, exec(sql), close() }.
// The migrator and tests only depend on this shape, so the driver can change.
import { once } from 'node:events';
import pg from 'pg';
import { pgConnectionString } from './tls.js';

/**
 * TCP keepalive on every connection. A service can sit idle for hours, and a network device between it and the database
 * may then quietly forget the connection: the next query hung until its timeout, which made Luca's first DM slow and
 * failed it twice. A probe every few seconds while idle keeps the connection known along the way.
 */
const KEEP_ALIVE = { keepAlive: true, keepAliveInitialDelayMillis: 10_000 };

const IDLE_TIMEOUT_MS = 30_000;

function poolOptions(databaseUrl, connectTimeoutMs) {
  return {
    connectionString: pgConnectionString(databaseUrl),
    connectionTimeoutMillis: connectTimeoutMs,
    idleTimeoutMillis: IDLE_TIMEOUT_MS,
    ...KEEP_ALIVE,
  };
}

/**
 * Reserve one connection for work that uses advisory locks, transactions or snapshots.
 * Callers close the session in finally, which also rolls back any open transaction.
 */
export async function connect(databaseUrl, { connectTimeoutMs, statementTimeoutMs } = {}) {
  if (statementTimeoutMs !== undefined && !(Number.isInteger(statementTimeoutMs) && statementTimeoutMs > 0)) {
    throw new Error('statementTimeoutMs must be a positive whole number of milliseconds');
  }
  const pool = new pg.Pool({ ...poolOptions(databaseUrl, connectTimeoutMs), max: 1 });
  let client;
  let closing;
  let markLost;
  const lost = new Promise((_, reject) => { markLost = reject; });
  lost.catch(() => {});
  pool.on('error', markLost);
  const close = () => {
    if (!closing) {
      // This session may still hold a transaction or lock. Always discard it.
      const removed = client ? once(pool, 'remove') : undefined;
      client?.release(true);
      client?.off('error', markLost);
      closing = Promise.all([removed, pool.end()]).then(() => {});
    }
    return closing;
  };
  try {
    client = await pool.connect();
    client.on('error', markLost);
    if (statementTimeoutMs) {
      // Set server-side limits so work ends even if the caller already hung up.
      await client.query(`SET statement_timeout = ${statementTimeoutMs}; SET lock_timeout = ${statementTimeoutMs}; `
        + `SET idle_in_transaction_session_timeout = ${statementTimeoutMs}`);
    }
    return {
      lost,
      query: (sql, params) => client.query(sql, params),
      // Multi-statement SQL (migration files) goes through the simple query protocol.
      exec: async (sql) => { await client.query(sql); },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

function poolSize(value) {
  if (!/^[1-9][0-9]?$/.test(String(value)) || Number(value) > 50) {
    throw Object.assign(new Error('ARCHIE_DB_POOL_MAX must be a whole number from 1 to 50'), { code: 'DB_POOL_SIZE' });
  }
  return Number(value);
}

/** A lost or timed-out query may have committed, so only later calls use a replacement. */
export async function connectRuntime(databaseUrl, {
  connectTimeoutMs = 60_000, queryTimeoutMs = 15_000,
  defaultMax = 10, max = process.env.ARCHIE_DB_POOL_MAX ?? defaultMax, onIdleError = () => {},
} = {}) {
  const connecting = new Set();
  const stopQueries = new Set();
  // pg.Pool drains checked-out clients but doesn't interrupt a pending handshake on end().
  // Track those clients so close can interrupt startup just as pg's connect timeout does.
  class RuntimeClient extends pg.Client {
    connect(callback) {
      connecting.add(this);
      super.connect((error) => {
        connecting.delete(this);
        callback(error);
      });
    }
  }

  const pool = new pg.Pool({ ...poolOptions(databaseUrl, connectTimeoutMs), max: poolSize(max), Client: RuntimeClient });
  const closed = Object.assign(new Error('Database connection is closed'), { code: 'DB_CLOSED' });
  let closing;
  let nextAttemptAt = 0;
  let backoffMs = 250;

  function backOffIfEmpty() {
    if (pool.totalCount !== 0 || closing || Date.now() < nextAttemptAt) return;
    nextAttemptAt = Date.now() + backoffMs;
    backoffMs = Math.min(backoffMs * 2, 5000);
  }

  pool.on('connect', () => { backoffMs = 250; nextAttemptAt = 0; });
  pool.on('error', (error) => {
    backOffIfEmpty();
    onIdleError(error);
  });
  try {
    // Keep startup eager so the service doesn't announce readiness before Postgres answers.
    const client = await pool.connect();
    client.release();
  } catch (error) {
    await pool.end();
    throw error;
  }

  return {
    async query(sql, params) {
      if (closing) throw closed;
      if (pool.totalCount === 0 && Date.now() < nextAttemptAt) throw Object.assign(new Error('Database reconnect is backed off'), { code: 'DB_BACKOFF' });

      const expiresAt = performance.now() + queryTimeoutMs;
      const timeout = Object.assign(new Error('Database query timed out'), { code: 'DB_QUERY_TIMEOUT' });
      let fail;
      const stopped = new Promise((_, reject) => { fail = reject; });
      let cancellation;
      const stop = (error) => {
        cancellation ??= error;
        fail(cancellation);
      };
      stopQueries.add(stop);
      const timer = setTimeout(() => stop(timeout), queryTimeoutMs);
      let client;
      let discard;
      let broken = false;
      const onError = (error) => { broken = true; stop(error); };
      try {
        const acquiring = pool.connect().then((acquired) => {
          if (cancellation || performance.now() >= expiresAt) {
            acquired.release();
            throw cancellation ?? timeout;
          }
          client = acquired;
          client.on('error', onError);
          return client;
        });
        await Promise.race([acquiring, stopped]);
        // An expired write must never be sent, even when checkout won the race with the timer.
        if (cancellation || performance.now() >= expiresAt) throw cancellation ?? timeout;
        return await Promise.race([client.query(sql, params), stopped]);
      } catch (error) {
        discard = error;
        throw error;
      } finally {
        clearTimeout(timer);
        stopQueries.delete(stop);
        if (client) {
          client.release(discard);
          client.off('error', onError);
        }
        if (discard && (!client || broken || discard === timeout)) backOffIfEmpty();
      }
    },
    close() {
      if (!closing) {
        closing = pool.end();
        for (const stop of stopQueries) stop(closed);
        for (const client of connecting) client.connection.stream.destroy();
      }
      return closing;
    },
  };
}
