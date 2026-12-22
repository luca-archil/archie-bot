// Scoped runtime database logins: acceptance tests from Red Team's note
// notes/security/2026-12-22-live-postgres-runtime-roles.md. They skip until the code lands.
//
// The contract these tests assume, to be confirmed with whoever builds it (change the names here, not the checks):
//   @archie/db exports
//     RUNTIME_ROLES   { gateway, web, worker }  the group role each service's login is a member of (NOLOGIN)
//     RUNTIME_WRITES  { gateway, web, worker }  the tables (and only those) each may INSERT, UPDATE, DELETE or TRUNCATE
//     requireRuntimeLogin(db, service)          throws unless the connection's login is exactly that service's, with no
//                                               elevated attribute and no other role
//   Migrations create the roles; the admin login (whoever runs migrateUp) stays the only one that migrates.
// Without TEST_DATABASE_URL the role checks run on PGlite through SET LOCAL ROLE; the login checks need a real server.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as archieDb from '@archie/db';
import { openTestDb } from '../../packages/db/test/helpers.js';

const { RUNTIME_ROLES, RUNTIME_WRITES, requireRuntimeLogin, migrateUp, appliedVersions } = archieDb;
const landed = RUNTIME_ROLES && RUNTIME_WRITES && requireRuntimeLogin;
const skip = landed ? false : 'scoped runtime logins have not landed (@archie/db has no RUNTIME_ROLES yet)';
const SERVICES = ['gateway', 'web', 'worker'];
// What a runtime process must never change on its own: who owns an app, which generation is current, whether a child is fenced.
const FENCED_COLUMNS = [
  ['slack_managed_children', 'fenced_at'],
  ['bot_discord_apps', 'version'], ['bot_discord_apps', 'user_id'], ['bot_discord_apps', 'bot_id'],
  ['bot_discord_apps', 'app_id'], ['bot_discord_apps', 'bot_user_id'],
];
const FENCED_SEQUENCES = ['discord_app_generation'];

async function migrated() {
  const db = await openTestDb();
  try { await migrateUp(db); return db; } catch (error) { await db.close(); throw error; }
}
const refused = (promise) => assert.rejects(promise, /permission denied|must be (?:owner|superuser)|cannot be|not allowed|no schema has been selected/i);

test('the runtime roles exist and carry no elevated attribute, no owner rights and no other role', { skip }, async () => {
  const db = await migrated();
  try {
    for (const service of SERVICES) {
      const role = RUNTIME_ROLES[service];
      const { rows } = await db.query('SELECT rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolreplication, rolcanlogin FROM pg_roles WHERE rolname = $1', [role]);
      assert.equal(rows.length, 1, `${role} exists`);
      assert.deepEqual(rows[0], { rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolbypassrls: false, rolreplication: false, rolcanlogin: false });
      const owns = await db.query(`SELECT (SELECT count(*) FROM pg_class c WHERE c.relowner = r.oid) + (SELECT count(*) FROM pg_proc p WHERE p.proowner = r.oid)
        + (SELECT count(*) FROM pg_namespace n WHERE n.nspowner = r.oid) AS owned FROM pg_roles r WHERE r.rolname = $1`, [role]);
      assert.equal(Number(owns.rows[0].owned), 0, `${role} owns nothing`);
      const member = await db.query('SELECT count(*) AS n FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = $1', [role]);
      assert.equal(Number(member.rows[0].n), 0, `${role} is a member of no other role`);
    }
    assert.equal(new Set(SERVICES.map((s) => RUNTIME_ROLES[s])).size, SERVICES.length, 'each service has its own role');
  } finally { await db.close(); }
});

test('each role can write exactly the tables it is declared to write, and nothing else', { skip }, async () => {
  const db = await migrated();
  try {
    const { rows: tables } = await db.query("SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY 1");
    for (const service of SERVICES) {
      const role = RUNTIME_ROLES[service];
      const declared = new Set(RUNTIME_WRITES[service]);
      for (const name of declared) assert.ok(tables.some((t) => t.table_name === name), `${service}: declared table ${name} exists`);
      for (const { table_name: t } of tables) {
        const q = (privilege) => db.query('SELECT has_table_privilege($1, $2::regclass, $3) AS ok', [role, t, privilege]).then((r) => r.rows[0].ok);
        const anyColumn = (await db.query("SELECT has_any_column_privilege($1, $2::regclass, 'UPDATE') AS ok", [role, t])).rows[0].ok;
        for (const privilege of ['INSERT', 'DELETE', 'TRUNCATE']) {
          if (!declared.has(t)) assert.equal(await q(privilege), false, `${service} must not ${privilege} ${t}`);
        }
        if (!declared.has(t)) assert.equal(anyColumn, false, `${service} must not UPDATE any column of ${t}`);
        for (const privilege of ['TRIGGER', 'REFERENCES']) assert.equal(await q(privilege), false, `${service} must not have ${privilege} on ${t}`);
        assert.equal(await q('TRUNCATE'), false, `${service} never truncates ${t}`);
      }
    }
  } finally { await db.close(); }
});

test('no runtime role can change an owner, a generation or a fence, column by column', { skip }, async () => {
  const db = await migrated();
  try {
    for (const service of SERVICES) {
      const role = RUNTIME_ROLES[service];
      for (const [table, column] of FENCED_COLUMNS) {
        const { rows } = await db.query('SELECT has_column_privilege($1, $2::regclass, $3, $4) AS ok', [role, table, column, 'UPDATE']);
        assert.equal(rows[0].ok, false, `${service} must not UPDATE ${table}.${column}`);
        assert.equal((await db.query('SELECT has_column_privilege($1, $2::regclass, $3, $4) AS ok', [role, table, column, 'INSERT'])).rows[0].ok && !new Set(RUNTIME_WRITES[service]).has(table), false, `${service} must not INSERT ${table}.${column} by a side path`);
      }
      for (const sequence of FENCED_SEQUENCES) {
        assert.equal((await db.query("SELECT has_sequence_privilege($1, $2::regclass, 'UPDATE') AS ok", [role, sequence])).rows[0].ok, false, `${service} must not advance ${sequence} directly`);
      }
    }
  } finally { await db.close(); }
});

test('a runtime role cannot create tables or roles, and has no create right on the schema', { skip }, async () => {
  const db = await migrated();
  try {
    // SET ROLE is checked against the session login, which is the admin here, so role assumption is tested on real logins below.
    for (const service of SERVICES) {
      const role = RUNTIME_ROLES[service];
      assert.equal((await db.query("SELECT has_schema_privilege($1, current_schema(), 'CREATE') AS ok", [role])).rows[0].ok, false, `${service} cannot create objects in the schema`);
      await refused(db.transaction(async (tx) => { await tx.query(`SET LOCAL ROLE ${role}`); await tx.query('CREATE TABLE qa_runtime_probe (id int)'); }));
      await refused(db.transaction(async (tx) => { await tx.query(`SET LOCAL ROLE ${role}`); await tx.query('CREATE ROLE qa_runtime_probe_role'); }));
    }
  } finally { await db.close(); }
});

test('the check accepts exactly a service login and refuses the admin login, in PGlite and on a real server', { skip }, async () => {
  const db = await migrated();
  try {
    for (const service of SERVICES) {
      await assert.rejects(requireRuntimeLogin(db, service), /not .*runtime login|isolated/i, `the migrating login is not the ${service} login`);
    }
  } finally { await db.close(); }
});

test('real logins, one per service: no elevated attribute, one role, writes only where granted, no way up', { skip: skip || (!process.env.TEST_DATABASE_URL && 'needs TEST_DATABASE_URL (a real server)'), timeout: 90_000 }, async () => {
  const db = await migrated();
  const url = new URL(process.env.TEST_DATABASE_URL);
  const names = [];
  try {
    for (const service of SERVICES) {
      const name = `rt_test_${service}_${Math.random().toString(16).slice(2, 8)}`;
      names.push(name);
      await db.query(`CREATE ROLE ${name} LOGIN PASSWORD 'x' IN ROLE ${RUNTIME_ROLES[service]}`);
      url.username = name; url.password = 'x';
      const c = await archieDb.connect(url.toString(), { statementTimeoutMs: 20_000 });
      try {
        await c.exec(`SET search_path TO ${db.schema}`);
        const me = (await c.query("SELECT r.rolsuper, r.rolcreaterole, r.rolcreatedb, r.rolbypassrls, r.rolreplication, session_user = $1 AS physical FROM pg_roles r WHERE r.rolname = session_user", [name])).rows[0];
        assert.deepEqual(me, { rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolbypassrls: false, rolreplication: false, physical: true });
        const roles = (await c.query("SELECT b.rolname FROM pg_auth_members m JOIN pg_roles b ON b.oid = m.roleid JOIN pg_roles u ON u.oid = m.member WHERE u.rolname = session_user")).rows.map((r) => r.rolname);
        assert.deepEqual(roles, [RUNTIME_ROLES[service]], 'the login is a member of its one role and nothing more');
        await requireRuntimeLogin(c, service);
        for (const other of SERVICES.filter((s) => s !== service)) await assert.rejects(requireRuntimeLogin(c, other), /not .*runtime login|isolated/i);
        await refused(c.query('SET ROLE postgres'));
        await refused(c.query('SET ROLE NONE; SET SESSION AUTHORIZATION postgres'));
        await refused(c.query(`CREATE ROLE ${name}_x`));
        await refused(c.query(`ALTER ROLE ${name} SUPERUSER`));
        await refused(c.query('CREATE TABLE qa_runtime_probe (id int)'));
        await refused(c.query("COPY (SELECT 1) TO PROGRAM 'true'"));
        await refused(c.query("SELECT pg_read_file('/etc/passwd')"));
        for (const [table, column] of FENCED_COLUMNS) await refused(c.query(`UPDATE ${table} SET ${column} = ${column}`));
        for (const other of SERVICES.filter((s) => s !== service)) await refused(c.query(`SET ROLE ${RUNTIME_ROLES[other]}`));
      } finally { await c.close(); }
    }
  } finally {
    for (const name of names) { await db.query(`DROP OWNED BY ${name}`).catch(() => {}); await db.query(`DROP ROLE IF EXISTS ${name}`).catch(() => {}); }
    await db.close();
  }
});

test('migrations still run as the admin login only: a runtime login cannot migrate, change the ledger or add a version', { skip: skip || (!process.env.TEST_DATABASE_URL && 'needs TEST_DATABASE_URL (a real server)'), timeout: 90_000 }, async () => {
  const db = await migrated();
  const url = new URL(process.env.TEST_DATABASE_URL);
  const name = `rt_test_mig_${Math.random().toString(16).slice(2, 8)}`;
  try {
    const before = await appliedVersions(db);
    assert.ok(before.length > 0, 'the admin login migrated');
    await db.query(`CREATE ROLE ${name} LOGIN PASSWORD 'x' IN ROLE ${RUNTIME_ROLES.web}`);
    url.username = name; url.password = 'x';
    const c = await archieDb.connect(url.toString(), { statementTimeoutMs: 20_000 });
    try {
      await c.exec(`SET search_path TO ${db.schema}`);
      await refused(migrateUp(c));
      await refused(c.query("INSERT INTO schema_migrations (version) VALUES ('9999')"));
      await refused(c.query('DELETE FROM schema_migrations'));
    } finally { await c.close(); }
    assert.deepEqual(await appliedVersions(db), before, 'the ledger is exactly as the admin left it');
  } finally {
    await db.query(`DROP OWNED BY ${name}`).catch(() => {}); await db.query(`DROP ROLE IF EXISTS ${name}`).catch(() => {});
    await db.close();
  }
});


const ids = () => ({ user: crypto.randomUUID(), bot: crypto.randomUUID() });
async function seedDiscordOwner(db, tag) {
  const { user, bot } = ids();
  await db.query("INSERT INTO users (id, display_name) VALUES ($1, $2)", [user, `user ${tag}`]);
  await db.query("INSERT INTO bots (id, user_id, name) VALUES ($1, $2, $3)", [bot, user, `bot-${tag}`]);
  await db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version) VALUES ($1, $2, $3, $4, 'App', nextval('discord_app_generation'))",
    [bot, user, String(1000 + Math.floor(Math.random() * 9e6)), String(2000 + Math.floor(Math.random() * 9e6))]);
  return { user, bot };
}
const count = async (db, table, where, params) => Number((await db.query(`SELECT count(*) AS n FROM ${table} WHERE ${where}`, params)).rows[0].n);

// Reviewer, point 2: the worker deletes users directly. That must keep working for the account that is deleted, and must not become
// a way to erase another owner's Discord authority, or for a process that has no business deleting users to do so.
test('deleting a user cascades to that user\'s Discord rows only, and only a service declared to delete users can', { skip }, async () => {
  const db = await migrated();
  try {
    const a = await seedDiscordOwner(db, 'a');
    const b = await seedDiscordOwner(db, 'b');
    const deleters = SERVICES.filter((s) => RUNTIME_WRITES[s].includes('users'));
    const others = SERVICES.filter((s) => !deleters.includes(s));
    for (const service of others) {
      await refused(db.transaction(async (tx) => { await tx.query(`SET LOCAL ROLE ${RUNTIME_ROLES[service]}`); await tx.query('DELETE FROM users WHERE id = $1', [a.user]); }));
    }
    assert.ok(deleters.length > 0, 'some service deletes users (the worker does today)');
    for (const service of deleters) {
      // direct deletes of the Discord rows, and of a bot (which cascades to its app), are not the way an account ends
      for (const table of ['bot_discord_apps', 'discord_secrets']) {
        await refused(db.transaction(async (tx) => { await tx.query(`SET LOCAL ROLE ${RUNTIME_ROLES[service]}`); await tx.query(`DELETE FROM ${table}`); }));
      }
      if (!RUNTIME_WRITES[service].includes('bots')) {
        await refused(db.transaction(async (tx) => { await tx.query(`SET LOCAL ROLE ${RUNTIME_ROLES[service]}`); await tx.query('DELETE FROM bots WHERE id = $1', [b.bot]); }));
      }
    }
    const service = deleters[0];
    await db.transaction(async (tx) => { await tx.query(`SET LOCAL ROLE ${RUNTIME_ROLES[service]}`); await tx.query('DELETE FROM users WHERE id = $1', [a.user]); });
    assert.equal(await count(db, 'bot_discord_apps', 'user_id = $1', [a.user]), 0, 'the deleted account\'s Discord app went with it');
    assert.equal(await count(db, 'bot_discord_apps', 'user_id = $1', [b.user]), 1, 'another owner\'s Discord app is untouched');
  } finally { await db.close(); }
});

// Reviewer, point 3: a restore (pg_restore --no-owner --no-privileges) loses owners and ACLs. Contract: applyRuntimeLayout(db), run by the
// admin login before app connections open, puts them back, is safe to run twice, and the same access checks then hold.
test('after a restore strips owners and privileges, applyRuntimeLayout restores them, twice over, and the matrix holds', { skip: skip || (!archieDb.applyRuntimeLayout && 'applyRuntimeLayout is not there yet') }, async () => {
  const db = await migrated();
  try {
    const roles = SERVICES.map((s) => RUNTIME_ROLES[s]).join(', ');
    await db.exec(`REVOKE ALL ON ALL TABLES IN SCHEMA ${db.schema} FROM ${roles}, PUBLIC; REVOKE ALL ON ALL SEQUENCES IN SCHEMA ${db.schema} FROM ${roles}, PUBLIC;`);
    for (const service of SERVICES) {
      for (const t of RUNTIME_WRITES[service]) {
        assert.equal((await db.query("SELECT has_table_privilege($1, $2::regclass, 'INSERT') AS ok", [RUNTIME_ROLES[service], t])).rows[0].ok, false, 'the restore left no write rights');
      }
    }
    await archieDb.applyRuntimeLayout(db);
    await archieDb.applyRuntimeLayout(db);
    for (const service of SERVICES) {
      for (const [table, column] of FENCED_COLUMNS) {
        assert.equal((await db.query("SELECT has_column_privilege($1, $2::regclass, $3, 'UPDATE') AS ok", [RUNTIME_ROLES[service], table, column])).rows[0].ok, false);
      }
      const { rows } = await db.query("SELECT has_table_privilege('public', c.oid, 'SELECT') OR has_table_privilege('public', c.oid, 'INSERT') AS open FROM pg_class c WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind = 'r'");
      assert.ok(rows.every((r) => r.open === false), 'PUBLIC has no rights on any table');
    }
    const { rows } = await db.query("SELECT count(*) AS n FROM pg_default_acl d WHERE d.defaclnamespace IN (0, current_schema()::regnamespace) AND d.defaclacl::text ~ 'PUBLIC|=r|=a|=w|=x'");
    assert.equal(Number(rows[0].n), 0, 'no default privilege hands PUBLIC rights on new objects');
  } finally { await db.close(); }
});

// Reviewer, point 1: the credential cutover. Each program gets its own physical login and checks it on start and after a reconnect.
test('each app program checks its runtime login before it serves', { skip }, () => {
  for (const app of SERVICES) {
    const text = readFileSync(join('apps', app, 'src', 'main.js'), 'utf8');
    assert.match(text, /requireRuntimeLogin/, `apps/${app}/src/main.js must refuse to start on the wrong login`);
  }
});
// Reviewer point 1, cutover design in notes/plan/scoped-runtime-logins.md: the client runs requireRuntimeLogin on every NEW pool
// connection, and a program without the right login never serves. Assumed signature: connectRuntime(url, { service, ... }).
const realServer = skip || (!process.env.TEST_DATABASE_URL && 'needs TEST_DATABASE_URL (a real server)');
test('a runtime connection fails closed on the admin login, and re-checks the login on every new connection', { skip: realServer, timeout: 90_000 }, async () => {
  const db = await migrated();
  const url = new URL(process.env.TEST_DATABASE_URL);
  const name = `rt_test_cut_${Math.random().toString(16).slice(2, 8)}`;
  const extra = `rt_test_extra_${Math.random().toString(16).slice(2, 8)}`;
  try {
    await assert.rejects(archieDb.connectRuntime(process.env.TEST_DATABASE_URL, { service: 'web', connectTimeoutMs: 10_000, statementTimeoutMs: 10_000 }), /runtime login|isolated/i, 'the admin URL never serves an app');
    await db.query(`CREATE ROLE ${name} LOGIN PASSWORD 'x' IN ROLE ${RUNTIME_ROLES.web}`);
    await db.query(`CREATE ROLE ${extra} NOLOGIN`);
    url.username = name; url.password = 'x';
    const c = await archieDb.connectRuntime(url.toString(), { service: 'web', connectTimeoutMs: 10_000, statementTimeoutMs: 10_000 });
    try {
      await c.exec(`SET search_path TO ${db.schema}`).catch(() => {});
      assert.equal((await c.query('SELECT session_user AS u')).rows[0].u, name);
      // the server drops every connection of this login, then the login gains a second role: the next connection must be refused
      await db.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1', [name]);
      await db.query(`GRANT ${extra} TO ${name}`);
      await assert.rejects(async () => { for (let i = 0; i < 5; i += 1) await c.query('SELECT 1'); }, /runtime login|isolated|terminat|closed/i);
    } finally { await c.close().catch(() => {}); }
  } finally {
    for (const role of [name, extra]) { await db.query(`DROP OWNED BY ${role}`).catch(() => {}); await db.query(`DROP ROLE IF EXISTS ${role}`).catch(() => {}); }
    await db.close();
  }
});
// The next three wait for the seams: the function that builds a child's environment (deploy/start.js), the release step that creates
// the per-launch logins and retires the old generation (deploy/release.js), and the rollback plan. Names to come from the builder.
test.todo('no app program environment holds the admin or backup login: the launcher gives each program only its own URL, and the parent drops DATABASE_URL');
test.todo('after switchover the old generation\'s logins are NOLOGIN with their sessions ended, only roles recorded by name and generation are touched, and a launch with an unverified set never serves');
test.todo('a rollback to a pre-0025 release is given the admin URL for that image only and never lowers the new generation\'s grants');
test.todo('a restore of an already-migrated database (real pg_restore --no-owner --no-privileges) opens to apps only after applyRuntimeLayout');

// This one does not wait for the feature: no app program may carry the means to migrate, so the admin login can stay out of them.
test('no app program imports the migrator', () => {
  for (const app of readdirSync('apps')) {
    let src;
    try { src = readdirSync(join('apps', app, 'src')); } catch { continue; }
    for (const file of src.filter((f) => f.endsWith('.js'))) {
      const text = readFileSync(join('apps', app, 'src', file), 'utf8');
      assert.doesNotMatch(text, /\b(migrateUp|migrateDown)\b/, `apps/${app}/src/${file} must not migrate`);
    }
  }
});
