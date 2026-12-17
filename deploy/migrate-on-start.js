// Brings the database schema up to date from inside the service, before archie starts.
// Setup can't always open a Postgres connection from the operator's machine (a relay that only passes HTTPS on port 443
// drops it), but the service always reaches its own database. Migrations hold an advisory lock and run each step in its
// own transaction, so two instances starting together, or a retry after a dropped connection, are safe.
// A paused database wakes on the first connection, so connecting may take a while. After the last failed attempt this
// throws, the process exits with an error and the host starts it again.
import { setTimeout as delay } from 'node:timers/promises';

// Only the error's kind is ever shown: a driver message can repeat parts of the connection string, and Node prints an
// error's cause along with it, so the caught error is deliberately not attached to the one thrown.
// A connect timeout from pg has no code, so it gets a fixed word; the message is only matched, never shown.
const kind = (error) => error?.code || (/timeout/i.test(error?.message ?? '') ? 'timeout' : error?.name || 'Error');

export const MIGRATION_LIMITS = Object.freeze({ attempts: 4, connectTimeoutMs: 60_000, waitMs: 5000 });
// The longest a start can wait for its database before it serves /healthz or gives up (the migration steps themselves
// come on top, and setup's health window leaves a margin for them: deploy/health-check.js).
export const MIGRATION_WORST_CASE_MS = MIGRATION_LIMITS.attempts * MIGRATION_LIMITS.connectTimeoutMs
  + (MIGRATION_LIMITS.attempts - 1) * MIGRATION_LIMITS.waitMs;

export async function migrateOnStart({ databaseUrl, connect, migrateUp, attempts = MIGRATION_LIMITS.attempts,
  connectTimeoutMs = MIGRATION_LIMITS.connectTimeoutMs, waitMs = MIGRATION_LIMITS.waitMs, sleep = delay, log = console.log }) {
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  let failure;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (failure) {
      log(`start: database not ready, attempt ${attempt - 1} of ${attempts} failed (${kind(failure)})`);
      await sleep(waitMs);
    }
    let db;
    try {
      db = await connect(databaseUrl, { connectTimeoutMs });
      const applied = await migrateUp(db);
      log(`start: database schema up to date${applied.length ? `, applied ${applied.join(', ')}` : ''}`);
      return applied;
    } catch (error) {
      failure = error;
    } finally {
      await db?.close().catch(() => {});
    }
  }
  throw new Error(`Database migration failed after ${attempts} attempts (${kind(failure)})`);
}
