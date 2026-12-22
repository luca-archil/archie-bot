// The credential cutover from notes/plan/scoped-runtime-logins.md (Reviewer point 1). The seams do not exist yet; these are the
// names the builder gave and the tests skip until they do. If a name changes, change it here only.
//   deploy/start.js          childEnv(service, env, urls)   the one place a child's environment is built
//   deploy/runtime-logins.js createLaunchLogins({ adminUrl, generation }) -> { gateway, web, worker } URLs, each verified
//                            retireLaunchLogins({ adminUrl, generation })  NOLOGIN, end sessions, drop the exact recorded roles
//                            rollbackRuntimeLogins({ adminUrl, generation }) for a rollback to a pre-0025 release
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as archieDb from '@archie/db';
import { openTestDb } from '../../packages/db/test/helpers.js';

const load = (path) => import(path).catch(() => ({}));
const start = await load('../../deploy/start.js');
const logins = await load('../../deploy/runtime-logins.js');
const SERVICES = ['gateway', 'web', 'worker'];
const ADMIN = 'postgres://admin_user:admin-secret@db.example.test:443/appdb';
const URLS = Object.fromEntries(SERVICES.map((s) => [s, `postgres://archie_${s}_7:${s}-secret@db.example.test:443/appdb`]));

test('a child gets only its own database URL: the admin and the other services\' URLs are gone from its environment', { skip: !start.childEnv && 'childEnv is not there yet' }, () => {
  const env = { PATH: '/usr/bin', HOME: '/home/x', DATABASE_URL: ADMIN, ARCHIE_BACKUP_DATABASE_URL: ADMIN, OTHER: 'keep' };
  for (const service of SERVICES) {
    const out = start.childEnv(service, env, URLS);
    assert.equal(out.DATABASE_URL, URLS[service]);
    assert.equal(out.PATH, '/usr/bin');
    assert.equal(out.OTHER, 'keep');
    const values = Object.values(out).join('\n');
    assert.ok(!values.includes('admin-secret'), `${service}: no admin credential reaches the child`);
    for (const other of SERVICES.filter((s) => s !== service)) assert.ok(!values.includes(`${other}-secret`), `${service}: not ${other}'s credential`);
  }
  assert.equal(env.DATABASE_URL, ADMIN, 'the parent\'s environment object is not altered');
});

test('a child cannot be started without its URL, and an unknown service is refused', { skip: !start.childEnv && 'childEnv is not there yet' }, () => {
  assert.throws(() => start.childEnv('web', { DATABASE_URL: ADMIN }, { ...URLS, web: undefined }));
  assert.throws(() => start.childEnv('web', { DATABASE_URL: ADMIN }, {}));
  assert.throws(() => start.childEnv('billing', { DATABASE_URL: ADMIN }, URLS));
});

const real = (!logins.createLaunchLogins && 'deploy/runtime-logins.js is not there yet') || (!archieDb.RUNTIME_ROLES && 'scoped logins have not landed') || (!process.env.TEST_DATABASE_URL && 'needs TEST_DATABASE_URL (a real server)');
const logRoles = async (db, like) => (await db.query("SELECT rolname, rolcanlogin FROM pg_roles WHERE rolname LIKE $1 ORDER BY 1", [like])).rows;

test('launch logins: three verified logins, one per service, strong distinct passwords, nothing else gets LOGIN', { skip: real, timeout: 90_000 }, async () => {
  const db = await openTestDb();
  const generation = 9000 + Math.floor(Math.random() * 900);
  const before = await db.query("SELECT count(*) AS n FROM pg_roles WHERE rolcanlogin AND rolname LIKE 'archie\\_%'");
  try {
    await archieDb.migrateUp(db);
    const urls = await logins.createLaunchLogins({ adminUrl: process.env.TEST_DATABASE_URL, generation });
    assert.deepEqual(Object.keys(urls).sort(), SERVICES);
    const passwords = SERVICES.map((s) => decodeURIComponent(new URL(urls[s]).password));
    assert.equal(new Set(passwords).size, 3, 'a password each');
    for (const password of passwords) assert.ok(password.length >= 32, 'long random passwords');
    for (const service of SERVICES) {
      const c = await archieDb.connectRuntime(urls[service], { service, connectTimeoutMs: 10_000, statementTimeoutMs: 10_000 });
      try { assert.equal((await c.query('SELECT session_user AS u')).rows[0].u, new URL(urls[service]).username); } finally { await c.close(); }
    }
    const created = await logRoles(db, `archie\\_%\\_${generation}`);
    assert.equal(created.length, 3);
    assert.ok(created.every((r) => r.rolcanlogin), 'the three launch logins can log in');
    const groups = await db.query('SELECT rolname FROM pg_roles WHERE rolname = ANY ($1::text[]) AND rolcanlogin', [SERVICES.map((s) => archieDb.RUNTIME_ROLES[s])]);
    assert.equal(groups.rows.length, 0, 'the group roles stay NOLOGIN');
  } finally {
    await logins.retireLaunchLogins({ adminUrl: process.env.TEST_DATABASE_URL, generation }).catch(() => {});
    await db.close();
  }
  assert.equal(Number((await (await openTestDb().then(async (d) => { const r = await d.query("SELECT count(*) AS n FROM pg_roles WHERE rolcanlogin AND rolname LIKE 'archie\\_%'"); await d.close(); return r; })).rows[0].n)), Number(before.rows[0].n), 'retiring leaves no launch login behind');
});

test('retiring a generation ends its sessions, drops exactly its recorded roles and touches no other login', { skip: real, timeout: 90_000 }, async () => {
  const db = await openTestDb();
  const generation = 9000 + Math.floor(Math.random() * 900);
  const bystander = `archie_web_${generation}x`; // looks like a launch login but was never recorded
  try {
    await archieDb.migrateUp(db);
    await db.query(`CREATE ROLE ${bystander} LOGIN PASSWORD 'x'`);
    const urls = await logins.createLaunchLogins({ adminUrl: process.env.TEST_DATABASE_URL, generation });
    const c = await archieDb.connectRuntime(urls.web, { service: 'web', connectTimeoutMs: 10_000, statementTimeoutMs: 10_000 });
    await c.query('SELECT 1');
    await logins.retireLaunchLogins({ adminUrl: process.env.TEST_DATABASE_URL, generation });
    await assert.rejects(async () => { for (let i = 0; i < 5; i += 1) await c.query('SELECT 1'); }, undefined, 'the retired login\'s open session is ended and it cannot come back');
    await c.close().catch(() => {});
    assert.equal((await logRoles(db, `archie\\_%\\_${generation}`)).length, 0, 'its three roles are gone');
    assert.equal((await logRoles(db, bystander)).length, 1, 'an unrecorded role of a similar name is left alone');
    await logins.retireLaunchLogins({ adminUrl: process.env.TEST_DATABASE_URL, generation }); // twice is safe
  } finally {
    await db.query(`DROP ROLE IF EXISTS ${bystander}`).catch(() => {});
    await db.close();
  }
});

test('a rollback to a pre-0025 release never lowers the new generation\'s grants', { skip: real || (!logins.rollbackRuntimeLogins && 'rollbackRuntimeLogins is not there yet'), timeout: 90_000 }, async () => {
  const db = await openTestDb();
  const generation = 9000 + Math.floor(Math.random() * 900);
  const acls = async () => (await db.query("SELECT relname, relacl::text AS acl FROM pg_class WHERE relnamespace = current_schema()::regnamespace AND relkind IN ('r','S') ORDER BY 1")).rows;
  try {
    await archieDb.migrateUp(db);
    await logins.createLaunchLogins({ adminUrl: process.env.TEST_DATABASE_URL, generation });
    const before = await acls();
    await logins.rollbackRuntimeLogins({ adminUrl: process.env.TEST_DATABASE_URL, generation });
    assert.deepEqual(await acls(), before, 'every table and sequence ACL is exactly as it was');
  } finally {
    await logins.retireLaunchLogins({ adminUrl: process.env.TEST_DATABASE_URL, generation }).catch(() => {});
    await db.close();
  }
});
