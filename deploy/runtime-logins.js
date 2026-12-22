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

const refuse = (code, message) => Object.assign(new Error(message), { code });
const nameOf = (service, generation) => `archie_${service}_${generation}`;
const isGeneration = (generation) => /^[a-z0-9]{1,32}$/.test(String(generation));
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
const placeOf = async (db) => (await db.query(
  "SELECT 'archie launch login ' || (SELECT oid FROM pg_database WHERE datname = current_database()) || ' ' || quote_ident(current_schema()) || ' ' AS place")).rows[0].place;

/** The logins recorded for this database and schema: { login, generation, state }. One this file could not have made is not ours. */
async function recorded(db) {
  const place = await placeOf(db);
  const { rows } = await db.query("SELECT rolname, shobj_description(oid, 'pg_authid') AS note FROM pg_roles WHERE starts_with(shobj_description(oid, 'pg_authid'), $1) ORDER BY rolname", [place]);
  return rows.flatMap(({ rolname, note }) => {
    const [service, generation, state, more] = note.slice(place.length).split(' ');
    return SERVICES.includes(service) && isGeneration(generation) && rolname === nameOf(service, generation) && ['candidate', 'serving'].includes(state) && more === undefined
      ? [{ login: rolname, generation, state }] : [];
  });
}

const comment = (login, note) => `COMMENT ON ROLE ${quoted(login)} IS ${pg.escapeLiteral(note)}`;

/** Makes a launch's three logins in one transaction: all of them, recorded as candidates, or none. */
async function create(db, adminUrl, generation) {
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
      await query(comment(login, `${place}${service} ${generation} candidate`));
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
async function retire(db, logins, log) {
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

async function asAdmin(adminUrl, work, { connectTimeoutMs, workTimeoutMs, closeTimeoutMs } = LOGIN_LIMITS) {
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
 */
export async function loginsOnStart({ adminUrl, limits = LOGIN_LIMITS, sleep = delay, log = console.log, verifyLogins = verify }) {
  let failure;
  for (let attempt = 1; attempt <= limits.attempts; attempt++) {
    if (failure) {
      log(`start: database logins, attempt ${attempt - 1} of ${limits.attempts} failed (${/^[A-Z0-9_]{1,40}$/.test(String(failure.code)) ? failure.code : 'ERROR'})`);
      await sleep(limits.waitMs);
    }
    const generation = randomBytes(8).toString('hex');
    try {
      const urls = await asAdmin(adminUrl, async (db) => {
        await retire(db, (await recorded(db)).filter((l) => l.state === 'candidate'), log);
        await applyRuntimeLayout(db);
        const made = await create(db, adminUrl, generation);
        await verifyLogins(made, limits.connectTimeoutMs);
        const place = await placeOf(db);
        await db.transaction(async ({ query }) => {
          for (const service of SERVICES) await query(comment(nameOf(service, generation), `${place}${service} ${generation} serving`));
        });
        const earlier = (await recorded(db)).filter((l) => l.generation !== generation);
        await retire(db, earlier, log);
        log(`start: each program has its own database login${earlier.length ? `, ${earlier.length} of earlier launches ended` : ''}`);
        return made;
      }, limits);
      return checkLogins(urls, adminUrl);
    } catch (error) { failure = error; }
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
