// One database login per program and launch (gateway, web, worker), made by the release step after the migrations. The hosting's own
// DATABASE_URL (the admin login) backs up, migrates and runs this; the launcher and the programs never get it.
// Design: notes/plan/scoped-runtime-logins.md. Roles belong to the whole server, so each login carries a comment saying which database and
// schema, service, launch and state it is for. Only logins with exactly that comment are ever changed or dropped, and an existing name is
// never taken over. The password is made here, reaches the server only as a SCRAM verifier, and goes to its program in memory.
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { RUNTIME_ROLES, applyRuntimeLayout, connect, connectRuntime } from '@archie/db';

const SERVICES = Object.keys(RUNTIME_ROLES);
const LOCK = 7_203_511_902; // advisory lock: one launch at a time in a database
const CONNECTIONS = 100; // per login: twice the largest pool, so sessions the server has not yet seen drop never keep a program out

// Bounded like the migration before it (migrate-on-start.js); setup's health window includes the worst case.
export const LOGIN_LIMITS = Object.freeze({ attempts: 3, connectTimeoutMs: 20_000, workTimeoutMs: 40_000, closeTimeoutMs: 5000, waitMs: 3000 });
export const LOGIN_WORST_CASE_MS = LOGIN_LIMITS.attempts * (LOGIN_LIMITS.connectTimeoutMs + LOGIN_LIMITS.workTimeoutMs + LOGIN_LIMITS.closeTimeoutMs)
  + (LOGIN_LIMITS.attempts - 1) * LOGIN_LIMITS.waitMs;

export const refuse = (code, message) => Object.assign(new Error(message), { code });
const nameOf = (service, generation) => `archie_${service}_${generation}`;
const isGeneration = (generation) => /^[a-z0-9]{1,32}$/.test(String(generation));
const isAttempt = (attempt) => /^[0-9a-f]{32}$/.test(String(attempt));
const quoted = (name) => pg.escapeIdentifier(name);
const checkGeneration = (generation) => {
  if (!isGeneration(generation)) throw refuse('LOGIN_GENERATION', 'not a launch generation');
  return String(generation);
};

/** What the server keeps for a password (RFC 5803), worked out here so that the password itself is never in SQL or a server log. */
export function scramVerifier(password, salt = randomBytes(16), iterations = 4096) {
  const hmac = (key, text) => createHmac('sha256', key).update(text).digest();
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const stored = createHash('sha256').update(hmac(salted, 'Client Key')).digest('base64');
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${stored}:${hmac(salted, 'Server Key').toString('base64')}`;
}

/** The admin's address with this login's name and password, and nothing left of the admin's. */
function urlFor(adminUrl, login, password) {
  const url = new URL(adminUrl);
  for (const name of ['user', 'password', 'passfile', 'service']) url.searchParams.delete(name); // these would win over the ones set here
  url.username = login;
  url.password = password;
  return url.toString();
}

const lockLaunches = (db) => db.query('SELECT pg_advisory_lock($1::bigint)', [LOCK]);
export const placeOf = async (db) => (await db.query(
  "SELECT 'archie launch login ' || (SELECT oid FROM pg_database WHERE datname = current_database()) || ' ' || quote_ident(current_schema()) || ' ' AS place")).rows[0].place;

/**
 * The logins recorded for this database and schema: { login, generation, state, attempt }. One this file could not have made is not ours.
 * attempt: the operator's id of the first switch the launch belongs to (switch-logins.js), if it was started for one.
 */
export async function recorded(db) {
  const place = await placeOf(db);
  const { rows } = await db.query("SELECT rolname, shobj_description(oid, 'pg_authid') AS note FROM pg_roles WHERE starts_with(shobj_description(oid, 'pg_authid'), $1) ORDER BY rolname", [place]);
  return rows.flatMap(({ rolname, note }) => {
    const [service, generation, state, attempt, more] = note.slice(place.length).split(' ');
    return SERVICES.includes(service) && isGeneration(generation) && rolname === nameOf(service, generation) && ['candidate', 'serving'].includes(state) && (attempt === undefined || isAttempt(attempt)) && more === undefined
      ? [{ login: rolname, generation, state, attempt }] : [];
  });
}

const tail = (attempt) => (attempt === undefined ? '' : ` ${attempt}`);
const comment = (login, note) => `COMMENT ON ROLE ${quoted(login)} IS ${pg.escapeLiteral(note)}`;

/** Makes a launch's three logins in one transaction: all of them, recorded as candidates, or none. */
async function create(db, adminUrl, generation, attempt) {
  const place = await placeOf(db);
  const urls = {};
  await db.transaction(async ({ query }) => {
    // A verifier is not a password, but it does not need to be in the server's log either. Only a superuser may turn that off.
    await query(`SELECT set_config(name, value, true) FROM (VALUES ('log_statement', 'none'), ('log_min_duration_statement', '-1'), ('log_min_error_statement', 'panic')) s(name, value)
      WHERE (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)`);
    for (const service of SERVICES) {
      const login = nameOf(service, generation);
      const password = randomBytes(32).toString('base64url');
      await query(`CREATE ROLE ${quoted(login)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT ${CONNECTIONS} PASSWORD '${scramVerifier(password)}'`);
      await query(`GRANT ${RUNTIME_ROLES[service]} TO ${quoted(login)}`);
      await query(comment(login, `${place}${service} ${generation} candidate${tail(attempt)}`));
      urls[service] = urlFor(adminUrl, login, password);
    }
  });
  return urls;
}

/** Signs in as each program will. connectRuntime refuses a login that is not exactly its service's (packages/db/src/runtime.js). */
async function verify(urls, timeoutMs) {
  await Promise.all(SERVICES.map(async (service) => {
    const db = await connectRuntime(urls[service], { service, login: new URL(urls[service]).username, max: 1, connectTimeoutMs: timeoutMs, queryTimeoutMs: timeoutMs });
    await db.close();
  }));
}

/** Ends recorded logins: no new sign-in, then no open session, then no role. */
export async function retire(db, logins, log) {
  if (!logins.length) return;
  await db.transaction(async ({ query }) => { for (const { login } of logins) await query(`ALTER ROLE ${quoted(login)} NOLOGIN`); });
  const names = logins.map(({ login }) => login);
  const sessions = 'FROM pg_stat_activity WHERE usename = ANY ($1::text[])';
  await db.query(`SELECT pg_terminate_backend(pid, 5000) ${sessions}`, [names]);
  const { rows } = await db.query(`SELECT count(*)::int AS n ${sessions}`, [names]);
  if (rows[0].n > 0) throw refuse('LOGIN_SESSIONS', 'sessions of an earlier launch did not end');
  for (const { login } of logins) {
    // It cannot sign in and has no session, so one that will not drop is no way in: the next launch tries again.
    await db.query(`DROP ROLE ${quoted(login)}`).catch((error) => log(`start: an earlier database login is off but not removed (${/^[0-9A-Z]{5}$/.test(error?.code) ? error.code : 'ERROR'})`));
  }
}

/** Runs work on an admin connection that holds the lock every launch takes, inside these limits. */
export async function asAdmin(adminUrl, work, { connectTimeoutMs, workTimeoutMs, closeTimeoutMs } = LOGIN_LIMITS) {
  // connect() bounds reaching the server, not the first answers after that: both have to fit in the one limit here.
  const connecting = connect(adminUrl, { connectTimeoutMs, statementTimeoutMs: workTimeoutMs });
  const waiting = new AbortController();
  let db;
  try {
    db = await Promise.race([connecting, delay(connectTimeoutMs, undefined, { signal: waiting.signal }).then(() => { throw refuse('TIMEOUT', 'database logins connection timeout'); })]);
  } catch (error) {
    connecting.then((late) => late.close()).catch(() => {}); // one that still comes is not kept
    throw error;
  } finally { waiting.abort(); }
  const timer = new AbortController();
  try {
    return await Promise.race([
      lockLaunches(db).then(() => work(db)),
      db.lost,
      delay(workTimeoutMs, undefined, { signal: timer.signal }).then(() => { throw refuse('TIMEOUT', 'database logins timeout'); }),
    ]);
  } finally {
    timer.abort();
    // Closing the session releases the lock and rolls back an open transaction. It is not waited for longer than this.
    await Promise.race([db.close().catch(() => {}), delay(closeTimeoutMs, undefined, { ref: false })]);
  }
}

// A first switch the operator has given up on. The role cannot sign in; that it exists is the whole message. It is made and looked for
// under the launch lock, so a start of that attempt either finished its logins before it, and they are ended with the rest, or makes none.
const fenceOf = (attempt) => ({ role: `archie_fence_${attempt}`, note: `archie launch fence ${attempt}` });

/** Closes an attempt for good. Under the launch lock; safe to run twice. */
export async function fence(db, attempt) {
  const { role, note } = fenceOf(attempt);
  const found = async () => (await db.query("SELECT rolcanlogin, rolsuper, shobj_description(oid, 'pg_authid') AS note FROM pg_roles WHERE rolname = $1", [role])).rows[0];
  if (!await found()) await db.transaction(async ({ query }) => { await query(`CREATE ROLE ${quoted(role)} NOLOGIN`); await query(comment(role, note)); });
  const made = await found();
  if (!made || made.rolcanlogin || made.rolsuper || made.note !== note) throw refuse('LOGINS_UNCLEAR', 'the fence role is not ours');
}
async function checkFence(db, attempt) {
  if (attempt === undefined) return;
  const { rows } = await db.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [fenceOf(attempt).role]);
  if (rows.length) throw refuse('LOGIN_FENCED', 'the operator has ended this switch');
}

/** Three verified logins for one launch: { gateway, web, worker } addresses. loginsOnStart below is what a release runs. */
export async function createLaunchLogins({ adminUrl, generation, log = console.log }) {
  const launch = checkGeneration(generation);
  return asAdmin(adminUrl, async (db) => {
    const urls = await create(db, adminUrl, launch);
    try { await verify(urls, LOGIN_LIMITS.connectTimeoutMs); } catch (error) {
      await retire(db, (await recorded(db)).filter((l) => l.generation === launch), log);
      throw error;
    }
    return urls;
  });
}

/** Ends one launch's logins, or every recorded one of this database and schema when no generation is given. Safe to run twice. */
export async function retireLaunchLogins({ adminUrl, generation, log = console.log }) {
  const launch = generation === undefined ? null : checkGeneration(generation);
  await asAdmin(adminUrl, async (db) => retire(db, (await recorded(db)).filter((l) => launch === null || l.generation === launch), log));
}

/**
 * The release's step, after the migrations and before any program: puts the role layout back, makes and verifies this launch's
 * logins, and only then ends those of earlier launches. If it throws, nothing may serve. A launch that died half way leaves
 * candidates; the lock means none can belong to a launch still at work, so the next one clears them first and they never add up.
 * first: work that no program may start without, under the same lock and limits (people-start.js); if it fails, no login is made.
 * attempt: the operator's id of a first switch. Its logins carry it, and once the operator has fenced it no start makes any.
 */
export async function loginsOnStart({ adminUrl, attempt, limits = LOGIN_LIMITS, sleep = delay, log = console.log, verifyLogins = verify, before = async () => {}, first = async () => {} }) {
  if (attempt !== undefined && !isAttempt(attempt)) throw refuse('LOGIN_ATTEMPT', 'not a switch attempt');
  let failure;
  for (let n = 1; n <= limits.attempts; n++) {
    if (failure) {
      log(`start: database logins, attempt ${n - 1} of ${limits.attempts} failed (${/^[A-Z0-9_]{1,40}$/.test(String(failure.code)) ? failure.code : 'ERROR'})`);
      await sleep(limits.waitMs);
    }
    const generation = randomBytes(8).toString('hex');
    try {
      const urls = await asAdmin(adminUrl, async (db) => {
        await before(db); // the operator's probe of a late start (switch-logins.js): on this connection, under the lock, before any change
        await checkFence(db, attempt);
        await first(db);
        await retire(db, (await recorded(db)).filter((l) => l.state === 'candidate'), log);
        await applyRuntimeLayout(db);
        const made = await create(db, adminUrl, generation, attempt);
        await verifyLogins(made, limits.connectTimeoutMs);
        const place = await placeOf(db);
        await db.transaction(async ({ query }) => {
          for (const service of SERVICES) await query(comment(nameOf(service, generation), `${place}${service} ${generation} serving${tail(attempt)}`));
        });
        const earlier = (await recorded(db)).filter((l) => l.generation !== generation);
        await retire(db, earlier, log);
        log(`start: each program has its own database login${earlier.length ? `, ${earlier.length} of earlier launches ended` : ''}`);
        return made;
      }, limits);
      return checkLogins(urls, adminUrl);
    } catch (error) {
      if (['LOGIN_FENCED', 'PEOPLE_LAUNCH', 'PEOPLE_OWNER'].includes(error?.code)) throw error; // final: another try finds the same
      failure = error;
    }
  }
  throw failure;
}

/** The three addresses as they must be, or an error: what came over the channel is checked again before a program gets any of it. */
export function checkLogins(urls, adminUrl) {
  const bad = () => refuse('LOGIN_HANDOFF', 'the database logins are not complete');
  const out = {};
  const seen = new Set();
  let generation;
  for (const service of SERVICES) {
    let url;
    try { url = new URL(urls[service]); } catch { throw bad(); }
    const launch = new RegExp(`^archie_${service}_([a-z0-9]{1,32})$`).exec(url.username)?.[1];
    generation ??= launch;
    if (!launch || launch !== generation || url.password.length < 43 || url.toString() !== urlFor(adminUrl, url.username, url.password)) throw bad();
    seen.add(url.password);
    out[service] = urls[service];
  }
  if (seen.size !== SERVICES.length) throw bad();
  return out;
}
