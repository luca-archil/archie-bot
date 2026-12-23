// Setup's wait for a new service to answer /healthz with the expected release.
// The service migrates its database before it listens (deploy/migrate-on-start.js), and a paused database can take that
// migration to its worst case, so the window covers that worst case plus a margin for the migration steps and boot.
import { setTimeout as delay } from 'node:timers/promises';
import { MIGRATION_WORST_CASE_MS } from './migrate-on-start.js';
import { PRE_MIGRATION_WORST_CASE_MS } from './pre-migration-backup.js';
import { LOGIN_WORST_CASE_MS } from './runtime-logins.js';

export const HEALTH_MARGIN_MS = 90_000;
// The pre-migration backup runs first and the programs' database logins are made last, each inside its own bound.
export const HEALTH_WINDOW_MS = PRE_MIGRATION_WORST_CASE_MS + MIGRATION_WORST_CASE_MS + LOGIN_WORST_CASE_MS + HEALTH_MARGIN_MS;

// keyless: the launch id of an image step that must have no Discord key (archil.js update). The launcher that serves says both, in this answer.
// heard: called when that launch says so in any answer, also one that is not healthy (yet).
// stopped: asked now and then while there is no such answer; true ends the wait, because that start will never serve.
export async function checkHealth(origin, build, { keyless, heard, stopped, fetchHealth = fetch, sleep = delay, now = Date.now, windowMs = HEALTH_WINDOW_MS } = {}) {
  const deadline = now() + windowMs;
  const absent = (headers) => headers.get('x-archie-launch') === keyless && headers.get('x-archie-discord-key') === 'absent';
  const says = (headers) => headers.get('x-archie-release') === build && (keyless === undefined || absent(headers));
  let tries = 0;
  do {
    try {
      const response = await fetchHealth(`${origin}/healthz`, { redirect: 'error', signal: AbortSignal.timeout(4000) });
      if (keyless !== undefined && says(response.headers)) await heard?.();
      if (response.ok && says(response.headers) && (await response.json()).ok === true) return true;
    } catch { /* give the new service time to wake and migrate */ }
    if (stopped && ++tries % 5 === 0 && await stopped()) return false;
    await sleep(2000);
  } while (now() < deadline);
  return false;
}
