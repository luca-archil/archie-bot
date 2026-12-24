// The start that goes by the list of people in the database: what its command may say, and what it does before any program runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createPeople, migrateUp, startPeople } from '@archie/db';
import { openTestDb } from '../../packages/db/test/helpers.js';
import { checkHealth } from '../health-check.js';
import { PEOPLE_LABEL, PEOPLE_VALUE } from '../image-label.js';
import { checkPeople, parsePeople, peopleDigest, peopleOnStart } from '../people-start.js';
import { retireLaunchLogins } from '../runtime-logins.js';
import { GATEWAY_ENV, forApp } from '../start.js';

const root = new URL('../..', import.meta.url);
const testDb = process.env.TEST_DATABASE_URL;
const [G1, G2, revision] = ['1'.repeat(64), '2'.repeat(64), 'a'.repeat(64)];
const SLACK = `people:${G1}:slack:UOWNER:T0000TEAM:A00000APP`;
const DISCORD = `people:${G1}:discord:12345::${'1'.repeat(18)}`;
const ENV = { SLACK_TEAM_ID: 'T0000TEAM', SLACK_APP_ID: 'A00000APP', DISCORD_APP_ID: '1'.repeat(18) };
const silent = { startPeople, log() {} };
const may = async (db, person) => { const [surface, externalUserId] = person.split(':'); return createPeople(db).allowed({ surface, externalUserId }); };

test('the part of the start command is taken whole or not at all, and only for the workspace and app this service has', () => {
  assert.deepEqual(checkPeople(SLACK, ENV), { generation: G1, owner: 'slack:UOWNER', workspaceId: 'T0000TEAM', app: 'A00000APP' });
  assert.deepEqual(checkPeople(DISCORD, ENV), { generation: G1, owner: 'discord:12345', workspaceId: '', app: '1'.repeat(18) });
  for (const wrong of [undefined, null, '', 'people:', `${SLACK}:x`, `${SLACK} `, `${SLACK}\n`, SLACK.replace(G1, 'g1'), SLACK.replace('UOWNER', 'uowner'), SLACK.replace('T0000TEAM', ''), DISCORD.replace('::', ':T0000TEAM:')]) {
    assert.equal(parsePeople(wrong), undefined, String(wrong));
    assert.throws(() => checkPeople(wrong, ENV), { code: 'PEOPLE_LAUNCH' }, String(wrong));
  }
  for (const [part, name] of [[SLACK, 'SLACK_TEAM_ID'], [SLACK, 'SLACK_APP_ID'], [DISCORD, 'DISCORD_APP_ID']]) {
    for (const value of [undefined, '', 'T0000OTHER']) assert.throws(() => checkPeople(part, { ...ENV, [name]: value }), { code: 'PEOPLE_LAUNCH' }, `${name}=${value}`);
  }
  assert.notEqual(peopleDigest(SLACK), peopleDigest(SLACK.replace('UOWNER', 'UOTHER')));
});

test('the first start has only the owner, held; a restored list is held again; and a start that says nothing of a list there is stops', async () => {
  const db = await openTestDb();
  try {
    await migrateUp(db);
    // The step before the switch-on: no list, and starts as before.
    await peopleOnStart(db, undefined, silent);
    assert.equal((await db.query('SELECT 1 FROM people_policy')).rows.length, 0);
    const lines = [];
    const say = { startPeople, log: (line) => lines.push(line) };
    await peopleOnStart(db, checkPeople(SLACK, ENV), say);
    assert.deepEqual([await may(db, 'slack:UOWNER'), await may(db, 'slack:UANN')], [true, false]);
    assert.match(lines.at(-1), /held/);
    await assert.rejects(peopleOnStart(db, undefined, silent), { code: 'PEOPLE_LAUNCH' });
    // Confirmed since, with somebody on it: the same start again changes nothing.
    await db.exec("UPDATE people_policy SET held = false; INSERT INTO people (person) VALUES ('slack:UANN')");
    await peopleOnStart(db, checkPeople(SLACK, ENV), say);
    assert.equal(await may(db, 'slack:UANN'), true);
    assert.doesNotMatch(lines.at(-1), /held/);
    for (const line of lines) assert.doesNotMatch(line, /UOWNER|UANN/, 'names nobody');
    // A start sent for another owner that arrives now, as one from before would.
    await assert.rejects(peopleOnStart(db, checkPeople(DISCORD, ENV), silent), { code: 'PEOPLE_OWNER' });
    assert.deepEqual([await may(db, 'slack:UOWNER'), await may(db, 'slack:UANN')], [true, true]);
    // The same rows brought back into another disk or database.
    await peopleOnStart(db, checkPeople(SLACK.replace(G1, G2), ENV), silent);
    assert.deepEqual([await may(db, 'slack:UOWNER'), await may(db, 'slack:UANN')], [true, false]);
  } finally { await db.close(); }
});

test('release.js takes the part only from an app\'s command, in its place, and stops on another before it does anything', async () => {
  const run = async (args, env = {}) => {
    const child = spawn(process.execPath, ['deploy/release.js', ...args], { cwd: root, env: { PATH: process.env.PATH, ARCHIE_SETTINGS: 'env', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
    const [code] = await once(child, 'close');
    assert.notEqual(code, 0, args.join(' '));
    return output;
  };
  const [attempt, keyless, secrets] = ['b'.repeat(32), `no-discord-key:${'c'.repeat(32)}`, `secrets:none:${'d'.repeat(32)}`];
  const shape = [['keeper', revision, SLACK], ['start', revision, SLACK, attempt], ['start', revision, keyless, SLACK], ['start', revision, SLACK, SLACK], ['start', revision, secrets, SLACK], ['start', SLACK]];
  const outputs = await Promise.all([
    ...shape.map((args) => run(args, ENV)),
    run(['start', revision, `${SLACK}x!`], ENV), run(['start', revision, SLACK]), run(['start', revision, attempt, SLACK, secrets, keyless], { ...ENV, SLACK_APP_ID: 'A0000APP2', PORT: '0' }),
  ]);
  for (const output of outputs.slice(0, shape.length)) assert.match(output, /Invalid release command/);
  for (const output of outputs.slice(shape.length)) assert.match(output, /stopped before serving \(PEOPLE_LAUNCH\)/);
});

test('every program is told where the list is, and the image says that it knows the list', async () => {
  assert.ok(GATEWAY_ENV.includes('ARCHIE_PEOPLE_LIST'));
  for (const name of ['gateway', 'web', 'worker']) for (const separate of [false, true]) assert.equal(forApp(name, { ARCHIE_PEOPLE_LIST: 'database' }, [], separate).ARCHIE_PEOPLE_LIST, 'database', name);
  assert.ok((await readFile(new URL('Dockerfile', root), 'utf8')).split('\n').includes(`LABEL ${PEOPLE_LABEL}=${PEOPLE_VALUE}`));
});

test('the operator believes only a start that says it goes by this very list', async () => {
  let now = 0;
  const ask = (headers, more = { people: SLACK }) => checkHealth('https://app.example', 'build-1', { windowMs: 5000, now: () => now, sleep: async (ms) => { now += ms; },
    fetchHealth: async () => new Response(JSON.stringify({ ok: true }), { headers: { 'x-archie-release': 'build-1', ...headers } }), ...more });
  assert.equal(await ask({ 'x-archie-people': peopleDigest(SLACK) }), true);
  for (const headers of [{}, { 'x-archie-people': peopleDigest(DISCORD) }, { 'x-archie-people': SLACK }]) assert.equal(await ask(headers), false, JSON.stringify(headers));
  // The word on the Discord key is heard before the programs are up, so before a start can say anything of the list.
  let heard = 0;
  const keyless = 'd'.repeat(32);
  assert.equal(await ask({ 'x-archie-launch': keyless, 'x-archie-discord-key': 'absent' }, { people: SLACK, keyless, heard: async () => { heard += 1; } }), false);
  assert.ok(heard > 0);
});

const freePort = async () => {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  return port;
};

test('a whole start by the list: it says so once it serves, whatever the environment lists; the next one without the part stops', { skip: !testDb && 'needs TEST_DATABASE_URL', timeout: 60_000 }, async (t) => {
  const db = await openTestDb();
  const database = new URL(testDb);
  database.searchParams.set('options', `-c search_path=${db.schema}`);
  database.password ||= 'made-up-admin';
  t.after(() => retireLaunchLogins({ adminUrl: database.href, log() {} }).finally(() => db.close()));
  const disk = await mkdtemp(join(tmpdir(), 'archie-people-'));
  t.after(() => rm(disk, { recursive: true, force: true }));
  const port = await freePort();
  const launch = (...more) => {
    const child = spawn(process.execPath, ['deploy/release.js', 'start', revision, ...more], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, ARCHIE_SETTINGS: 'env', ...ENV, SLACK_SIGNING_SECRET: 'made-up', SLACK_BOT_TOKEN: 'made-up', DISCORD_APP_ID: '', ARCHIE_ALLOWED_PEOPLE: 'slack:UOLD',
        PORT: String(port), DATABASE_URL: database.href, ARCHIE_VAULT_FILE: join(disk, 'keys.json') } });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output = (output + chunk).slice(-4000); });
    t.after(() => child.kill('SIGKILL'));
    return { child, done: once(child, 'exit'), output: () => output.replaceAll(database.href, '[test database]') };
  };
  const first = launch(SLACK);
  let answer;
  for (const until = Date.now() + 40_000; !answer && Date.now() < until; await delay(200)) {
    const got = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2000) }).catch(() => null);
    if (got?.ok) answer = got;
  }
  assert.ok(answer, first.output());
  assert.equal(answer.headers.get('x-archie-people'), peopleDigest(SLACK));
  assert.deepEqual((await db.query('SELECT owner, held, generation FROM people_policy')).rows, [{ owner: 'slack:UOWNER', held: true, generation: G1 }]);
  assert.equal((await db.query('SELECT 1 FROM people')).rows.length, 0, 'nobody is copied from the environment');
  first.child.kill('SIGTERM');
  await first.done;
  const plain = launch();
  assert.notEqual((await plain.done)[0], 0);
  assert.match(plain.output(), /PEOPLE_LAUNCH/);
  assert.doesNotMatch(plain.output(), /attempt 1 of/, 'another try finds the same');
});
