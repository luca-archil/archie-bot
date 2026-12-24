import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { migrateUp } from '@archie/db';
import { openTestDb } from '../../packages/db/test/helpers.js';
import { checkLogins, loginsOnStart, retireLaunchLogins } from '../runtime-logins.js';
import { createSwitchLogins } from '../switch-logins.js';
import { readSecretsState } from '../health-check.js';
import { addSecret, fingerprintOf, secretsFileName, secretsKeyOf, secretsUse } from '../secrets-file.js';

async function localPort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  return port;
}

const revision = 'a'.repeat(64);
const testDb = process.env.TEST_DATABASE_URL;
const origin = (port) => `http://127.0.0.1:${port}`;

test('the integrated release boot command serves Archie and its keeper on loopback', { skip: !testDb, timeout: 45_000 }, async (t) => {
  const db = await openTestDb();
  await migrateUp(db);
  const database = new URL(testDb);
  database.searchParams.set('options', `-c search_path=${db.schema}`);
  database.password ||= 'made-up-admin'; // a server that asks for none takes any
  t.after(() => retireLaunchLogins({ adminUrl: database.href, log() {} }).finally(() => db.close()));
  // The start entry backs up to the data disk before it migrates: ARCHIE_VAULT_FILE names it, as on Archil.
  const dataDisk = await mkdtemp(join(tmpdir(), 'archie-data-'));
  t.after(() => rm(dataDisk, { recursive: true, force: true }));
  const appPort = await localPort();
  const keeperPort = await localPort();
  const started = [];
  t.after(async () => {
    for (const { child } of started) child.kill('SIGTERM');
    await Promise.race([Promise.all(started.map(({ done }) => done)), delay(3000)]);
    for (const { child } of started) child.kill('SIGKILL');
  });

  function launch(entry, env, ...more) {
    const child = spawn(process.execPath, ['deploy/release.js', entry, revision, ...more], {
      cwd: new URL('../..', import.meta.url),
      env: { PATH: process.env.PATH, ARCHIE_SETTINGS: 'env', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output = (output + chunk).slice(-3000); });
    started.push({ child, done: once(child, 'exit'), output: () => output.replaceAll(database.href, '[test database]') });
  }
  // A chat service that is set up, with made-up values, so that the gateway uses the database as well.
  const slack = { SLACK_APP_ID: 'A0TEST', SLACK_TEAM_ID: 'T0TEST', SLACK_SIGNING_SECRET: 'made-up', SLACK_BOT_TOKEN: 'made-up' };
  const appEnv = { ...slack, SOME_COPY: `x${decodeURIComponent(database.password)}x`, PORT: String(appPort), DATABASE_URL: database.href, ARCHIE_KEEPER_URL: origin(keeperPort), ARCHIE_VAULT_FILE: join(dataDisk, 'keys.json'), ARCHIE_LOG_DIR: join(dataDisk, 'logs') };
  await mkdir(join(dataDisk, 'logs'));
  const attempt = randomBytes(16).toString('hex'); // as the operator starts it for a first switch (archil.js)
  const keyless = randomBytes(16).toString('hex'); // and for an image step that must have no Discord key
  // One secret was changed after the environment was typed (secrets-file.js): the file's value takes the old one's place.
  const vaultKey = randomBytes(32).toString('base64');
  const changed = addSecret(null, secretsKeyOf(vaultKey), 'SLACK_SIGNING_SECRET', 'changed-later');
  await writeFile(join(dataDisk, secretsFileName(fingerprintOf(changed))), changed);
  const use = secretsUse(fingerprintOf(changed));
  launch('start', { ...appEnv, ARCHIE_VAULT_KEY: vaultKey }, attempt, `secrets:${use}`, `no-discord-key:${keyless}`);
  launch('keeper', { PORT: String(keeperPort), ARCHIE_HEALTH_URL: origin(appPort) });

  const readyBy = performance.now() + 25_000;
  const statuses = new Set();
  for (const port of [appPort, keeperPort]) {
    let healthy = false;
    while (!healthy && performance.now() < readyBy) {
      try {
        const response = await fetch(`${origin(port)}/healthz`, { signal: AbortSignal.timeout(700) });
        const data = await response.json();
        if (port === appPort) {
          // From its first answer on, long before it is healthy: a failed update may start the image before only with that (archil.js fallBack).
          assert.deepEqual(['x-archie-launch', 'x-archie-discord-key'].map((name) => response.headers.get(name)), [keyless, 'absent']);
          statuses.add(response.status);
        }
        healthy = response.ok && response.headers.get('x-archie-release') === revision && data.ok === true;
      } catch (error) { if (error.code === 'ERR_ASSERTION') throw error; /* wait for both public entry points to listen */ }
      if (!healthy) await delay(100);
    }
    const logs = started.map(({ output }) => output()).join('\n');
    assert.ok(healthy, `release was unhealthy on loopback port ${port}\n${logs}`);
  }
  assert.deepEqual([...statuses], [503, 200]);
  assert.deepEqual(await readSecretsState(origin(appPort), revision), { key: secretsKeyOf(vaultKey), use });
  assert.equal((await fetch(`${origin(appPort)}/healthz`)).headers.get('x-archie-secrets-key'), null);
  // The operator sees the same, over its own connection, once web is made to read the database as the operator does it (archil.js).
  const operator = createSwitchLogins();
  const place = await operator.inspect({ databaseUrl: database.href, attempt });
  let answer;
  const wake = async () => { answer = (await fetch(`${origin(appPort)}/avatar/${'0'.repeat(32)}.png`)).status; };
  const { sessions } = await operator.confirm({ databaseUrl: database.href, place, attempt, wake });
  assert.equal(answer, 404);
  assert.ok(sessions.web >= 1 && sessions.worker >= 1 && sessions.gateway >= 1, JSON.stringify(sessions));
  // Each program is signed in with its own login of this launch, and with nothing else.
  const { rows } = await db.query(`SELECT DISTINCT a.usename FROM pg_stat_activity a JOIN pg_roles r ON r.rolname = a.usename
    WHERE strpos(shobj_description(r.oid, 'pg_authid'), $1) > 0 ORDER BY 1`, [` ${db.schema} `]);
  assert.deepEqual(rows.map((r) => r.usename.replace(/_[0-9a-f]{16}$/, '')), ['archie_gateway', 'archie_web', 'archie_worker']);
  if (process.platform === 'linux') {
    // What each program was started with: its own login and not the admin's address.
    const launcher = started[0].child.pid;
    const children = (await readFile(`/proc/${launcher}/task/${launcher}/children`, 'utf8')).trim().split(' ');
    assert.equal(children.length, 3);
    const seen = await Promise.all(children.map(async (pid) => (await readFile(`/proc/${pid}/environ`, 'utf8')).split('\0')));
    const names = seen.map((env) => env.find((e) => e.startsWith('ARCHIE_RUNTIME_LOGIN='))?.split('=')[1]);
    assert.deepEqual(names.sort(), rows.map((r) => r.usename));
    for (const env of seen) assert.ok(!env.some((e) => e.includes(database.href)), 'the admin address reached a program');
    assert.deepEqual([...new Set(seen.flatMap((env) => env.filter((e) => e.startsWith('SLACK_SIGNING_SECRET='))))], ['SLACK_SIGNING_SECRET=changed-later']);
    for (const env of seen) assert.ok(!env.some((e) => e.startsWith('SOME_COPY=')), 'a copy of the admin password reached a program');
  }
  for (const { child } of started) child.kill('SIGTERM');
  assert.deepEqual(await Promise.all(started.map(({ done }) => done)), [[0, null], [0, null]]);
  // The operator gives that switch up: the same command, started late, serves nothing and makes no login.
  assert.deepEqual(await operator.end({ databaseUrl: database.href, place, attempt }), { ended: 3 });
  launch('start', appEnv, attempt);
  const late = started.at(-1);
  assert.notEqual((await late.done)[0], 0);
  assert.match(late.output(), /LOGIN_FENCED/);
  assert.equal((await db.query("SELECT 1 FROM pg_roles WHERE strpos(shobj_description(oid, 'pg_authid'), $1) > 0", [` ${db.schema} `])).rows.length, 0);
  await db.query(`DROP ROLE archie_fence_${attempt}`);
});

test('the start command takes one attempt id for an app, and nothing else after the release', async () => {
  for (const args of [['start', revision, 'x'], ['start', revision, 'A'.repeat(32)], ['start', revision, 'a'.repeat(32), 'b'], ['start', revision, `no-discord-key:${'a'.repeat(32)}`, 'a'.repeat(32)], ['start', revision, 'no-discord-key:'],
    ['start', revision, `secrets:${'b'.repeat(64)}`], ['start', revision, `secrets:x:${'c'.repeat(32)}`], ['start', revision, `secrets:${'b'.repeat(64)}:${'c'.repeat(32)}`, 'a'.repeat(32)], ['start', revision, `no-discord-key:${'a'.repeat(32)}`, `secrets:${'b'.repeat(64)}:${'c'.repeat(32)}`], ['keeper', revision, `secrets:${'b'.repeat(64)}:${'c'.repeat(32)}`],
    ['keeper', revision, `no-discord-key:${'a'.repeat(32)}`], ['keeper', revision, 'a'.repeat(32)]]) {
    const child = spawn(process.execPath, ['deploy/release.js', ...args], { cwd: new URL('../..', import.meta.url), env: { PATH: process.env.PATH, ARCHIE_SETTINGS: 'env' }, stdio: 'ignore' });
    assert.notEqual((await once(child, 'exit'))[0], 0, args.join(' '));
  }
});

// With separate users the backup, the migrations and the logins run in a child of the launcher, as the worker's user.
test('the step that runs for the launcher hands the logins over its channel and prints none of them', { skip: !testDb, timeout: 45_000 }, async (t) => {
  const db = await openTestDb();
  const database = new URL(testDb);
  database.searchParams.set('options', `-c search_path=${db.schema}`);
  t.after(() => retireLaunchLogins({ adminUrl: database.href, log() {} }).finally(() => db.close()));
  const dataDisk = await mkdtemp(join(tmpdir(), 'archie-data-'));
  t.after(() => rm(dataDisk, { recursive: true, force: true }));
  const child = fork('deploy/release.js', [], {
    cwd: new URL('../..', import.meta.url), stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { PATH: process.env.PATH, ARCHIE_RELEASE_PREP: `start ${revision} ${'c'.repeat(32)}`, DATABASE_URL: database.href, ARCHIE_VAULT_FILE: join(dataDisk, 'keys.json'), ARCHIE_LOG_DIR: join(dataDisk, 'logs') },
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
  const messages = [];
  child.on('message', (m) => messages.push(m));
  const [[code]] = await Promise.all([once(child, 'close'), once(child, 'disconnect')]);
  assert.equal(code, 0, output.replaceAll(database.href, '[test database]'));
  assert.equal(messages.length, 1);
  const logins = checkLogins(messages[0].logins, database.href);
  for (const entry of await readdir(dataDisk, { recursive: true, withFileTypes: true })) if (entry.isFile()) output += await readFile(join(entry.parentPath, entry.name), 'utf8');
  assert.match(output, /start: each program has its own database login/);
  assert.equal((await db.query("SELECT 1 FROM pg_roles WHERE shobj_description(oid, 'pg_authid') LIKE $1", [`% ${db.schema} % serving ${'c'.repeat(32)}`])).rows.length, 3);
  for (const url of Object.values(logins)) assert.ok(!output.includes(new URL(url).password), 'a password was printed or kept');
});

test('in production, a start whose admin login the programs could read stops before it changes the database', { skip: !testDb || process.platform !== 'linux', timeout: 45_000 }, async (t) => {
  const db = await openTestDb();
  await migrateUp(db);
  const database = new URL(testDb);
  database.searchParams.set('options', `-c search_path=${db.schema}`);
  // An admin of its own: the test server's password can be a word that is in every path printed.
  const admin = `archie_test_admin_${randomBytes(6).toString('hex')}`;
  const password = randomBytes(16).toString('hex');
  await db.query(`CREATE ROLE ${admin} SUPERUSER LOGIN PASSWORD '${password}'`);
  const own = new URL(database);
  own.username = admin;
  own.password = password;
  const dataDisk = await mkdtemp(join(tmpdir(), 'archie-data-'));
  t.after(() => retireLaunchLogins({ adminUrl: database.href, log() {} }));
  t.after(() => db.query(`DROP ROLE ${admin}`).finally(() => db.close()));
  t.after(() => rm(dataDisk, { recursive: true, force: true }));
  const names = Object.values(await loginsOnStart({ adminUrl: database.href, log() {} })).map((url) => new URL(url).username).sort();
  // Started without root to give up, so the system shows its environment to its own user.
  const child = spawn(process.execPath, ['deploy/release.js', 'start', revision], {
    cwd: new URL('../..', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, NODE_ENV: 'production', ARCHIE_SETTINGS: 'env', DATABASE_URL: own.href, ARCHIE_VAULT_FILE: join(dataDisk, 'keys.json') },
  });
  t.after(() => child.kill('SIGKILL'));
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
  const [code] = await once(child, 'close');
  assert.notEqual(code, 0);
  assert.match(output, /stopped before serving \(ADMIN_LOGIN_OPEN\)/);
  assert.ok(!output.includes(password), 'the password was printed');
  const { rows } = await db.query('SELECT rolname FROM pg_roles WHERE rolcanlogin AND strpos(shobj_description(oid, \'pg_authid\'), $1) > 0 ORDER BY 1', [` ${db.schema} `]);
  assert.deepEqual(rows.map((r) => r.rolname), names, 'the logins of the launch before were touched');
});

test('an image step that finds a Discord key, even an empty one, stops before the database, the data disk or any program', { skip: !testDb, timeout: 45_000 }, async (t) => {
  const db = await openTestDb();
  t.after(() => db.close());
  const database = new URL(testDb);
  database.searchParams.set('options', `-c search_path=${db.schema}`);
  const launch = 'd'.repeat(32);
  const secret = randomBytes(32).toString('base64');
  for (const key of [secret, '']) {
    const dataDisk = await mkdtemp(join(tmpdir(), 'archie-data-'));
    t.after(() => rm(dataDisk, { recursive: true, force: true }));
    const port = await localPort();
    await mkdir(join(dataDisk, 'logs'));
    const child = spawn(process.execPath, ['deploy/release.js', 'start', revision, `no-discord-key:${launch}`], {
      cwd: new URL('../..', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, ARCHIE_SETTINGS: 'env', PORT: String(port), DATABASE_URL: database.href, ARCHIE_VAULT_FILE: join(dataDisk, 'keys.json'), ARCHIE_LOG_DIR: join(dataDisk, 'logs'), ARCHIE_DISCORD_KEY: key },
    });
    t.after(() => child.kill('SIGKILL'));
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
    let answered = false;
    const ask = setInterval(() => fetch(origin(port), { signal: AbortSignal.timeout(500) }).then(() => { answered = true; }, () => {}), 50);
    const [code] = await once(child, 'close');
    clearInterval(ask);
    assert.notEqual(code, 0);
    assert.equal(answered, false, 'it served');
    assert.ok(!output.includes(secret), 'the key was printed');
    assert.doesNotMatch(output, /starting|backup|migrat|login/);
    assert.deepEqual(await readdir(dataDisk), ['logs']);
    const [day, ...more] = await readdir(join(dataDisk, 'logs'));
    assert.deepEqual(more, []);
    assert.match(await readFile(join(dataDisk, 'logs', day), 'utf8'), new RegExp(`^\\S+Z start: stopped before serving \\(DISCORD_KEY_PRESENT ${launch}\\)\\n$`));
    assert.equal((await db.query('SELECT 1 FROM information_schema.tables WHERE table_schema = $1', [db.schema])).rows.length, 0, 'it migrated');
  }
});

test('a start whose secrets file is missing, changed or sealed for another vault key stops before the database and says only that', { timeout: 45_000 }, async (t) => {
  const vaultKey = randomBytes(32).toString('base64');
  const good = addSecret(null, secretsKeyOf(vaultKey), 'SLACK_BOT_TOKEN', 'changed-later');
  const other = addSecret(null, secretsKeyOf(randomBytes(32).toString('base64')), 'SLACK_BOT_TOKEN', 'changed-later');
  await Promise.all([[good, null], [good, Buffer.from('{}')], [other, other]].map(async ([named, found]) => {
    const dataDisk = await mkdtemp(join(tmpdir(), 'archie-data-'));
    t.after(() => rm(dataDisk, { recursive: true, force: true }));
    await mkdir(join(dataDisk, 'logs'));
    if (found) await writeFile(join(dataDisk, secretsFileName(fingerprintOf(named))), found);
    const child = spawn(process.execPath, ['deploy/release.js', 'start', revision, `secrets:${secretsUse(fingerprintOf(named))}`], {
      cwd: new URL('../..', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, ARCHIE_SETTINGS: 'env', PORT: String(await localPort()), DATABASE_URL: 'postgres://nobody@127.0.0.1:1/none', ARCHIE_VAULT_KEY: vaultKey, ARCHIE_VAULT_FILE: join(dataDisk, 'keys.json'), ARCHIE_LOG_DIR: join(dataDisk, 'logs') },
    });
    t.after(() => child.kill('SIGKILL'));
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
    assert.notEqual((await once(child, 'close'))[0], 0);
    assert.match(output, /start: stopped before serving \(SECRETS_FILE\)/);
    assert.doesNotMatch(output, /changed-later|starting|migrat/);
    const [day] = await readdir(join(dataDisk, 'logs'));
    assert.match(await readFile(join(dataDisk, 'logs', day), 'utf8'), /^\S+Z start: stopped before serving \(SECRETS_FILE\)\n$/);
  }));
});
