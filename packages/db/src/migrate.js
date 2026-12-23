// Plain-SQL migrations: migrations/NNNN_name.up.sql and NNNN_name.down.sql.
// Each step runs in its own transaction; an advisory lock keeps two migrators from racing.
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations/', import.meta.url));
export const MIGRATION_LOCK = 7_202_612; // arbitrary, constant across processes
const FILE_RE = /^(\d{4})_([a-z0-9_]+)\.(up|down)\.sql$/;

/** List migrations in order; each must have both an up and a down file. */
export async function listMigrations(dir = MIGRATIONS_DIR) {
  const byVersion = new Map();
  for (const file of (await readdir(dir)).sort()) {
    const m = FILE_RE.exec(file);
    if (!m) continue;
    const [, version, name, direction] = m;
    const entry = byVersion.get(version) ?? { version, name };
    if (entry.name !== name) throw new Error(`migration ${version} has two names: ${entry.name}, ${name}`);
    entry[direction] = path.join(dir, file);
    byVersion.set(version, entry);
  }
  const list = [...byVersion.values()];
  for (const m of list) {
    if (!m.up || !m.down) throw new Error(`migration ${m.version}_${m.name} needs both .up.sql and .down.sql`);
  }
  return list;
}

async function ensureTable(db) {
  await db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version text PRIMARY KEY,
    name text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);
}

/** Applied versions, read-only: with no ledger yet, nothing has been applied. */
export async function appliedVersions(db) {
  const { rows: [ledger] } = await db.query(`SELECT to_regclass('schema_migrations') IS NOT NULL AS exists`);
  if (!ledger.exists) return [];
  const { rows } = await db.query('SELECT version FROM schema_migrations ORDER BY version');
  return rows.map((r) => r.version);
}

async function withLock(db, fn) {
  await db.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK]);
  try {
    return await fn();
  } finally {
    await db.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK]);
  }
}

async function inTransaction(db, fn) {
  await db.exec('BEGIN');
  try {
    await fn();
    await db.exec('COMMIT');
  } catch (err) {
    await db.exec('ROLLBACK');
    throw err;
  }
}

/** Apply every pending migration. Returns the versions applied. */
export async function migrateUp(db, { dir } = {}) {
  return withLock(db, async () => {
    await ensureTable(db);
    const done = new Set(await appliedVersions(db));
    const applied = [];
    for (const m of await listMigrations(dir)) {
      if (done.has(m.version)) continue;
      const sql = await readFile(m.up, 'utf8');
      await inTransaction(db, async () => {
        await db.exec(sql);
        await db.query('INSERT INTO schema_migrations (version, name) VALUES ($1, $2)', [m.version, m.name]);
      });
      applied.push(m.version);
    }
    return applied;
  });
}

/** Roll back the latest `steps` applied migrations (all of them with steps = Infinity). */
export async function migrateDown(db, { dir, steps = 1 } = {}) {
  return withLock(db, async () => {
    const known = new Map((await listMigrations(dir)).map((m) => [m.version, m]));
    const done = (await appliedVersions(db)).reverse().slice(0, steps);
    const reverted = [];
    for (const version of done) {
      const m = known.get(version);
      if (!m) throw new Error(`applied migration ${version} has no files; refusing to guess its down step`);
      const sql = await readFile(m.down, 'utf8');
      await inTransaction(db, async () => {
        await db.exec(sql);
        await db.query('DELETE FROM schema_migrations WHERE version = $1', [version]);
      });
      reverted.push(version);
    }
    return reverted;
  });
}
