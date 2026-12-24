// Setup's wait for a new service to answer /healthz with the expected release.
// The service migrates its database before it listens (deploy/migrate-on-start.js), and a paused database can take that
// migration to its worst case, so the window covers that worst case plus a margin for the migration steps and boot.
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { readTaken } from './own-backup.js';
import { peopleDigest } from './people-start.js';
import { MIGRATION_WORST_CASE_MS } from './migrate-on-start.js';
import { PRE_MIGRATION_WORST_CASE_MS } from './pre-migration-backup.js';
import { LOGIN_WORST_CASE_MS } from './runtime-logins.js';
import { isSecretsKey, isSecretsUse } from './secrets-file.js';

export const HEALTH_MARGIN_MS = 90_000;
// The pre-migration backup runs first and the programs' database logins are made last, each inside its own bound.
export const HEALTH_WINDOW_MS = PRE_MIGRATION_WORST_CASE_MS + MIGRATION_WORST_CASE_MS + LOGIN_WORST_CASE_MS + HEALTH_MARGIN_MS;

// keyless: the launch id of an image step that must have no Discord key (archil.js update). The launcher that serves says both, in this answer.
// people: the people part of the start command (people-start.js), once it has one: only a start with that very part counts.
// heard: called when that launch says so in any answer, also one that is not healthy (yet).
// stopped: asked now and then while there is no such answer; true ends the wait, because that start will never serve.
export async function checkHealth(origin, build, { keyless, people, heard, stopped, fetchHealth = fetch, sleep = delay, now = Date.now, windowMs = HEALTH_WINDOW_MS } = {}) {
  const deadline = now() + windowMs;
  const absent = (headers) => headers.get('x-archie-launch') === keyless && headers.get('x-archie-discord-key') === 'absent';
  const says = (headers) => headers.get('x-archie-release') === build && (keyless === undefined || absent(headers));
  const listed = (headers) => people === undefined || headers.get('x-archie-people') === peopleDigest(people);
  let tries = 0;
  do {
    try {
      const response = await fetchHealth(`${origin}/healthz`, { redirect: 'error', signal: AbortSignal.timeout(4000) });
      if (keyless !== undefined && says(response.headers)) await heard?.();
      if (response.ok && says(response.headers) && listed(response.headers) && (await response.json()).ok === true) return true;
    } catch { /* give the new service time to wake and migrate */ }
    if (stopped && ++tries % 5 === 0 && await stopped()) return false;
    await sleep(2000);
  } while (now() < deadline);
  return false;
}

/**
 * What the launcher that serves now says of its own programs (isolation-pass.js): { startup, logins, discordKey }, or undefined unless it is a
 * healthy answer of this release, with these settings, that found them apart. It repeats the number made up here, so it is not a stored one.
 */
export async function readIsolation(origin, build, { settings, fetchHealth = fetch, nonce = randomBytes(16).toString('hex') } = {}) {
  try {
    const response = await fetchHealth(`${origin}/healthz`, { redirect: 'error', cache: 'no-store', headers: { 'cache-control': 'no-cache', 'x-archie-nonce': nonce }, signal: AbortSignal.timeout(10_000) });
    const said = (name) => response.headers.get(`x-archie-${name}`);
    const [startup, logins, discordKey] = [said('startup'), said('logins'), said('discord-key')];
    if (!response.ok || (await response.json()).ok !== true || said('nonce') !== nonce || said('release') !== build || said('isolation') !== 'proven'
      || typeof settings !== 'string' || said('settings') !== settings
      || !/^[a-f0-9]{32}$/.test(startup ?? '') || !/^[a-f0-9]{64}$/.test(logins ?? '') || !['absent', 'web-worker'].includes(discordKey)) return undefined;
    return { startup, logins, discordKey };
  } catch { return undefined; }
}

/**
 * What the launcher that serves now says of the backup its start took (own-backup.js): { createdAt, dump, vault }, null when it took none, or
 * undefined when it does not say (an image from before this, or programs that are not apart). Asked a few times: it looks at its programs first.
 */
export async function readOwnBackup(origin, build, { fetchHealth = fetch, nonces = () => randomBytes(16).toString('hex'), sleep = delay, tries = 5 } = {}) {
  for (let left = tries; left > 0; left--) {
    try {
      const nonce = nonces();
      const response = await fetchHealth(`${origin}/healthz`, { redirect: 'error', cache: 'no-store', headers: { 'cache-control': 'no-cache', 'x-archie-nonce': nonce }, signal: AbortSignal.timeout(10_000) });
      const said = (name) => response.headers.get(`x-archie-${name}`);
      if (response.ok && (await response.json()).ok === true && said('nonce') === nonce && said('release') === build && said('isolation') === 'proven') {
        return readTaken(said('backup'));
      }
    } catch { /* asked again */ }
    if (left > 1) await sleep(2000);
  }
  return undefined;
}

/**
 * What the launcher that serves now says of its secrets file (secrets-file.js): { key, use }, the public key to seal a value with and
 * what its start command names (undefined: nothing). Undefined unless it is a healthy answer of this release to the number made up here.
 */
export async function readSecretsState(origin, build, { fetchHealth = fetch, nonce = randomBytes(16).toString('hex') } = {}) {
  try {
    const response = await fetchHealth(`${origin}/healthz`, { redirect: 'error', cache: 'no-store', headers: { 'cache-control': 'no-cache', 'x-archie-nonce': nonce }, signal: AbortSignal.timeout(10_000) });
    const said = (name) => response.headers.get(`x-archie-${name}`);
    const [key, use] = [said('secrets-key'), said('secrets-file')];
    if (!response.ok || (await response.json()).ok !== true || said('nonce') !== nonce || said('release') !== build
      || !isSecretsKey(key) || !(use === 'none' || isSecretsUse(use))) return undefined;
    return { key, use: use === 'none' ? undefined : use };
  } catch { return undefined; }
}
