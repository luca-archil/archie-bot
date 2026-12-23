import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createServer } from 'node:tls';
import { MIGRATION_LOCK, connectRuntime, listMigrations, migrateUp, pgConnectionString } from '@archie/db';
import { openTestDb } from '../../packages/db/test/helpers.js';
import { loginsDigest } from '../isolation-pass.js';
import { asAdmin, loginsOnStart, retireLaunchLogins } from '../runtime-logins.js';
import { createSwitchLogins, holdMigrations, operatorUrl } from '../switch-logins.js';

const testDb = process.env.TEST_DATABASE_URL;
const real = { skip: !testDb && 'needs TEST_DATABASE_URL (a real server)', timeout: 60_000 };
const quiet = () => {};
const startLimits = { attempts: 1, connectTimeoutMs: 10_000, workTimeoutMs: 20_000, closeTimeoutMs: 2000, waitMs: 0 };
const limits = { ...startLimits, attempts: 2 };
const newAttempt = () => randomBytes(16).toString('hex');
const nameIn = (url) => new URL(url).username;

/** A migrated schema of its own, the admin address for it and an attempt. */
async function place(t) {
  const db = await openTestDb();
  const url = new URL(testDb);
  url.searchParams.set('options', `-c search_path=${db.schema}`);
  const databaseUrl = url.toString();
  const attempts = [];
  t.after(async () => {
    try {
      await retireLaunchLogins({ adminUrl: databaseUrl, log: quiet });
      for (const a of attempts) await db.query(`DROP ROLE IF EXISTS archie_fence_${a}`);
    } finally { await db.close(); }
  });
  await migrateUp(db);
  const attemptOf = () => { const a = newAttempt(); attempts.push(a); return a; };
  const roles = async (like) => (await db.query("SELECT rolname FROM pg_roles WHERE strpos(shobj_description(oid, 'pg_authid'), $1) > 0 ORDER BY 1", [like])).rows.map((r) => r.rolname);
  const launch = (attempt) => loginsOnStart({ adminUrl: databaseUrl, attempt, limits: startLimits, log: quiet });
  const operator = createSwitchLogins({ limits, sleep: async () => {} });
  const here = await operator.inspect({ databaseUrl });
  return { db, databaseUrl, attemptOf, roles, launch, operator, here, of: (attempt) => ({ databaseUrl, place: here, attempt }) };
}
const wake = async () => {};
const open = (urls, service) => connectRuntime(urls[service], { service, login: nameIn(urls[service]), max: 1, connectTimeoutMs: 5000 });

test('a failed switch: every login and session of its attempt ends, a late start makes none, and a second clean-up changes nothing', real, async (t) => {
  const { launch, operator, of, attemptOf, roles } = await place(t);
  const attempt = attemptOf();
  await launch(attempt);
  const urls = await launch(attempt); // a restart: a new launch of the same attempt
  // Logins alone are not enough: web and worker have to use theirs. The gateway may have no session, and it is reported.
  await assert.rejects(operator.confirm(of(attempt)), { code: 'LOGINS_UNUSED' });
  const worker = await open(urls, 'worker');
  await assert.rejects(operator.confirm(of(attempt)), { code: 'LOGINS_UNUSED' });
  let web;
  const woken = await operator.confirm({ ...of(attempt), wake: async () => { web ??= await open(urls, 'web'); } });
  assert.deepEqual(woken, { sessions: { gateway: 0, web: 1, worker: 1 } });
  const sessions = [worker, web, await open(urls, 'gateway')];
  assert.deepEqual(await operator.confirm({ ...of(attempt), wake }), { sessions: { gateway: 1, web: 1, worker: 1 } });
  assert.deepEqual(await operator.end(of(attempt)), { ended: 3 });
  for (const session of sessions) { await assert.rejects(session.query('SELECT 1')); await session.close().catch(() => {}); }
  await assert.rejects(open(urls, 'web'));
  await assert.rejects(operator.confirm(of(attempt)), { code: 'LOGINS_MISSING' });
  assert.deepEqual(await roles(` ${attempt}`), [`archie_fence_${attempt}`]);
  await assert.rejects(launch(attempt), { code: 'LOGIN_FENCED' });
  await operator.lateStart(of(attempt));
  assert.deepEqual(await operator.end(of(attempt)), { ended: 0 });
  assert.deepEqual(await roles(` ${attempt}`), [`archie_fence_${attempt}`]);
  // Another attempt is not held back by that fence.
  const next = attemptOf();
  await operator.inspect(of(next));
  const again = await open(await launch(next), 'web');
  await again.close();
  await operator.end(of(next));
});

test('logins left half made by the attempt are ended too', real, async (t) => {
  const { databaseUrl, operator, of, attemptOf, roles } = await place(t);
  const attempt = attemptOf();
  await assert.rejects(loginsOnStart({ adminUrl: databaseUrl, attempt, limits: startLimits, log: quiet, verifyLogins: async () => { throw new Error('no'); } }));
  assert.equal((await roles(` candidate ${attempt}`)).length, 3);
  await assert.rejects(operator.confirm(of(attempt)), { code: 'LOGINS_MISSING' });
  assert.deepEqual(await operator.end(of(attempt)), { ended: 3 });
});

test('a start at work when the clean-up comes: it finishes and is ended, or comes after and makes nothing', real, async (t) => {
  const { databaseUrl, launch, operator, of, attemptOf, roles } = await place(t);
  // The start has the lock: the clean-up waits for it and then ends what it made.
  const before = attemptOf();
  let inside;
  const reached = new Promise((resolve) => { inside = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const starting = loginsOnStart({ adminUrl: databaseUrl, attempt: before, limits: startLimits, log: quiet, verifyLogins: async () => { inside(); await gate; } });
  await reached;
  const ending = operator.end(of(before));
  setTimeout(release, 300);
  await starting;
  assert.deepEqual(await ending, { ended: 3 });
  assert.deepEqual(await roles(` ${before}`), [`archie_fence_${before}`]);
  // Both wait for the lock at once: whichever goes first, no login is left.
  const after = attemptOf();
  let free;
  let held;
  const holding = asAdmin(databaseUrl, () => new Promise((resolve) => { free = resolve; held(); }), startLimits);
  await new Promise((resolve) => { held = resolve; if (free) resolve(); });
  const both = [launch(after).catch((error) => error), operator.end(of(after))];
  setTimeout(() => free(), 300);
  await holding;
  const [started] = await Promise.all(both);
  if (started instanceof Error) assert.equal(started.code, 'LOGIN_FENCED');
  assert.deepEqual(await roles(` ${after}`), [`archie_fence_${after}`]);
});

test('unclear: a login of no attempt, of another one, or that nothing accounts for stops it, and nothing is changed', real, async (t) => {
  const { db, launch, operator, of, attemptOf, roles, here } = await place(t);
  const attempt = attemptOf();
  await launch(attempt);
  const mine = await roles(` ${attempt}`);
  const stray = `archie_web_${randomBytes(8).toString('hex')}`;
  const cases = [
    `archie launch login ${here.oid} ${here.schema} web ${stray.slice(11)} serving`,
    `archie launch login ${here.oid} ${here.schema} web ${stray.slice(11)} serving ${newAttempt()}`,
    `archie launch login ${here.oid} ${here.schema} web other serving ${attempt}`,
    `archie launch login 1 elsewhere web ${stray.slice(11)} serving ${attempt}`,
    'something else',
    null,
  ];
  await db.query(`CREATE ROLE ${stray} LOGIN`);
  try {
    for (const note of cases) {
      await db.query(`COMMENT ON ROLE ${stray} IS ${note === null ? 'NULL' : `'${note}'`}`);
      for (const step of ['inspect', 'confirm', 'end']) await assert.rejects(operator[step](of(attempt)), { code: 'LOGINS_UNCLEAR' }, `${step}: ${note}`);
      assert.deepEqual(await roles(` ${attempt}`).then((all) => all.filter((r) => r !== stray)), mine, 'no login ended, no fence made');
    }
    // Another database's or schema's own login on the same server is left alone and does not stop it.
    await db.query(`COMMENT ON ROLE ${stray} IS 'archie launch login 1 elsewhere web ${stray.slice(11)} serving'`);
    assert.deepEqual(await operator.end(of(attempt)), { ended: 3 });
    assert.equal((await db.query('SELECT rolcanlogin FROM pg_roles WHERE rolname = $1', [stray])).rows[0].rolcanlogin, true);
  } finally { await db.query(`DROP ROLE ${stray}`); }
});

test('a login of another or no attempt that is off but still has a session stops every step, and it is not touched', real, async (t) => {
  const { db, databaseUrl, launch, operator, of, attemptOf, roles } = await place(t);
  const attempt = attemptOf();
  for (const other of [attemptOf(), undefined]) {
    const urls = await launch(other);
    const session = await open(urls, 'worker');
    try {
      for (const url of Object.values(urls)) await db.query(`ALTER ROLE ${nameIn(url)} NOLOGIN`);
      const before = await roles('archie launch login');
      // Also when the record says that attempt was ended: the server shows otherwise.
      for (const settled of [undefined, [], [other]]) {
        for (const step of ['inspect', 'confirm', 'end']) await assert.rejects(operator[step]({ ...of(attempt), settled }), { code: 'LOGINS_UNCLEAR' }, `${step} ${settled}`);
        await assert.rejects(operator.lateStart({ ...of(attempt), settled }), { code: 'LOGINS_UNCLEAR' });
      }
      assert.equal((await session.query('SELECT 1 AS up')).rows[0].up, 1, 'its session is left alone');
      assert.deepEqual(await roles('archie launch login'), before);
      assert.deepEqual(await roles(` ${attempt}`), [], 'no fence, no login');
    } finally { await session.close(); }
    await retireLaunchLogins({ adminUrl: databaseUrl, log: quiet });
  }
});

test('a role that would not drop is accepted only when the record says its attempt was ended, it is off and it has no session', real, async (t) => {
  const { db, launch, operator, of, attemptOf, roles } = await place(t);
  const old = attemptOf();
  const stuck = nameIn((await launch(old)).web);
  await db.query('CREATE TABLE held (n int)');
  await db.query(`GRANT SELECT ON held TO ${stuck}`); // so that DROP ROLE fails
  assert.deepEqual(await operator.end(of(old)), { ended: 3 });
  assert.deepEqual(await roles(` serving ${old}`), [stuck]);
  await operator.lateStart(of(old)); // it was there before the probe, which made none
  const next = of(attemptOf());
  const settled = [old];
  await assert.rejects(operator.inspect(next), { code: 'LOGINS_UNCLEAR' });
  await assert.rejects(operator.inspect({ ...next, settled: [newAttempt()] }), { code: 'LOGINS_UNCLEAR' });
  await operator.inspect({ ...next, settled });
  assert.deepEqual(await operator.end({ ...next, settled }), { ended: 0 });
  await db.query(`ALTER ROLE ${stuck} LOGIN`);
  await assert.rejects(operator.inspect({ ...next, settled }), { code: 'LOGINS_UNCLEAR' });
  await assert.rejects(operator.lateStart(of(old)), { code: 'LATE_START' });
  assert.deepEqual(await roles(` serving ${old}`), [stuck], 'never dropped by a step of another attempt');
  await db.query('DROP TABLE held');
});

test('a fence name that is taken by a role that can sign in stops it before any login is touched', real, async (t) => {
  const { db, launch, operator, of, attemptOf, roles } = await place(t);
  const attempt = attemptOf();
  await launch(attempt);
  await db.query(`CREATE ROLE archie_fence_${attempt} LOGIN`);
  await assert.rejects(operator.end(of(attempt)), { code: 'LOGINS_UNCLEAR' });
  assert.equal((await roles(` serving ${attempt}`)).length, 3);
});

test('another database than the recorded one is refused on every step, whatever differs', real, async (t) => {
  const { operator, of, attemptOf, here, launch, roles } = await place(t);
  const attempt = attemptOf();
  await launch(attempt);
  for (const key of ['system', 'oid', 'name', 'schema']) {
    for (const step of ['inspect', 'confirm', 'end']) {
      await assert.rejects(operator[step]({ ...of(attempt), place: { ...here, [key]: 'other' } }), { code: 'DATABASE_CHANGED' }, `${step} ${key}`);
      await assert.rejects(operator[step]({ ...of(attempt), place: { ...here, [key]: undefined } }), { code: 'DATABASE_CHANGED' });
    }
  }
  assert.equal((await roles(` serving ${attempt}`)).length, 3);
});

test('three enabled logins that are not one launch\'s three programs do not confirm a switch', real, async (t) => {
  const { db, launch, operator, of, attemptOf, roles, here } = await place(t);
  const attempt = attemptOf();
  await launch(attempt);
  const [gateway] = (await roles(` serving ${attempt}`)).filter((r) => r.startsWith('archie_gateway_'));
  // The gateway's is off, and another launch of the same attempt has a web login: three, and still not one for each program.
  const other = randomBytes(8).toString('hex');
  await db.query(`ALTER ROLE ${gateway} NOLOGIN`);
  await db.query(`CREATE ROLE archie_web_${other} LOGIN`);
  await db.query(`COMMENT ON ROLE archie_web_${other} IS 'archie launch login ${here.oid} ${here.schema} web ${other} serving ${attempt}'`);
  await assert.rejects(operator.confirm(of(attempt)), { code: 'LOGINS_MISSING' });
  assert.deepEqual(await operator.end(of(attempt)), { ended: 4 });
});

test('the late-start probe changes nothing in another database than the recorded one', real, async (t) => {
  const { db, launch, operator, of, attemptOf, roles, here } = await place(t);
  await launch(undefined); // a login of another launch there, which a start would end
  const attempt = attemptOf(); // and no fence, so a start would make logins
  const state = async () => (await db.query("SELECT rolname, rolcanlogin, shobj_description(oid, 'pg_authid') AS note FROM pg_roles ORDER BY 1")).rows;
  const before = await state();
  for (const key of ['system', 'oid', 'name', 'schema']) {
    await assert.rejects(operator.lateStart({ ...of(attempt), place: { ...here, [key]: 'other' } }), { code: 'DATABASE_CHANGED' });
  }
  assert.deepEqual(await state(), before);
  assert.deepEqual(await roles(` ${attempt}`), []);
});

test('a start is refused an attempt that is not one, before it connects', async () => {
  await assert.rejects(loginsOnStart({ adminUrl: 'postgresql://nobody@127.0.0.1:1/none', attempt: 'x', limits: startLimits, log: quiet }), { code: 'LOGIN_ATTEMPT' });
});

test('the operator\'s address: direct TLS with the host verified, whatever the recorded address asks for', () => {
  const url = new URL(operatorUrl('postgresql://admin:pw@db.example.test:5432/archie?sslmode=require&sslrootcert=/x&host=/tmp&options=-c%20search_path%3Dapp'));
  assert.deepEqual([...url.searchParams], [['options', '-c search_path=app'], ['sslmode', 'verify-full'], ['sslnegotiation', 'direct']]);
  assert.equal(new URL(pgConnectionString(url.toString())).searchParams.get('sslmode'), 'verify-full');
  assert.equal(url.password, 'pw');
});

test('over a real socket: TLS from the first byte, and a certificate that is not trusted or for another host is refused', { timeout: 30_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'archie-tls-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // 127.0.0.2 is this machine too, but not one of the names that may go without TLS (packages/db/src/tls.js).
  const against = async (certifiedFor, trusted) => {
    const [key, cert] = ['key', 'crt'].map((end) => join(dir, `${certifiedFor}.${end}`));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', '/CN=stand-in',
      '-addext', `subjectAltName=IP:${certifiedFor}`, '-keyout', key, '-out', cert], { stdio: 'ignore' });
    const seen = [];
    const server = createServer({ key: await readFile(key), cert: await readFile(cert), ALPNProtocols: ['postgresql'] }, (socket) => {
      socket.on('error', () => {});
      socket.once('data', (bytes) => { seen.push({ alpn: socket.alpnProtocol, version: bytes.readInt32BE(4) }); socket.destroy(); });
    });
    server.on('tlsClientError', () => {});
    await new Promise((resolve) => { server.listen(0, '127.0.0.2', resolve); });
    const code = `import { createSwitchLogins } from ${JSON.stringify(new URL('../switch-logins.js', import.meta.url).href)};
      const operator = createSwitchLogins({ limits: { attempts: 1, connectTimeoutMs: 5000, workTimeoutMs: 5000, closeTimeoutMs: 500, waitMs: 0 } });
      await operator.inspect({ databaseUrl: 'postgresql://admin:pw@127.0.0.2:${server.address().port}/archie?sslmode=require' }).catch((error) => { console.log(error.code ?? 'closed'); });
      process.exit(0);`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { PATH: process.env.PATH, ...(trusted ? { NODE_EXTRA_CA_CERTS: cert } : {}) }, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    await new Promise((resolve) => { child.once('close', resolve); });
    await new Promise((resolve) => { server.close(resolve); });
    return { said: out.trim(), seen };
  };
  const good = await against('127.0.0.2', true);
  assert.deepEqual(good.seen, [{ alpn: 'postgresql', version: 196608 }], 'the login starts inside TLS, with no plain request before it');
  for (const [host, trusted, code] of [['127.0.0.2', false, 'DEPTH_ZERO_SELF_SIGNED_CERT'], ['127.0.0.3', true, 'ERR_TLS_CERT_ALTNAME_INVALID']]) {
    assert.deepEqual(await against(host, trusted), { said: code, seen: [] });
  }
});

test('while the operator holds the migration lock no start can migrate, and it never waits for a start that is migrating', real, async () => {
  const db = await openTestDb(); // nothing migrated yet
  const other = await openTestDb();
  try {
    const lock = await holdMigrations({ databaseUrl: testDb });
    await lock.held();
    await assert.rejects(holdMigrations({ databaseUrl: testDb }), { code: 'MIGRATING' });
    let migrated = false;
    const start = migrateUp(db).then((versions) => { migrated = true; return versions; });
    await new Promise((resolve) => { setTimeout(resolve, 500); });
    assert.equal(migrated, false);
    assert.equal((await other.query('SELECT to_regclass($1) IS NULL AS untouched', [`${db.schema}.schema_migrations`])).rows[0].untouched, true);
    await lock.release();
    assert.equal((await start).length, (await listMigrations()).length, 'the waiting start goes on');
    await assert.rejects(lock.held());
    // Lost with its session, and held() says so.
    const lost = await holdMigrations({ databaseUrl: testDb });
    await other.query("SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND classid = 0 AND objid = $1 AND granted", [MIGRATION_LOCK]);
    await assert.rejects(lost.held());
    await lost.release().catch(() => {});
  } finally { await db.close(); await other.close(); }
});

test('the rights look takes only the running start\'s three logins in the recorded database', real, async (t) => {
  const { db, databaseUrl, launch, operator, here } = await place(t);
  const urls = await launch();
  const startup = 'a'.repeat(32);
  const names = Object.fromEntries(Object.entries(urls).map(([service, url]) => [service, nameIn(url)]));
  const ask = (more = {}) => operator.rights({ databaseUrl, place: here, startup, digest: loginsDigest(startup, names), ...more });
  // Other tests' schemas share the group roles, so on this server the rights themselves may differ (their own test has a database to itself).
  const past = async (given) => { try { assert.deepEqual(await given, here); } catch (error) { assert.equal(error.code, 'RIGHTS_DIFFER'); } };
  await past(ask());
  await assert.rejects(ask({ startup: 'b'.repeat(32) }), { code: 'LOGINS_MISSING' }, 'another start');
  await assert.rejects(ask({ place: { ...here, system: '1' } }), { code: 'DATABASE_CHANGED' });
  await db.query(`ALTER ROLE "${names.web}" NOLOGIN`);
  await assert.rejects(ask(), { code: 'LOGINS_MISSING' });
  await launch(); // a restart: other logins
  await assert.rejects(ask(), { code: 'LOGINS_MISSING' });
  assert.equal(await operator.ownApps({ databaseUrl, place: here }), false);
  assert.deepEqual(await operator.applied({ databaseUrl, place: here }), (await listMigrations()).map((m) => m.version));
});
