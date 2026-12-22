// A minimal database handle: { query(sql, params) → { rows }, exec(sql), close() }.
// The migrator and tests only depend on this shape, so the driver can change.
import { once } from 'node:events';
import pg from 'pg';
import { pgConnectionString } from './tls.js';
import { RUNTIME_LOGIN_CHECK, RUNTIME_ROLES } from './runtime.js';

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

// pg-pool removes its idle listener before invoking the checkout callback. Install
// the checked-out listener in that callback, before returning to the socket reader.
function checkout(pool, onError = () => {}) {
  return new Promise((resolve, reject) => {
    pool.connect((error, client, release) => {
      if (error) { reject(error); return; }
      let failure;
      const failed = (err) => {
        failure ??= err;
        onError(err);
      };
      client.on('error', failed);
      resolve({
        client,
        get failure() { return failure; },
        release(error) {
          release(error ?? failure);
          client.off('error', failed);
        },
      });
    });
  });
}

async function inTransaction(query, fn) {
  await query('BEGIN ISOLATION LEVEL READ COMMITTED');
  try {
    const result = await fn({ query });
    await query('COMMIT');
    return result;
  } catch (error) {
    await query('ROLLBACK').catch(() => {});
    throw error;
  }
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
  let lease;
  let closing;
  let markLost;
  const lost = new Promise((_, reject) => { markLost = reject; });
  lost.catch(() => {});
  pool.on('error', markLost);
  const close = () => {
    if (!closing) {
      // This session may still hold a transaction or lock. Always discard it.
      const removed = lease ? once(pool, 'remove') : undefined;
      lease?.release(true);
      closing = Promise.all([removed, pool.end()]).then(() => {});
    }
    return closing;
  };
  try {
    lease = await checkout(pool, markLost);
    if (lease.failure) throw lease.failure;
    const query = (sql, params) => lease.client.query(sql, params);
    if (statementTimeoutMs) {
      // Set server-side limits so work ends even if the caller already hung up.
      await query(`SET statement_timeout = ${statementTimeoutMs}; SET lock_timeout = ${statementTimeoutMs}; `
        + `SET idle_in_transaction_session_timeout = ${statementTimeoutMs}`);
    }
    return {
      lost,
      query,
      transaction: (fn) => inTransaction(query, fn),
      // Multi-statement SQL (migration files) goes through the simple query protocol.
      exec: async (sql) => { await query(sql); },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export function validPoolSize(value) {
  return (typeof value === 'string' || typeof value === 'number') && /^(?:[1-9]|[1-4][0-9]|50)$/.test(String(value));
}

function poolSize(value) {
  if (!validPoolSize(value)) {
    throw Object.assign(new Error('ARCHIE_DB_POOL_MAX must be a whole number from 1 to 50'), { code: 'DB_POOL_SIZE' });
  }
  return Number(value);
}

/**
 * A lost or timed-out query may have committed, so only later calls use a replacement.
 * With service ('gateway', 'web' or 'worker') every NEW connection, at start and after any reconnect, first checks that its login
 * is exactly that service's runtime login (see runtime.js); one that is not is closed and the connection attempt fails, so a
 * program on the wrong login (the admin one, or one that gained a role) never serves.
 */
export async function connectRuntime(databaseUrl, {
  service, login, connectTimeoutMs = 60_000, queryTimeoutMs = 15_000, statementTimeoutMs,
  defaultMax = 10, max = process.env.ARCHIE_DB_POOL_MAX ?? defaultMax, onIdleError = () => {},
} = {}) {
  const connecting = new Set();
  const stopQueries = new Set();
  // pg.Pool drains checked-out clients but doesn't interrupt a pending handshake on end().
  // Track those clients so close can interrupt startup just as pg's connect timeout does.
  const role = service === undefined ? null : RUNTIME_ROLES[service];
  if (service !== undefined && !role) throw new Error(`unknown runtime service ${String(service)}`);
  class RuntimeClient extends pg.Client {
    connect(callback) {
      connecting.add(this);
      // The pool listens for this client's errors, and close() stops interrupting it, only once the callback has run. Until the
      // login check is over both stay here: a socket that drops meanwhile is a failed connection attempt, not an uncaught error.
      const handOff = (error) => {
        connecting.delete(this);
        callback(error);
      };
      super.connect((error) => {
        if (error || !role) { handOff(error); return; }
        let settled = false;
        const settle = (failure) => {
          if (settled) return;
          settled = true;
          const done = () => { handOff(failure); this.off('error', settle); };
          if (failure) Promise.resolve(this.end()).catch(() => {}).then(done);
          else done();
        };
        this.on('error', settle);
        this.query(RUNTIME_LOGIN_CHECK, [role, login ?? null], (checkError, result) => {
          if (checkError || result?.rows?.[0]?.ok === true) settle(checkError);
          else settle(Object.assign(new Error(`this database login is not an isolated ${role} runtime login`), { code: 'DB_RUNTIME_LOGIN' }));
        });
      });
    }
  }

  const pool = new pg.Pool({ ...poolOptions(databaseUrl, connectTimeoutMs), max: poolSize(max), Client: RuntimeClient, ...(statementTimeoutMs ? { statement_timeout: statementTimeoutMs } : {}) });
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
    const lease = await checkout(pool);
    lease.release();
    if (lease.failure) throw lease.failure;
  } catch (error) {
    await pool.end();
    throw error;
  }

  async function run(fn) {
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
    let lease;
    let discard;
    const canceled = () => cancellation ?? (performance.now() >= expiresAt ? timeout : null);
    try {
      const acquiring = checkout(pool, stop).then((acquired) => {
        const failure = canceled();
        if (failure) {
          acquired.release();
          throw failure;
        }
        lease = acquired;
      });
      await Promise.race([acquiring, stopped]);
      // A timed-out transaction must not submit any more SQL, including a late commit.
      const query = async (sql, params) => {
        const failure = canceled();
        if (failure) throw failure;
        return lease.client.query(sql, params);
      };
      return await Promise.race([fn(query), stopped]);
    } catch (error) {
      discard = error;
      throw error;
    } finally {
      clearTimeout(timer);
      stopQueries.delete(stop);
      lease?.release(discard);
      if (discard && (!lease || lease.failure || discard === timeout)) backOffIfEmpty();
    }
  }

  return {
    query: (sql, params) => run((query) => query(sql, params)),
    transaction: (fn) => run((query) => inTransaction(query, fn)),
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
