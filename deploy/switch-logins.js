// The operator's side of the first switch to a database login per program (archil.js update). If that switch fails, the image that comes
// back does not know these logins, so nothing on the service would ever end them: the operator does, over its own admin connection.
// Only logins that carry the attempt's id, for exactly the recorded database and schema, are touched. Anything else that looks like a
// launch login makes the outcome unclear, and then nothing is changed. Agreed with Red Team, Dec 22 (notes/feat/failed-switch-logins).
import { isLocalDatabase } from '@archie/db';
import { asAdmin, fence, loginsOnStart, placeOf, recorded, refuse, retire } from './runtime-logins.js';

// Two tries, each bounded. The work limit is above a start's own, which may hold the lock when the operator asks for it.
export const SWITCH_LIMITS = Object.freeze({ attempts: 2, connectTimeoutMs: 20_000, workTimeoutMs: 60_000, closeTimeoutMs: 5000, waitMs: 3000 });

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

/** Which database this is, by the server's own word: another server, database or schema at the same address differs in one of them. */
async function identity(db) {
  const { rows } = await db.query(`SELECT (SELECT system_identifier::text FROM pg_control_system()) AS system,
    (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS oid, current_database()::text AS name, current_schema()::text AS schema`);
  return { ...rows[0] };
}
const same = (a, b) => ['system', 'oid', 'name', 'schema'].every((key) => typeof a?.[key] === 'string' && a[key] === b?.[key]);

/** This attempt's logins. Throws when any other login here could be a launch's: one of another attempt, or one nothing accounts for. */
async function ours(db, attempt) {
  const known = await recorded(db);
  const place = await placeOf(db);
  const { rows } = await db.query(`SELECT rolname, rolcanlogin, coalesce(shobj_description(oid, 'pg_authid'), '') AS note FROM pg_roles
    WHERE rolname ~ '^archie_(gateway|web|worker)_' OR starts_with(shobj_description(oid, 'pg_authid'), 'archie launch login ')`);
  for (const { rolname, rolcanlogin, note } of rows) {
    const login = known.find((l) => l.login === rolname);
    if (login && (login.attempt === attempt || !rolcanlogin)) continue; // one that is already off is no way in
    // Roles belong to the whole server: another database's or schema's own login is not this deployment's business.
    const [, service, generation] = /^archie launch login \d+ .+ (gateway|web|worker) ([a-z0-9]{1,32}) (?:candidate|serving)(?: [0-9a-f]{32})?$/.exec(note) ?? [];
    if (!login && !note.startsWith(place) && !(attempt && note.endsWith(` ${attempt}`)) && service && rolname === `archie_${service}_${generation}`) continue;
    throw refuse('LOGINS_UNCLEAR', 'a database login here does not belong to this switch');
  }
  return known.filter((l) => l.attempt === attempt && attempt !== undefined);
}

export function createSwitchLogins({ limits = SWITCH_LIMITS, sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }) } = {}) {
  // What the server answered about the logins is final; only a connection or a session that would not end is worth a second try.
  const FINAL = ['LOGINS_UNCLEAR', 'DATABASE_CHANGED', 'LOGINS_MISSING'];
  async function on(databaseUrl, place, work) {
    for (let n = 1; ; n++) {
      try {
        return await asAdmin(operatorUrl(databaseUrl), async (db) => {
          const here = await identity(db);
          if (place !== undefined && !same(place, here)) throw refuse('DATABASE_CHANGED', 'not the recorded database');
          return work(db, here);
        }, limits);
      } catch (error) {
        if (n >= limits.attempts || FINAL.includes(error?.code)) throw error;
        await sleep(limits.waitMs);
      }
    }
  }

  return {
    /** Before anything changes: the database answers, and no launch login is there but this attempt's (a resumed switch). */
    inspect: ({ databaseUrl, place, attempt }) => on(databaseUrl, place, async (db, here) => { await ours(db, attempt); return here; }),

    /** The healthy candidate's programs use logins that carry this attempt: exactly one for each, able to sign in. */
    confirm: ({ databaseUrl, place, attempt }) => on(databaseUrl, place, async (db) => {
      const { rows } = await db.query('SELECT rolname FROM pg_roles WHERE rolcanlogin AND rolname = ANY ($1::text[])', [(await ours(db, attempt)).filter((l) => l.state === 'serving').map((l) => l.login)]);
      if (rows.length !== 3) throw refuse('LOGINS_MISSING', 'the started image did not make this switch\'s logins');
    }),

    /** Ends the attempt: fenced first, then no sign-in, no session, no role. Returns only when the server has shown there are none. */
    end: ({ databaseUrl, place, attempt }) => on(databaseUrl, place, async (db) => {
      const logins = await ours(db, attempt);
      const names = logins.map((l) => l.login);
      const oids = (await db.query('SELECT oid::text FROM pg_roles WHERE rolname = ANY ($1::text[])', [names])).rows.map((r) => r.oid);
      await fence(db, attempt);
      await retire(db, logins, () => {});
      const { rows: [left] } = await db.query(`SELECT (SELECT count(*)::int FROM pg_stat_activity WHERE usesysid::text = ANY ($1::text[])) AS sessions,
        (SELECT count(*)::int FROM pg_roles WHERE rolcanlogin AND rolname = ANY ($2::text[])) AS enabled`, [oids, names]);
      if (left.sessions || left.enabled || (await enabledOf(db, attempt))) throw refuse('LOGIN_SESSIONS', 'the logins of this switch did not all end');
      return { ended: logins.length };
    }),

    /** Rehearsal only: the login step of a start of this attempt, as the image runs it, must be refused and leave no login. */
    async lateStart({ databaseUrl, place, attempt }) {
      let code;
      try { await loginsOnStart({ adminUrl: operatorUrl(databaseUrl), attempt, limits: { ...limits, attempts: 1 }, log: () => {} }); } catch (error) { code = error?.code; }
      const left = await on(databaseUrl, place, async (db) => (await ours(db, attempt)).length);
      if (code !== 'LOGIN_FENCED' || left) throw refuse('LATE_START', 'a late start was not refused');
    },
  };
}
const enabledOf = async (db, attempt) => {
  const names = (await recorded(db)).filter((l) => l.attempt === attempt).map((l) => l.login);
  return (await db.query('SELECT 1 FROM pg_roles WHERE rolcanlogin AND rolname = ANY ($1::text[])', [names])).rows.length;
};
