// Test database: a real Postgres when TEST_DATABASE_URL is set (CI), otherwise in-process
// PGlite (real Postgres compiled to WASM), so `npm test` needs no Docker.
// Every test gets its own schema (archie_test_<random>) on the search path and drops only that
// schema when it closes, so the public schema and its migration ledger are never touched.
import { randomBytes } from 'node:crypto';
import { connect, RUNTIME_ROLES } from '@archie/db';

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
