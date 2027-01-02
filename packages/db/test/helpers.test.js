import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { connect, migrateUp } from '@archie/db';
import { migratedDbs, openTestDb } from './helpers.js';

const url = process.env.TEST_DATABASE_URL;
const real = { skip: !url && 'needs TEST_DATABASE_URL (a real server)', timeout: 60_000 };
const databases = async (db, like) => (await db.query("SELECT datname FROM pg_database WHERE starts_with(datname, $1) ORDER BY 1", [like])).rows.map((r) => r.datname);

test('migratedDbs: each is its own, migrated, and the end drops also what a test left', real, async (t) => {
  const admin = await connect(url);
  t.after(() => admin.close());
  const dbs = migratedDbs();
  t.after(() => dbs.close());
  const [a, b] = await Promise.all([dbs.open(), dbs.open()]);
  await a.query('CREATE TABLE only_here (n int)');
  await a.transaction((tx) => tx.query('INSERT INTO only_here VALUES (1)'));
  assert.equal((await a.query('SELECT n FROM only_here')).rows.length, 1);
  assert.equal((await b.query("SELECT to_regclass('only_here') AS t")).rows[0].t, null);
  for (const db of [a, b]) assert.ok((await db.query('SELECT count(*)::int AS n FROM schema_migrations')).rows[0].n > 90);
  assert.equal((await databases(admin, a.schema)).length, 3);
  await a.close();
  assert.equal((await databases(admin, a.schema)).length, 2);
  await dbs.close(); // b was never closed
  assert.deepEqual(await databases(admin, a.schema), []);
});

test('migratedDbs: a login that may not create databases gets a schema of its own each time', real, async (t) => {
  const admin = await connect(url);
  const login = `test_plain_${randomBytes(6).toString('hex')}`;
  const { rows: [{ name }] } = await admin.query('SELECT current_database() AS name');
  await admin.exec(`CREATE ROLE ${login} LOGIN CREATEROLE NOCREATEDB PASSWORD 'x'; GRANT CREATE ON DATABASE "${name}" TO ${login}`);
  t.after(async () => {
    process.env.TEST_DATABASE_URL = url;
    try { await admin.exec(`DROP OWNED BY ${login} CASCADE; DROP ROLE ${login}`); } finally { await admin.close(); }
  });
  // The migrations' roles are the whole server's, and the login that runs them needs to hold them: made here if nobody has yet.
  const roleMaker = await openTestDb();
  try { await migrateUp(roleMaker); } finally { await roleMaker.close(); }
  const { rows: roles } = await admin.query("SELECT quote_ident(rolname) AS r FROM pg_roles WHERE rolname ~ '^(archie|slack_managed)_' AND NOT rolcanlogin");
  for (const { r } of roles) await admin.exec(`GRANT ${r} TO ${login} WITH ADMIN OPTION`);
  const plain = new URL(url);
  plain.username = login;
  plain.password = 'x';
  process.env.TEST_DATABASE_URL = plain.href;
  const before = await databases(admin, 'archie_test_');
  const dbs = migratedDbs();
  const [a, b] = await Promise.all([dbs.open(), dbs.open()]);
  for (const db of [a, b]) assert.deepEqual((await db.query('SELECT current_database() AS d, current_user AS u')).rows, [{ d: name, u: login }]);
  for (const db of [a, b]) assert.ok((await db.query('SELECT count(*)::int AS n FROM schema_migrations')).rows[0].n > 90);
  assert.notEqual(a.schema, b.schema);
  assert.deepEqual(await databases(admin, 'archie_test_'), before);
  await Promise.all([a.close(), b.close()]);
  await dbs.close();
});
