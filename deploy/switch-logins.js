// The operator's side of the first switch to a database login per program (archil.js update). If that switch fails, the image that comes
// back does not know these logins, so nothing on the service would ever end them: the operator does, over its own admin connection.
// Only logins that carry the attempt's id, for exactly the recorded database and schema, are touched. Anything else that looks like a
// launch login makes the outcome unclear, and then nothing is changed. Agreed with Red Team, Dec 22 (notes/feat/failed-switch-logins).
import { MIGRATION_LOCK, appliedVersions, connect, isLocalDatabase } from '@archie/db';
import { loginsDigest } from './isolation-pass.js';
import { checkRights, ownAppRows } from './live-rights.js';
import { asAdmin, fence, loginsOnStart, placeOf, recorded, refuse, retire } from './runtime-logins.js';

// Two tries, each bounded. The work limit is above a start's own, which may hold the lock when the operator asks for it.
export const SWITCH_LIMITS = Object.freeze({ attempts: 2, connectTimeoutMs: 20_000, workTimeoutMs: 60_000, closeTimeoutMs: 5000, waitMs: 3000 });

const SESSION_LOOKS = 10;
const SESSION_WAIT_MS = 1000;

/** The address for the operator's own connection: direct TLS with the host name verified, and nothing else the address may ask for. */
export function operatorUrl(databaseUrl) {
  if (isLocalDatabase(databaseUrl)) return databaseUrl;
  const url = new URL(databaseUrl);
  const options = url.searchParams.get('options'); // may name the schema, as it does for the image
  url.search = '';
  if (options !== null) url.searchParams.set('options', options);
  url.searchParams.set('sslmode', 'verify-full'); // packages/db reads it as libpq does
  url.searchParams.set('sslnegotiation', 'direct'); // Archil's Postgres answers nothing else (pg-tools.js)
  return url.toString();
}

/**
 * Holds the lock that every start takes to migrate, so no start of any image can while this lasts; one that wants to waits, and gives up
 * after its own limit (migrate-on-start.js). It never waits for the lock itself: when a start has it, that start is migrating now.
 * held() throws unless the server shows this session with the lock. The lock goes with the session, so a lost connection ends it too.
 */
export async function holdMigrations({ databaseUrl, timeoutMs = 10_000 }) {
  const db = await connect(operatorUrl(databaseUrl), { connectTimeoutMs: SWITCH_LIMITS.connectTimeoutMs, statementTimeoutMs: timeoutMs });
  const ask = async (sql) => {
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(refuse('TIMEOUT', 'the migration lock\'s connection did not answer')), timeoutMs + 5000); });
    try { return (await Promise.race([db.query(sql, [MIGRATION_LOCK]), db.lost, late])).rows[0].ok; } finally { clearTimeout(timer); }
  };
  try {
    if (!await ask('SELECT pg_try_advisory_lock($1::bigint) AS ok')) throw refuse('MIGRATING', 'a start holds the migration lock');
  } catch (error) { await db.close(); throw error; }
  return {
    async held() {
      if (!await ask(`SELECT EXISTS (SELECT FROM pg_locks WHERE locktype = 'advisory' AND classid = 0 AND objid = $1 AND objsubid = 1
        AND pid = pg_backend_pid() AND granted) AS ok`)) throw refuse('LOCK_LOST', 'the migration lock is not held');
    },
    release: () => db.close(),
  };
}

/** Which database this is, by the server's own word: another server, database or schema at the same address differs in one of them. */
async function identity(db) {
  const { rows } = await db.query(`SELECT (SELECT system_identifier::text FROM pg_control_system()) AS system,
    (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS oid, current_database()::text AS name, current_schema()::text AS schema`);
  return { ...rows[0] };
}
const same = (a, b) => ['system', 'oid', 'name', 'schema'].every((key) => typeof a?.[key] === 'string' && a[key] === b?.[key]);

/**
 * This attempt's logins. Throws when any other login here could be a launch's: one of another attempt, or one nothing accounts for.
 * The one exception is a role that would not drop: its attempt is among those the sealed record says were ended (settled), it cannot sign
 * in, and the server shows no session of it. Being off alone is not enough, since turning a login off leaves its open sessions open.
 */
async function ours(db, attempt, settled = []) {
  const known = await recorded(db);
  const place = await placeOf(db);
  const { rows } = await db.query(`SELECT rolname, rolcanlogin, coalesce(shobj_description(oid, 'pg_authid'), '') AS note FROM pg_roles
    WHERE rolname ~ '^archie_(gateway|web|worker)_' OR starts_with(shobj_description(oid, 'pg_authid'), 'archie launch login ')`);
  for (const { rolname, rolcanlogin, note } of rows) {
    const login = known.find((l) => l.login === rolname);
    if (login && attempt !== undefined && login.attempt === attempt) continue;
    if (login && !rolcanlogin && login.attempt !== undefined && settled.includes(login.attempt)) {
      const { rows: [{ n }] } = await db.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = $1', [rolname]);
      if (n === 0) continue;
    }
    // Roles belong to the whole server: another database's or schema's own login is not this deployment's business.
    const [, service, generation] = /^archie launch login \d+ .+ (gateway|web|worker) ([a-z0-9]{1,32}) (?:candidate|serving)(?: [0-9a-f]{32})?$/.exec(note) ?? [];
    if (!login && !note.startsWith(place) && !(attempt && note.endsWith(` ${attempt}`)) && service && rolname === `archie_${service}_${generation}`) continue;
    throw refuse('LOGINS_UNCLEAR', 'a database login here does not belong to this switch');
  }
  return known.filter((l) => l.attempt === attempt && attempt !== undefined);
}

export function createSwitchLogins({ limits = SWITCH_LIMITS, sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }) } = {}) {
  // What the server answered about the logins is final; only a connection or a session that would not end is worth a second try.
  const FINAL = ['LOGINS_UNCLEAR', 'DATABASE_CHANGED', 'LOGINS_MISSING', 'RIGHTS_DIFFER', 'OWN_APP_ROWS'];
  const checked = async (db, place) => {
    const here = await identity(db);
    if (place !== undefined && !same(place, here)) throw refuse('DATABASE_CHANGED', 'not the recorded database');
    return here;
  };
  async function on(databaseUrl, place, work) {
    for (let n = 1; ; n++) {
      try {
        return await asAdmin(operatorUrl(databaseUrl), async (db) => work(db, await checked(db, place)), limits);
      } catch (error) {
        if (n >= limits.attempts || FINAL.includes(error?.code)) throw error;
        await sleep(limits.waitMs);
      }
    }
  }

  return {
    /** Before anything changes: the database answers, and no launch login is there but this attempt's (a resumed switch). */
    inspect: ({ databaseUrl, place, attempt, settled }) => on(databaseUrl, place, async (db, here) => { await ours(db, attempt, settled); return here; }),

    /**
     * The healthy candidate's programs use the logins of one launch of this attempt: one for each program, able to sign in, and web and
     * worker have a session on this database now. The gateway's session is reported and not required: it opens none without a chat
     * service, and drops it after 30 quiet seconds (packages/db). Web drops its own too, so wake() makes it read the database first.
     */
    confirm: ({ databaseUrl, place, attempt, settled, wake = async () => {} }) => on(databaseUrl, place, async (db) => {
      const serving = (await ours(db, attempt, settled)).filter((l) => l.state === 'serving');
      const { rows } = await db.query('SELECT rolname FROM pg_roles WHERE rolcanlogin AND rolname = ANY ($1::text[])', [serving.map((l) => l.login)]);
      const enabled = serving.filter((l) => rows.some((r) => r.rolname === l.login));
      const { generation } = enabled[0] ?? {};
      // A login's name is its program and its launch, so three of one launch are the three programs'.
      if (enabled.length !== 3 || enabled.some((l) => l.generation !== generation)) throw refuse('LOGINS_MISSING', 'the started image did not make this switch\'s logins');
      await wake();
      const sessions = {};
      for (let look = 0; look < SESSION_LOOKS; look++) {
        if (look) await sleep(SESSION_WAIT_MS);
        for (const service of ['gateway', 'web', 'worker']) {
          const { rows: [{ n }] } = await db.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND backend_type = 'client backend' AND usename = $1", [`archie_${service}_${generation}`]);
          sessions[service] = Math.max(sessions[service] ?? 0, n);
        }
        if (sessions.web && sessions.worker) return { sessions };
      }
      throw refuse('LOGINS_UNUSED', 'web or worker has no session with its own login');
    }),

    /**
     * The logins that can sign in now are the three the running start was given (it says so by a digest, isolation-pass.js), and each can do
     * exactly what its program's layout says (live-rights.js). noOwnApps: and nothing of an own Discord app is stored. Changes nothing.
     */
    rights: ({ databaseUrl, place, startup, digest, noOwnApps = false }) => on(databaseUrl, place, async (db, here) => {
      const known = await recorded(db);
      const { rows } = await db.query('SELECT rolname FROM pg_roles WHERE rolcanlogin AND rolname = ANY ($1::text[])', [known.map((l) => l.login)]);
      const enabled = known.filter((l) => rows.some((r) => r.rolname === l.login));
      const { generation } = enabled[0] ?? {};
      const names = Object.fromEntries(['gateway', 'web', 'worker'].map((service) => [service, `archie_${service}_${generation}`]));
      if (enabled.length !== 3 || enabled.some((l) => l.state !== 'serving' || l.generation !== generation) || loginsDigest(startup, names) !== digest) {
        throw refuse('LOGINS_MISSING', 'the logins that can sign in are not the running start\'s three');
      }
      await checkRights(db, names);
      if (noOwnApps && await ownAppRows(db)) throw refuse('OWN_APP_ROWS', 'an own Discord app is stored already');
      return here;
    }),

    /** Whether anything of an own Discord app is stored. Before an update changes anything. */
    ownApps: ({ databaseUrl, place }) => on(databaseUrl, place, ownAppRows),

    /** The versions in the database's own migration ledger. Changes nothing. */
    applied: ({ databaseUrl, place }) => on(databaseUrl, place, appliedVersions),

    holdMigrations,

    /** Ends the attempt: fenced first, then no sign-in, no session, no role. Returns only when the server has shown there are none. */
    end: ({ databaseUrl, place, attempt, settled }) => on(databaseUrl, place, async (db) => {
      const logins = await ours(db, attempt, settled);
      const names = logins.map((l) => l.login);
      const oids = (await db.query('SELECT oid::text FROM pg_roles WHERE rolname = ANY ($1::text[])', [names])).rows.map((r) => r.oid);
      await fence(db, attempt);
      await retire(db, logins, () => {});
      const { rows: [left] } = await db.query(`SELECT (SELECT count(*)::int FROM pg_stat_activity WHERE usesysid::text = ANY ($1::text[])) AS sessions,
        (SELECT count(*)::int FROM pg_roles WHERE rolcanlogin AND rolname = ANY ($2::text[])) AS enabled`, [oids, names]);
      if (left.sessions || left.enabled || (await enabledOf(db, attempt))) throw refuse('LOGIN_SESSIONS', 'the logins of this switch did not all end');
      await ours(db, attempt, settled); // and still nothing else here that the record does not account for
      return { ended: logins.length };
    }),

    /** Rehearsal only: the login step of a start of this attempt, as the image runs it, must be refused and make no login. */
    async lateStart({ databaseUrl, place, attempt, settled }) {
      let code;
      let there = [];
      const before = async (db) => {
        await checked(db, place); // another database is refused before that step can change anything in it
        there = (await ours(db, attempt, settled)).map((l) => l.login); // roles that would not drop
      };
      try { await loginsOnStart({ adminUrl: operatorUrl(databaseUrl), attempt, before, limits: { ...limits, attempts: 1 }, log: () => {} }); } catch (error) { code = error?.code; }
      const made = await on(databaseUrl, place, async (db) => (await ours(db, attempt, settled)).some((l) => !there.includes(l.login)) || await enabledOf(db, attempt) > 0);
      if (code !== 'LOGIN_FENCED' || made) throw refuse('LATE_START', 'a late start was not refused');
    },
  };
}
const enabledOf = async (db, attempt) => {
  const names = (await recorded(db)).filter((l) => l.attempt === attempt).map((l) => l.login);
  return (await db.query('SELECT 1 FROM pg_roles WHERE rolcanlogin AND rolname = ANY ($1::text[])', [names])).rows.length;
};
