// Test database: a real Postgres when TEST_DATABASE_URL is set (CI), otherwise in-process
// PGlite (real Postgres compiled to WASM), so `npm test` needs no Docker.
import { connect } from '@archie/db';

export async function openTestDb() {
  const url = process.env.TEST_DATABASE_URL;
  if (url) {
    const db = await connect(url);
    // Throwaway database: start every test from an empty public schema.
    await db.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    return db;
  }
  const { PGlite } = await import('@electric-sql/pglite');
  const pg = new PGlite();
  await pg.waitReady;
  return {
    query: (sql, params) => pg.query(sql, params),
    exec: async (sql) => { await pg.exec(sql); },
    close: () => pg.close(),
  };
}

export async function tableNames(db) {
  const { rows } = await db.query(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`,
  );
  return rows.map((r) => r.table_name);
}
