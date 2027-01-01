import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { keepStartLines } from '../disk-log.js';
import { MIGRATION_LIMITS, migrateOnStart, serviceMark } from '../migrate-on-start.js';
import { forApp } from '../start.js';

const URL_WITH_SECRET = 'postgresql://archie:stand-in-secret@db.example.com:443/postgres?sslmode=verify-full';

function stand({ failures = 0, error = Object.assign(new Error(`connect failed for ${URL_WITH_SECRET}`), { code: 'ECONNRESET' }) } = {}) {
  const events = [];
  const lines = [];
  const limits = [];
  let tries = 0;
  return {
    events, lines, limits,
    options: {
      databaseUrl: URL_WITH_SECRET, waitMs: 7, log: (line) => lines.push(line),
      sleep: async (ms) => { events.push(`wait:${ms}`); },
      async connect(url, { connectTimeoutMs, statementTimeoutMs }) {
        events.push(`connect:${connectTimeoutMs}`);
        limits.push(statementTimeoutMs);
        assert.equal(url, URL_WITH_SECRET);
        if (tries++ < failures) throw error;
        return { close: async () => { events.push('close'); } };
      },
      async migrateUp() { events.push('migrate'); return ['0001', '0002']; },
    },
  };
}

test('a reachable database is migrated once and the connection closed', async () => {
  const s = stand();
  assert.deepEqual(await migrateOnStart(s.options), ['0001', '0002']);
  assert.deepEqual(s.events, ['connect:60000', 'migrate', 'close']);
  assert.deepEqual(s.lines, ['start: database schema up to date, applied 0001, 0002']);
});

test('the migrations are told which service they run in, again on each connection, and only when it has an address', async () => {
  const s = stand();
  const said = [];
  const { connect } = s.options;
  s.options.connect = async (...args) => ({ ...await connect(...args), query: async (sql, params) => { s.events.push('say'); said.push([sql, params]); } });
  let first = true;
  const { migrateUp } = s.options;
  s.options.migrateUp = async (db) => { if (first) { first = false; throw new Error('broke'); } return migrateUp(db); };
  await migrateOnStart({ ...s.options, address: 'https://archie.example.com' });
  assert.deepEqual(s.events, ['connect:60000', 'say', 'close', 'wait:7', 'connect:60000', 'say', 'migrate', 'close']);
  assert.deepEqual(said[1], ["SELECT set_config('archie.service', $1, false)", [serviceMark('https://archie.example.com')]]);
  assert.ok(!s.lines.join().includes('example.com'));
  await migrateOnStart(s.options);
  assert.equal(said.length, 2);
});

test('what was applied fits the day log however many there are, and a gap still shows', async () => {
  const s = stand();
  const all = Array.from({ length: 400 }, (_, i) => String(i + 16).padStart(4, '0')).filter((id) => id !== '0093');
  s.options.migrateUp = async () => all;
  assert.deepEqual(await migrateOnStart(s.options), all);
  assert.deepEqual(s.lines, ['start: database schema up to date, applied 0016 to 0092, 0094 to 0415']);
  const saved = [];
  await keepStartLines(Readable.from([`${s.lines[0]}\n`]), { log: (line) => saved.push(line), other: () => assert.fail('left out') });
  assert.deepEqual(saved, s.lines);
});

test('a paused database that drops the first connections is waited for, then migrated', async () => {
  const s = stand({ failures: 2 });
  await migrateOnStart(s.options);
  assert.deepEqual(s.events, ['connect:60000', 'wait:7', 'connect:60000', 'wait:7', 'connect:60000', 'migrate', 'close']);
  assert.ok(s.lines.every((line) => !line.includes('stand-in-secret') && !line.includes('db.example.com')), s.lines.join('\n'));
});

test('a migration that fails midway is retried on a new connection and the old one is closed', async () => {
  const s = stand();
  let first = true;
  s.options.migrateUp = async () => { s.events.push('migrate'); if (first) { first = false; throw Object.assign(new Error('Connection terminated'), { code: undefined }); } return []; };
  await migrateOnStart(s.options);
  assert.deepEqual(s.events, ['connect:60000', 'migrate', 'close', 'wait:7', 'connect:60000', 'migrate', 'close']);
});

test('after the last attempt it throws without the connection string, so the host restarts the service', async () => {
  const s = stand({ failures: 10 });
  const error = await migrateOnStart({ ...s.options, attempts: 3 }).catch((e) => e);
  assert.match(error.message, /failed after 3 attempts \(ECONNRESET\)/);
  assert.doesNotMatch(`${error.message}\n${s.lines.join('\n')}`, /stand-in-secret|db\.example\.com/);
  assert.equal(s.events.filter((e) => e.startsWith('connect')).length, 3);
});

test('no database address is refused before any connection', async () => {
  const s = stand();
  await assert.rejects(migrateOnStart({ ...s.options, databaseUrl: '' }), /DATABASE_URL is required/);
  assert.deepEqual(s.events, []);
});

test('the release start command migrates before it starts archie', async () => {
  const source = await readFile(new URL('../release.js', import.meta.url), 'utf8');
  const migrate = source.indexOf('await migrateOnStart(');
  assert.ok(migrate > 0 && migrate < source.indexOf("import('./start.js')"));
  assert.ok(source.indexOf("entry === 'start'") < migrate);
  // The step runs on its own with what the worker gets, its address with that.
  assert.equal(forApp('worker', { ARCHIE_WEB_URL: 'https://archie.example.com' }, [], true).ARCHIE_WEB_URL, 'https://archie.example.com');
  assert.match(source.slice(migrate, migrate + 200), /address: process\.env\.ARCHIE_WEB_URL/);
});

test('a connect timeout without a code is logged as a timeout, without its message', async () => {
  const s = stand({ failures: 1, error: new Error(`Connection terminated due to connection timeout (${URL_WITH_SECRET})`) });
  await migrateOnStart(s.options);
  assert.match(s.lines[0], /attempt 1 of 3 failed \(timeout\)/);
  assert.ok(!s.lines.join('\n').includes('stand-in-secret'));
});

test('a connection that breaks during the migration is given up and retried, not left to crash the process', async () => {
  const s = stand();
  let first = true;
  s.options.connect = async () => {
    s.events.push('connect');
    if (!first) return { close: async () => { s.events.push('close'); } };
    first = false;
    let fail;
    const lost = new Promise((_, reject) => { fail = reject; });
    lost.catch(() => {});
    setImmediate(() => fail(Object.assign(new Error(`read ECONNRESET ${URL_WITH_SECRET}`), { code: 'ECONNRESET' })));
    return { lost, close: async () => { s.events.push('close'); } };
  };
  s.options.migrateUp = (db) => db.lost ? new Promise(() => {}) : Promise.resolve([]); // the first one never settles
  await migrateOnStart(s.options);
  assert.deepEqual(s.events, ['connect', 'close', 'wait:7', 'connect', 'close']);
  assert.match(s.lines[0], /failed \(ECONNRESET\)/);
});

test('a migration stuck on the lock or a statement is stopped at its limit and its connection closed', async () => {
  const s = stand();
  let tries = 0;
  s.options.migrateUp = () => (++tries === 1 ? new Promise(() => {}) : Promise.resolve(['0001']));
  assert.deepEqual(await migrateOnStart({ ...s.options, connectTimeoutMs: 10, migrateTimeoutMs: 20 }), ['0001']);
  assert.deepEqual(s.events, ['connect:10', 'close', 'wait:7', 'connect:10', 'close']);
  assert.match(s.lines[0], /failed \(TIMEOUT\)/);
});

test('a connect that never answers is stopped, and a connection that opens late is closed', async () => {
  const s = stand();
  let late;
  s.options.connect = () => new Promise((resolve) => { late = resolve; });
  const error = await migrateOnStart({ ...s.options, attempts: 1, connectTimeoutMs: 10, migrateTimeoutMs: 10 }).catch((e) => e);
  assert.match(error.message, /failed after 1 attempts \(TIMEOUT\)/);
  late({ close: async () => { s.events.push('late close'); } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(s.events, ['late close']);
});

test('a close that hangs does not hold the start past its limit', async () => {
  const s = stand();
  s.options.connect = async () => ({ close: () => new Promise(() => {}) });
  assert.deepEqual(await migrateOnStart({ ...s.options, closeTimeoutMs: 10 }), ['0001', '0002']);
});

test('only a well-formed error code or a known error name is ever printed', async () => {
  for (const [error, shown] of [
    [Object.assign(new Error('x'), { code: `bad ${URL_WITH_SECRET}` }), 'Error'],
    [Object.assign(new Error('x'), { name: 'stand-in-secret' }), 'Error'],
    [Object.assign(new Error('x'), { code: '57P01' }), '57P01'],
    [Object.assign(new Error('x'), { code: 'STANDINSECRET' }), 'Error'], // shaped like a code, but not a known one
    [Object.assign(new Error('x'), { code: 'ABCDE' }), 'Error'],
    [new TypeError('x'), 'TypeError'],
  ]) {
    const s = stand({ failures: 1, error });
    await migrateOnStart(s.options);
    assert.match(s.lines[0], new RegExp(`failed \\(${shown}\\)$`));
    assert.doesNotMatch(s.lines.join('\n'), /stand-in-secret|STANDINSECRET/);
  }
});

test('every migration connection asks the server to stop statements, lock waits and open transactions at the migration limit', async () => {
  const s = stand({ failures: 1 });
  await migrateOnStart(s.options);
  assert.deepEqual(s.limits, [MIGRATION_LIMITS.migrateTimeoutMs, MIGRATION_LIMITS.migrateTimeoutMs]);
  const t = stand();
  await migrateOnStart({ ...t.options, migrateTimeoutMs: 1234 });
  assert.deepEqual(t.limits, [1234]);
});
