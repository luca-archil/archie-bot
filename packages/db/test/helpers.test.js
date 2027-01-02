import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { connect, migrateUp } from '@archie/db';
import { migratedDbs, openTestDb } from './helpers.js';

const url = process.env.TEST_DATABASE_URL;
const real = { skip: !url && 'needs TEST_DATABASE_URL (a real server)', timeout: 60_000 };
const databases = async (db, like) => (await db.query("SELECT datname FROM pg_database WHERE starts_with(datname, $1) ORDER BY 1", [like])).rows.map((r) => r.datname);
const mayCreate = async (db) => (await db.query('SELECT rolcreatedb OR rolsuper AS may FROM pg_roles WHERE rolname = current_user')).rows[0].may;

test('migratedDbs: each is its own, migrated, and the end drops also what a test left', real, async (t) => {
  const admin = await connect(url);
  t.after(() => admin.close());
  if (!await mayCreate(admin)) { t.skip('this login may not create databases: the next test is its'); return; }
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
  const { rows: [{ name, me }] } = await admin.query('SELECT current_database() AS name, current_user AS me');
  const makes = await mayCreate(admin); // then a login that may not is made for this; otherwise the one we have is one
  const login = makes ? `test_plain_${randomBytes(6).toString('hex')}` : me;
  if (makes) await admin.exec(`CREATE ROLE ${login} LOGIN CREATEROLE NOCREATEDB PASSWORD 'x'; GRANT CREATE ON DATABASE "${name}" TO ${login}`);
  t.after(async () => {
    process.env.TEST_DATABASE_URL = url;
    try { if (makes) await admin.exec(`DROP OWNED BY ${login} CASCADE; DROP ROLE ${login}`); } finally { await admin.close(); }
  });
  if (makes) {
    // The migrations' roles are the whole server's, and the login that runs them needs to hold them: made here if nobody has yet.
    const roleMaker = await openTestDb();
    try { await migrateUp(roleMaker); } finally { await roleMaker.close(); }
    const { rows: roles } = await admin.query("SELECT quote_ident(rolname) AS r FROM pg_roles WHERE rolname ~ '^(archie|slack_managed)_' AND NOT rolcanlogin");
    for (const { r } of roles) await admin.exec(`GRANT ${r} TO ${login} WITH ADMIN OPTION`);
    const plain = new URL(url);
    plain.username = login;
    plain.password = 'x';
    process.env.TEST_DATABASE_URL = plain.href;
  }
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
