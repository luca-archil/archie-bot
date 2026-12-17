import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { migrateOnStart } from '../migrate-on-start.js';

const URL_WITH_SECRET = 'postgresql://archie:stand-in-secret@db.example.com:443/postgres?sslmode=verify-full';

function stand({ failures = 0, error = Object.assign(new Error(`connect failed for ${URL_WITH_SECRET}`), { code: 'ECONNRESET' }) } = {}) {
  const events = [];
  const lines = [];
  let tries = 0;
  return {
    events, lines,
    options: {
      databaseUrl: URL_WITH_SECRET, waitMs: 7, log: (line) => lines.push(line),
      sleep: async (ms) => { events.push(`wait:${ms}`); },
      async connect(url, { connectTimeoutMs }) {
        events.push(`connect:${connectTimeoutMs}`);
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
});

test('a connect timeout without a code is logged as a timeout, without its message', async () => {
  const s = stand({ failures: 1, error: new Error(`Connection terminated due to connection timeout (${URL_WITH_SECRET})`) });
  await migrateOnStart(s.options);
  assert.match(s.lines[0], /attempt 1 of 4 failed \(timeout\)/);
  assert.ok(!s.lines.join('\n').includes('stand-in-secret'));
});
