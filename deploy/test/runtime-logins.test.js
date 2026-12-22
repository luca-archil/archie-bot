import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { connect, connectRuntime, migrateUp } from '@archie/db';
import { openTestDb } from '../../packages/db/test/helpers.js';
import { checkLogins, loginsOnStart, retireLaunchLogins, scramVerifier } from '../runtime-logins.js';
import { childEnv, start } from '../start.js';

const testDb = process.env.TEST_DATABASE_URL;
const real = { skip: !testDb && 'needs TEST_DATABASE_URL (a real server)', timeout: 60_000 };
const SERVICES = ['gateway', 'web', 'worker'];
const quiet = () => {};
const fast = { attempts: 1, connectTimeoutMs: 10_000, workTimeoutMs: 20_000, closeTimeoutMs: 2000, waitMs: 0 };
const nameIn = (url) => new URL(url).username;

/** A migrated schema of its own and the admin address for it. Its logins are recorded for that schema only, so tests do not meet. */
async function place(t) {
  const db = await openTestDb();
  const url = new URL(testDb);
  url.searchParams.set('options', `-c search_path=${db.schema}`);
  const adminUrl = url.toString();
  t.after(async () => { try { await retireLaunchLogins({ adminUrl, log: quiet }); } finally { await db.close(); } });
  await migrateUp(db);
  const roles = async () => (await db.query("SELECT rolname FROM pg_roles WHERE strpos(shobj_description(oid, 'pg_authid'), $1) > 0 ORDER BY 1", [` ${db.schema} `])).rows.map((r) => r.rolname);
  const go = (more = {}) => loginsOnStart({ adminUrl, limits: fast, log: quiet, ...more });
  return { db, adminUrl, roles, go };
}
const open = (urls, service) => connectRuntime(urls[service], { service, login: nameIn(urls[service]), max: 1, connectTimeoutMs: 5000 });

test('the verifier is the one PostgreSQL makes from the same password and salt', real, async (t) => {
  const db = await openTestDb();
  t.after(() => db.close());
  const login = `verifier_${db.schema}`;
  await db.query(`SET password_encryption = 'scram-sha-256'`);
  await db.query(`CREATE ROLE ${login} PASSWORD 'made-up_Password-1'`);
  try {
    const { rows } = await db.query('SELECT rolpassword FROM pg_authid WHERE rolname = $1', [login]);
    const [, iterations, salt] = /^SCRAM-SHA-256\$(\d+):([^$]+)\$/.exec(rows[0].rolpassword);
    assert.equal(scramVerifier('made-up_Password-1', Buffer.from(salt, 'base64'), Number(iterations)), rows[0].rolpassword);
  } finally { await db.query(`DROP ROLE ${login}`); }
});

test('a launch gives each program its own login, puts a lost layout back, and ends the logins and sessions of the launch before', real, async (t) => {
  const { db, roles, go } = await place(t);
  const first = await go();
  assert.deepEqual(await roles(), SERVICES.map((s) => nameIn(first[s])).sort());
  const session = await open(first, 'web');
  await session.query('SELECT 1 FROM bots');
  await db.query('REVOKE ALL ON bots FROM archie_web'); // as a restore leaves it
  const lines = [];
  const second = await go({ log: (line) => lines.push(line) });
  assert.deepEqual(lines, ['start: each program has its own database login, 3 of earlier launches ended']);
  assert.deepEqual(await roles(), SERVICES.map((s) => nameIn(second[s])).sort());
  await assert.rejects(session.query('SELECT 1'), 'the earlier launch\'s session is over');
  await session.close().catch(() => {});
  await assert.rejects(open(first, 'web'), 'and its login is gone');
  const now = await open(second, 'web');
  try { await now.query('SELECT 1 FROM bots'); } finally { await now.close(); }
});

test('a launch whose logins do not verify serves nothing and leaves the running launch alone; the next one clears what it left', real, async (t) => {
  const { roles, go } = await place(t);
  const serving = await go();
  const session = await open(serving, 'worker');
  try {
    await assert.rejects(go({ verifyLogins: async () => { throw Object.assign(new Error('no'), { code: 'DB_RUNTIME_LOGIN' }); } }), { code: 'DB_RUNTIME_LOGIN' });
    await session.query('SELECT 1 FROM runs');
    await assert.rejects(go({ verifyLogins: async () => { throw new Error('no'); } }));
    assert.equal((await roles()).length, 6, 'the serving three and one failed set: failed sets do not add up');
    await session.query('SELECT 1 FROM runs');
    const next = await go();
    assert.deepEqual(await roles(), SERVICES.map((s) => nameIn(next[s])).sort());
  } finally { await session.close().catch(() => {}); }
});

test('a crash while the logins are made leaves none of them, and one after that leaves candidates that the next launch removes', real, async (t) => {
  const { adminUrl, roles, go } = await place(t);
  // A process that is killed inside the verification, holding the lock: what is left is what the database keeps.
  const child = spawn(process.execPath, ['--input-type=module', '-e', `import { loginsOnStart } from './deploy/runtime-logins.js';
    await loginsOnStart({ adminUrl: process.env.ADMIN, log() {}, verifyLogins: () => { process.stdout.write('verifying'); setInterval(() => {}, 1000); return new Promise(() => {}); } });`],
  { cwd: new URL('../..', import.meta.url), env: { PATH: process.env.PATH, ADMIN: adminUrl }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('exit', () => reject(new Error('it ended early'))); });
  const left = await roles();
  assert.equal(left.length, 3);
  child.kill('SIGKILL');
  const next = await go();
  assert.deepEqual(await roles(), SERVICES.map((s) => nameIn(next[s])).sort());
  assert.ok(left.every((login) => !SERVICES.map((s) => nameIn(next[s])).includes(login)));
});

test('two launches at once take turns: one set is left, and it works', real, async (t) => {
  const { roles, go } = await place(t);
  const both = await Promise.all([go(), go()]);
  const left = await roles();
  assert.equal(left.length, 3);
  const winner = both.find((urls) => left.includes(nameIn(urls.web)));
  for (const service of SERVICES) await (await open(winner, service)).close();
});

test('only a login with this place\'s own comment is ended: another place\'s, a plain role and a comment that does not fit its name stay', real, async (t) => {
  const { db, go } = await place(t);
  const other = await place(t);
  const theirs = await other.go();
  const plain = `archie_web_${db.schema.slice(-8)}`;
  const misfit = `misfit_${db.schema}`;
  const { rows } = await db.query('SELECT oid FROM pg_database WHERE datname = current_database()');
  await db.query(`CREATE ROLE ${plain} LOGIN`);
  await db.query(`CREATE ROLE ${misfit} LOGIN`);
  await db.query(`COMMENT ON ROLE ${misfit} IS 'archie launch login ${rows[0].oid} ${db.schema} web 77 candidate'`);
  try {
    await go();
    await go();
    const kept = await db.query('SELECT rolname FROM pg_roles WHERE rolcanlogin AND rolname = ANY ($1::text[])', [[plain, misfit, nameIn(theirs.web)]]);
    assert.equal(kept.rows.length, 3);
  } finally { await db.query(`DROP ROLE ${plain}, ${misfit}`); }
});

test('a login that gained anything of its own does not verify, and a failure names a code only', real, async (t) => {
  const { adminUrl, go } = await place(t);
  const lines = [];
  await assert.rejects(go({ log: (line) => lines.push(line), limits: { ...fast, attempts: 2 }, verifyLogins: async (urls) => {
    const admin = await connect(adminUrl);
    try { await admin.query(`GRANT archie_worker TO "${nameIn(urls.web)}"`); } finally { await admin.close(); }
    await open(urls, 'web');
  } }), { code: 'DB_RUNTIME_LOGIN' });
  assert.deepEqual(lines, ['start: database logins, attempt 1 of 2 failed (DB_RUNTIME_LOGIN)']);
});

const ADMIN = 'postgres://admin:admin%2Dsecret%21@db.example.test:443/app?sslmode=verify-full';
const url = (service, launch = 'a1', password = service[0].repeat(10) + 'x'.repeat(33)) => `postgres://archie_${service}_${launch}:${password}@db.example.test:443/app?sslmode=verify-full`;
const set = () => Object.fromEntries(SERVICES.map((s) => [s, url(s)]));

test('what comes over the channel is taken only when it is three different logins of one launch for the same database', () => {
  // gateway and the others start with different letters, web and worker do not: give the worker another password.
  const good = { ...set(), worker: url('worker', 'a1', 'z'.repeat(43)) };
  assert.deepEqual(checkLogins({ ...good, extra: 1 }, ADMIN), good);
  const bad = [undefined, null, {}, 'x', { ...good, web: undefined }, { ...good, web: good.worker }, { ...good, web: good.web.slice(0, 40) },
    { ...good, web: url('web', 'b2') }, { ...good, web: url('web', 'a1', 'short') }, { ...good, web: url('web', 'a1', 'z'.repeat(43)) },
    { ...good, web: good.web.replace('db.example', 'other.example') }, { ...good, web: good.web.replace('?sslmode=verify-full', '') }, { ...good, web: ADMIN }];
  for (const value of bad) assert.throws(() => checkLogins(value, ADMIN), { code: 'LOGIN_HANDOFF' }, JSON.stringify(value));
});

test('a program\'s environment has its own login and name, and no trace of the admin\'s password, encoded or not', () => {
  const env = { PATH: '/bin', DATABASE_URL: ADMIN, PGPASSWORD: 'p', SPARE: 'has admin%2Dsecret%21 in it', PLAIN: 'has admin-secret! in it', ARCHIE_RUNTIME_LOGIN: 'old', ARCHIE_RUNTIME_LOGINS: 'off' };
  assert.deepEqual(childEnv('web', env, set()), { PATH: '/bin', DATABASE_URL: set().web, ARCHIE_RUNTIME_LOGINS: 'on', ARCHIE_RUNTIME_LOGIN: 'archie_web_a1' });
});

test('the launcher refuses to run backups, which need the admin login, next to a login per program', () => {
  assert.throws(() => start({ env: { PORT: '0', ARCHIE_BACKUP_DIR: '/b' }, logins: set(), launch: () => assert.fail('started a program') }), /ARCHIE_BACKUP_DIR/);
});
