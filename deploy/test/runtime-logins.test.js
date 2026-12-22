import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { RUNTIME_ROUTINES, connect, connectRuntime, migrateUp } from '@archie/db';
import { openTestDb } from '../../packages/db/test/helpers.js';
import { adminLoginReadable, adminNames, checkAdminForm } from '../admin-login.js';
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

// Without separate users a break-in at one program can reach the logins of all three (Red Team, gate 4), so what counts is all they can do together.
test('the three logins together: no higher role, no managed Slack, no writing of own-app records but through the routines', real, async (t) => {
  const { db, go } = await place(t);
  const urls = await go();
  const admin = (await db.query('SELECT current_user AS name')).rows[0].name;
  for (const service of SERVICES) {
    const session = await open(urls, service);
    try {
      for (const role of [admin, 'pg_read_all_data', 'pg_execute_server_program', ...SERVICES.filter((s) => s !== service).map((s) => nameIn(urls[s]))]) {
        await assert.rejects(session.query(`SET ROLE "${role}"`), { code: '42501' }, `${service} became ${role}`);
      }
      await assert.rejects(session.query('SELECT rolpassword FROM pg_authid'), { code: '42501' });
    } finally { await session.close(); }
  }
  const names = SERVICES.map((s) => nameIn(urls[s]));
  const may = async (what, privileges) => (await db.query(`SELECT DISTINCT c.relname FROM pg_class c, unnest($1::text[]) l(login), unnest($3::text[]) p(name)
    WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind IN ('r', 'p') AND c.relname LIKE $2 AND has_table_privilege(l.login, c.oid, p.name) ORDER BY 1`, [names, what, privileges])).rows.map((r) => r.relname);
  assert.ok((await may('bots', ['SELECT'])).length, 'control: the question finds a right that is there');
  const managed = await db.query("SELECT count(*)::int AS n FROM pg_class WHERE relnamespace = current_schema()::regnamespace AND relkind = 'r' AND relname LIKE 'slack\\_managed\\_%'");
  assert.ok(managed.rows[0].n > 0, 'control: there are managed Slack tables');
  assert.deepEqual(await may('slack\\_managed\\_%', ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']), []);
  for (const table of ['bot_discord_apps', 'discord_secrets', 'discord_unlinks']) assert.deepEqual(await may(table, ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']), []);
  const { rows } = await db.query(`SELECT DISTINCT p.oid::regprocedure::text AS name FROM pg_proc p, unnest($1::text[]) l(login)
    WHERE p.pronamespace = current_schema()::regnamespace AND p.prosecdef AND has_function_privilege(l.login, p.oid, 'EXECUTE')`, [names]);
  const plain = (name) => name.replace(/^.*\./, '').replaceAll(' ', '');
  // Exactly those that are given to a program: the ones only other routines call are not in the list.
  const given = Object.entries(RUNTIME_ROUTINES).filter(([, services]) => services.length).map(([name]) => plain(name));
  assert.ok(given.length < Object.keys(RUNTIME_ROUTINES).length, 'control: there are inner routines');
  assert.deepEqual(rows.map((r) => plain(r.name)).sort(), given.sort());
});

test('an admin password that a process still shows is found, as it is written or decoded; one that is closed is not', async (t) => {
  const { mkdir, mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const proc = await mkdtemp(join(tmpdir(), 'archie-proc-'));
  t.after(() => rm(proc, { recursive: true, force: true }));
  const admin = 'postgresql://boss:made%2Fup-1@db.example/archie';
  await mkdir(join(proc, '12'));
  await mkdir(join(proc, 'self')); // not a process number
  await mkdir(join(proc, '7')); // no file: closed or gone
  await writeFile(join(proc, '12', 'environ'), 'PATH=/bin\0DATABASE_URL=postgresql://archie_web_ab:other@db.example/archie\0');
  assert.equal(await adminLoginReadable(admin, proc), false);
  for (const value of [admin, 'made/up-1']) {
    await writeFile(join(proc, '12', 'environ'), `PATH=/bin\0X=${value}\0`);
    assert.equal(await adminLoginReadable(admin, proc), true);
  }
  // Given in the query, or in a way that new URL() writes differently: found as it was given.
  for (const other of ['postgresql://boss@db.example/archie?password=made%2Fup-2', "postgresql://boss:it's%2Fup@db.example/archie"]) {
    await writeFile(join(proc, '12', 'environ'), `PATH=/bin\0DATABASE_URL=${other}\0`);
    assert.equal(await adminLoginReadable(other, proc), true, other);
  }
});

test('the release process does not open Node\'s debugger when it is signalled', { timeout: 20_000 }, async (t) => {
  const { once } = await import('node:events');
  const child = spawn(process.execPath, ['deploy/release.js', 'keeper', 'a'.repeat(64)], { cwd: new URL('../..', import.meta.url), env: { PATH: process.env.PATH, PORT: '0', ARCHIE_HEALTH_URL: 'http://127.0.0.1:9/healthz' }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  let said = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { said += chunk; });
  await new Promise((resolve) => { setTimeout(resolve, 2000); });
  child.kill('SIGUSR1');
  await new Promise((resolve) => { setTimeout(resolve, 1000); });
  assert.equal(child.exitCode, null, said);
  assert.equal(child.signalCode, null, 'the signal ended it');
  child.kill('SIGKILL');
  await once(child, 'close');
  assert.doesNotMatch(said, /Debugger listening/);
});

test('a role this file could not have made is left alone, whatever its comment says', real, async (t) => {
  const { db, adminUrl, go } = await place(t);
  const generation = `a-b"${db.schema.slice(-8)}`;
  const name = `archie_web_${generation}`;
  const id = `"${name.replaceAll('"', '""')}"`;
  const place_ = (await db.query("SELECT 'archie launch login ' || (SELECT oid FROM pg_database WHERE datname = current_database()) || ' ' || quote_ident(current_schema()) AS p")).rows[0].p;
  await db.query(`CREATE ROLE ${id} LOGIN`);
  t.after(() => db.query(`DROP ROLE ${id}`).catch(() => {}));
  await db.query(`COMMENT ON ROLE ${id} IS '${place_} web ${generation} serving'`);
  await go();
  await retireLaunchLogins({ adminUrl, log: quiet });
  assert.deepEqual((await db.query('SELECT rolcanlogin FROM pg_roles WHERE rolname = $1', [name])).rows, [{ rolcanlogin: true }]);
  await db.query(`DROP ROLE ${id}`);
});

test('a server that takes the connection and then says nothing is given up on inside the connection limit', { timeout: 20_000 }, async (t) => {
  const { createServer } = await import('node:net');
  const sockets = new Set();
  // Signs the client in (AuthenticationOk, ReadyForQuery) and answers nothing after that.
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('data', () => socket.write(Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0, 0x5a, 0, 0, 0, 5, 0x49])));
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { for (const s of sockets) s.destroy(); server.close(); });
  const began = Date.now();
  await assert.rejects(loginsOnStart({ adminUrl: `postgresql://boss:made-up@127.0.0.1:${server.address().port}/archie`, limits: { ...fast, connectTimeoutMs: 1000 }, log: quiet }), { code: 'TIMEOUT' });
  assert.ok(Date.now() - began < 5000);
});

test('the admin password is found under any name and in every form the address can hold it', () => {
  const env = { PLAIN: 'a p&ss', CODED: 'xa%20p%26ssx', PGHOST: 'h', OTHER_DATABASE_URL: 'x', KEEP: 'pass' };
  for (const url of ['postgresql://boss:a%20p%26ss@h/d', 'postgresql://boss@h/d?password=a%20p%26ss', 'postgresql://boss@h/d?sslmode=require&password=a+p%26ss']) {
    const found = adminNames(env, url);
    assert.ok(found.includes('PLAIN') && found.includes('PGHOST') && found.includes('OTHER_DATABASE_URL') && !found.includes('KEEP'), url);
  }
  assert.ok(adminNames(env, 'postgresql://boss:a%20p%26ss@h/d').includes('CODED'));
  assert.deepEqual(adminNames({ KEEP: 'x' }, 'postgresql://boss@h/d'), []);
});

test('an admin login given anywhere but in the address itself is refused, without repeating it', () => {
  checkAdminForm({ DATABASE_URL: 'postgresql://boss:made-up@h/d?sslmode=require' });
  checkAdminForm({ DATABASE_URL: 'postgresql://boss@h/d' });
  for (const env of [{ DATABASE_URL: 'postgresql://boss@h/d', NODE_ENV: 'production' }, { DATABASE_URL: 'postgresql://boss@h/d?password=made-up' }, { DATABASE_URL: 'postgresql://h/d?user=boss' }, { DATABASE_URL: 'postgresql://boss@h/d', PGPASSWORD: 'made-up' }, { DATABASE_URL: 'made-up' }, {}]) {
    assert.throws(() => checkAdminForm(env), (error) => error.code === 'ADMIN_LOGIN_FORM' && !/made-up/.test(error.message));
  }
});
