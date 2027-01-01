// Brings the database schema up to date from inside the service, before archie starts.
// Setup can't always open a Postgres connection from the operator's machine (a relay that only passes HTTPS on port 443
// drops it), but the service always reaches its own database. Migrations hold an advisory lock and run each step in its
// own transaction, so two instances starting together, or a retry after a dropped connection, are safe.
// A paused database wakes on the first connection, so connecting may take a while. After the last failed attempt this
// throws, the process exits with an error and the host starts it again.
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import { dbError } from '@archie/db';

const failureSummary = (error) => {
  const detail = dbError(error);
  const kind = detail.code ?? detail.kind ?? 'Error';
  const schema = [detail.table && `table=${detail.table}`, detail.constraint && `constraint=${detail.constraint}`]
    .filter(Boolean);
  return schema.length ? `(${kind}) ${[detail.error, ...schema].join(' ')}` : `(${kind})`;
};

// Each attempt is bounded end to end: connecting, waiting for the migration lock and running the steps. A stopped
// attempt closes its connection, which rolls back an open step and releases the session's advisory lock. The server
// also limits every statement, lock wait and open transaction on that connection to the migration time, so work it
// is still doing after the close ends by itself too.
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

/** '0016 to 0092, 0094': three or more in a row are written as one. The day log leaves out a line of more than 500 characters (disk-log.js), and a list of them all gets there. */
export function ranges(ids) {
  const runs = [];
  for (const id of ids) {
    const run = runs.at(-1);
    if (run && Number(id) === Number(run.at(-1)) + 1) run.push(id); else runs.push([id]);
  }
  return runs.map((run) => (run.length > 2 ? `${run[0]} to ${run.at(-1)}` : run.join(', '))).join(', ');
}

/** Which service this is, for a migration that is for one service only (0096): the SHA-256 of its address, as the repository is public. */
export const serviceMark = (address) => createHash('sha256').update(address).digest('hex');

export async function migrateOnStart({ databaseUrl, address, connect, migrateUp, attempts = MIGRATION_LIMITS.attempts,
  connectTimeoutMs = MIGRATION_LIMITS.connectTimeoutMs, migrateTimeoutMs = MIGRATION_LIMITS.migrateTimeoutMs,
  closeTimeoutMs = MIGRATION_LIMITS.closeTimeoutMs, waitMs = MIGRATION_LIMITS.waitMs, sleep = delay, log = console.log }) {
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  let failure;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (failure) {
      log(`start: database not ready, attempt ${attempt - 1} of ${attempts} failed ${failureSummary(failure)}`);
      await sleep(waitMs);
    }
    let db;
    const limit = within(connectTimeoutMs + migrateTimeoutMs, 'migration');
    try {
      const connecting = connect(databaseUrl, { connectTimeoutMs, statementTimeoutMs: migrateTimeoutMs });
      // A connection that only opens after the limit is closed at once instead of being left open.
      connecting.then((late) => { if (limit.fired) late?.close().catch(() => {}); }, () => {});
      db = await Promise.race([connecting, limit.expired]);
      // For this session only, and from the service's own environment: nothing of it is in the database, or in a copy of that.
      if (address) await Promise.race([db.query("SELECT set_config('archie.service', $1, false)", [serviceMark(address)]), limit.expired, ...(db.lost ? [db.lost] : [])]);
      const applied = await Promise.race([migrateUp(db), limit.expired, ...(db.lost ? [db.lost] : [])]);
      log(`start: database schema up to date${applied.length ? `, applied ${ranges(applied)}` : ''}`);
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
  throw new Error(`Database migration failed after ${attempts} attempts ${failureSummary(failure)}`);
}
