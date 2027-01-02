// Test database: a real Postgres when TEST_DATABASE_URL is set (CI), otherwise in-process
// PGlite (real Postgres compiled to WASM), so `npm test` needs no Docker.
// Every test gets its own schema (archie_test_<random>) on the search path and drops only that
// schema when it closes, so the public schema and its migration ledger are never touched.
import { randomBytes } from 'node:crypto';
import { connect, migrateUp, RUNTIME_ROLES } from '@archie/db';

export async function openTestDb() {
  const url = process.env.TEST_DATABASE_URL;
  let db;
  if (url) {
    db = await connect(url);
  } else {
    const { PGlite } = await import('@electric-sql/pglite');
    const pg = new PGlite();
    await pg.waitReady;
    db = {
      query: (sql, params) => pg.query(sql, params),
      exec: async (sql) => { await pg.exec(sql); },
      transaction: (fn) => pg.transaction(fn),
      close: () => pg.close(),
    };
  }
  const schema = `archie_test_${randomBytes(6).toString('hex')}`;
  await db.exec(`CREATE SCHEMA ${schema}; SET search_path TO ${schema};`);
  return {
    schema,
    query: db.query,
    exec: db.exec,
    transaction: url ? async (fn) => {
      const session = await connect(url);
      try {
        await session.exec(`SET search_path TO ${schema}`);
        return await session.transaction(fn);
      } finally {
        await session.close();
      }
    } : db.transaction,
    async close() {
      try {
        await db.exec(`DROP SCHEMA IF EXISTS ${schema} CASCADE;`);
      } finally {
        await db.close();
      }
    },
  };
}

/**
 * For a file whose tests each start with every migration applied. On a real Postgres they are applied once, in a database of its own, and
 * each open() is a copy of that: applying them takes longer each time in one where many schemas have come and gone, which made one
 * file take 16 minutes. A copy isn't the database in TEST_DATABASE_URL, so a second connection is made with its `transaction`.
 * On PGlite, and for a login that may not create databases, each is an openTestDb(), migrated. close(): once the file is done; it also
 * drops what a test left.
 */
export function migratedDbs() {
  const url = process.env.TEST_DATABASE_URL;
  const migrated = async () => {
    const db = await openTestDb();
    try { await migrateUp(db); return db; } catch (err) { await db.close(); throw err; }
  };
  if (!url) return { open: migrated, close: async () => {} };
  const name = `archie_test_${randomBytes(6).toString('hex')}`; // the first database, and the schema in all of them
  const at = (database) => { const u = new URL(url); u.pathname = `/${database}`; return u.href; };
  const admin = async (sql) => { const db = await connect(url); try { return await db.query(sql); } finally { await db.close(); } };
  const made = new Set(); // from before it is asked for, so one whose answer was lost is dropped too
  const create = async (database, from = '') => { made.add(database); await admin(`CREATE DATABASE ${database}${from}`); };
  const drop = async (database) => { await admin(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`); made.delete(database); };
  const enter = async (database) => {
    const db = await connect(at(database));
    try { await db.exec(`SET search_path TO ${name}`); return db; } catch (err) { await db.close(); throw err; }
  };
  let first;
  let n = 0;
  const make = async () => { // false: this login may not
    const { rows } = await admin('SELECT rolcreatedb OR rolsuper AS may FROM pg_roles WHERE rolname = current_user');
    if (!rows[0].may) return false;
    await create(name);
    const db = await connect(at(name));
    try { await db.exec(`CREATE SCHEMA ${name}; SET search_path TO ${name};`); await migrateUp(db); } finally { await db.close(); } // nobody may be in it while it is copied
    return true;
  };
  return {
    async open() {
      if (!await (first ??= make())) return migrated();
      const database = `${name}_${n += 1}`;
      await create(database, ` TEMPLATE ${name}`);
      const db = await enter(database);
      return {
        schema: name,
        query: db.query,
        exec: db.exec,
        transaction: async (fn) => { const session = await enter(database); try { return await session.transaction(fn); } finally { await session.close(); } },
        close: async () => { try { await db.close(); } finally { await drop(database); } },
      };
    },
    async close() {
      await first?.catch(() => {});
      const failed = [];
      for (const database of made) await drop(database).catch((err) => failed.push(err)); // one that fails keeps none of the others
      if (failed.length) throw failed[0];
    },
  };
}

/** The same database as one program has it: every statement runs under its role, so a right it lacks fails the test. */
export function asService(db, service) {
  const transaction = (fn) => db.transaction(async (tx) => { await tx.query(`SET LOCAL ROLE ${RUNTIME_ROLES[service]}`); return fn(tx); });
  return { query: (sql, params) => transaction((tx) => tx.query(sql, params)), transaction };
}

/**
 * For a test that counts up to a day's limit: the day is the database's, in UTC, so a midnight on the way starts the count over.
 * Close to one, this waits until it has passed.
 */
export async function clearOfMidnight(db, { withinMs = 30_000, wait = (ms) => new Promise((r) => { setTimeout(r, ms); }) } = {}) {
  for (;;) {
    const { rows } = await db.query("SELECT 86400000 - extract(epoch FROM (clock_timestamp() AT TIME ZONE 'UTC')::time)::float8 * 1000 AS left");
    const left = Number(rows[0].left);
    if (left > withinMs) return;
    await wait(left + 50);
  }
}

export async function tableNames(db) {
  const { rows } = await db.query(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY table_name`,
  );
  return rows.map((r) => r.table_name);
}
