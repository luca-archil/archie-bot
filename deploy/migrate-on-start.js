// Brings the database schema up to date from inside the service, before archie starts.
// Setup can't always open a Postgres connection from the operator's machine (a relay that only passes HTTPS on port 443
// drops it), but the service always reaches its own database. Migrations hold an advisory lock and run each step in its
// own transaction, so two instances starting together, or a retry after a dropped connection, are safe.
// A paused database wakes on the first connection, so connecting may take a while. After the last failed attempt this
// throws, the process exits with an error and the host starts it again.
import { setTimeout as delay } from 'node:timers/promises';

// Only the error's kind is ever shown, and only when it looks like one: a driver message can repeat parts of the
// connection string, and Node prints an error's cause along with it, so the caught error is never attached or printed.
const NAMES = new Set(['Error', 'TypeError', 'RangeError', 'AggregateError', 'DatabaseError', 'TimeoutError', 'AbortError']);
const kind = (error) => {
  if (typeof error?.code === 'string' && /^[A-Z0-9_]{2,32}$/.test(error.code)) return error.code;
  if (/timeout/i.test(String(error?.message ?? ''))) return 'timeout';
  return NAMES.has(error?.name) ? error.name : 'Error';
};

// Each attempt is bounded end to end: connecting, waiting for the migration lock and running the steps. A stopped
// attempt closes its connection, which rolls back an open step and releases the session's advisory lock.
export const MIGRATION_LIMITS = Object.freeze({ attempts: 3, connectTimeoutMs: 60_000, migrateTimeoutMs: 60_000, closeTimeoutMs: 5000, waitMs: 5000 });
// The longest a start can take before it serves /healthz or gives up; setup's health window adds a margin for boot
// (deploy/health-check.js).
export const MIGRATION_WORST_CASE_MS = MIGRATION_LIMITS.attempts
  * (MIGRATION_LIMITS.connectTimeoutMs + MIGRATION_LIMITS.migrateTimeoutMs + MIGRATION_LIMITS.closeTimeoutMs)
  + (MIGRATION_LIMITS.attempts - 1) * MIGRATION_LIMITS.waitMs;

function within(ms, what) {
  const controller = new AbortController();
  const limit = { fired: false, cancel: () => controller.abort() };
  limit.expired = delay(ms, undefined, { signal: controller.signal }).then(() => {
    limit.fired = true;
    throw Object.assign(new Error(`${what} timeout`), { code: 'TIMEOUT' });
  }, () => new Promise(() => {}));
  return limit;
}

export async function migrateOnStart({ databaseUrl, connect, migrateUp, attempts = MIGRATION_LIMITS.attempts,
  connectTimeoutMs = MIGRATION_LIMITS.connectTimeoutMs, migrateTimeoutMs = MIGRATION_LIMITS.migrateTimeoutMs,
  closeTimeoutMs = MIGRATION_LIMITS.closeTimeoutMs, waitMs = MIGRATION_LIMITS.waitMs, sleep = delay, log = console.log }) {
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  let failure;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (failure) {
      log(`start: database not ready, attempt ${attempt - 1} of ${attempts} failed (${kind(failure)})`);
      await sleep(waitMs);
    }
    let db;
    const limit = within(connectTimeoutMs + migrateTimeoutMs, 'migration');
    try {
      const connecting = connect(databaseUrl, { connectTimeoutMs });
      // A connection that only opens after the limit is closed at once instead of being left open.
      connecting.then((late) => { if (limit.fired) late?.close().catch(() => {}); }, () => {});
      db = await Promise.race([connecting, limit.expired]);
      const applied = await Promise.race([migrateUp(db), limit.expired, ...(db.lost ? [db.lost] : [])]);
      log(`start: database schema up to date${applied.length ? `, applied ${applied.join(', ')}` : ''}`);
      return applied;
    } catch (error) {
      failure = error;
    } finally {
      limit.cancel();
      if (db) {
        const closing = within(closeTimeoutMs, 'close');
        await Promise.race([db.close().catch(() => {}), closing.expired.catch(() => {})]);
        closing.cancel();
      }
    }
  }
  throw new Error(`Database migration failed after ${attempts} attempts (${kind(failure)})`);
}
