import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Socket, createServer } from 'node:net';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { connect, connectRuntime, dbError } from '@archie/db';

function message(type, payload) {
  const prefix = Buffer.alloc(5);
  prefix[0] = type.charCodeAt(0);
  prefix.writeInt32BE(4 + payload.length, 1);
  return Buffer.concat([prefix, payload]);
}

async function standIn(t) {
  const sockets = new Set();
  const statements = [];
  const sessions = [];
  let queryHook;
  let accepts = 0;
  let online = true;
  let startupHook;
  let failAtReady = false;
  let loginCheck; // answers the extended-protocol login check
  const ready = message('Z', Buffer.from('I'));
  // One boolean column named ok.
  const okColumn = message('T', Buffer.concat([Buffer.from('\0\x01ok\0'), Buffer.alloc(6), Buffer.from([0, 0, 0, 16, 0, 1, 255, 255, 255, 255, 0, 0])]));
  const server = createServer((socket) => {
    const session = ++accepts;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    if (!online) return socket.destroy();
    // The startup packet and each subsequent message have their own length.
    let startup = true;
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const offset = startup ? 0 : 1;
        if (buffer.length < offset + 4) return;
        const end = offset + buffer.readInt32BE(offset);
        if (buffer.length < end) return;
        const type = buffer[0];
        const body = buffer.subarray(offset + 4, end);
        buffer = buffer.subarray(end);
        if (startup) {
          startup = false;
          const greet = () => socket.write(Buffer.concat([
            message('R', Buffer.alloc(4)), ready,
            ...(failAtReady ? [message('E', Buffer.from('SFATAL\0C57P01\0Mserver shut down\0\0'))] : []),
          ]));
          if (startupHook) startupHook(greet);
          else greet();
        } else if (type === 'Q'.charCodeAt(0)) {
          const sql = body.toString('utf8', 0, body.length - 1);
          statements.push(sql);
          sessions.push([session, sql]);
          const finish = () => socket.write(Buffer.concat([message('C', Buffer.from('SELECT 1\0')), ready]));
          if (sql === 'drop during query') socket.destroy();
          else if (sql === 'duplicate') socket.write(Buffer.concat([message('E', Buffer.from('SERROR\0C23505\0Mduplicate value\0\0')), ready]));
          else if (sql === 'hold') queryHook(finish);
          else if (sql !== 'stop responding') finish();
        } else if (type === 'S'.charCodeAt(0)) {
          loginCheck((ok) => socket.write(Buffer.concat([message('1', Buffer.alloc(0)), message('2', Buffer.alloc(0)), okColumn,
            message('D', Buffer.from(`\0\x01\0\0\0\x01${ok ? 't' : 'f'}`)), message('C', Buffer.from('SELECT 1\0')), ready])), socket);
        } else if (type === 'X'.charCodeAt(0)) socket.end();
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    return new Promise((resolve) => server.close(resolve));
  });
  return {
    url: `postgres://test@127.0.0.1:${server.address().port}/test`,
    statements,
    sessions,
    holdQuery: () => new Promise((resolve) => { queryHook = resolve; }),
    accepts: () => accepts,
    onLoginCheck: (fn) => { loginCheck = fn; },
    online: (value) => { online = value; },
    failAtReady: () => { failAtReady = true; },
    holdStartup: () => new Promise((resolve) => { startupHook = resolve; }),
    drop: async () => {
      await Promise.all([...sockets].map((socket) => {
        const closed = once(socket, 'close');
        socket.destroy();
        return closed;
      }));
    },
  };
}

async function retryQuery(db, sql = 'SELECT 1') {
  for (let retries = 0; retries < 100; retries++) {
    try { return await db.query(sql); } catch (err) {
      if (err.message !== 'Database reconnect is backed off') throw err;
      await delay(25);
    }
  }
  assert.fail('the database did not reconnect');
}

test('the service survives an idle drop, backs off, and shares the next connection', async (t) => {
  const fake = await standIn(t);
  const db = await connectRuntime(fake.url, { max: 1 });
  t.after(() => db.close());
  assert.equal((await db.query('SELECT 1')).rowCount, 1);
  await fake.drop();
  await assert.rejects(db.query('SELECT 1'));
  fake.online(false);
  await assert.rejects(retryQuery(db), /terminated|reset/i);
  assert.equal(fake.accepts(), 2);
  await assert.rejects(db.query('SELECT 1'), /backed off/);
  assert.equal(fake.accepts(), 2);
  fake.online(true);
  const results = await Promise.all([retryQuery(db), retryQuery(db)]);
  assert.deepEqual(results.map((result) => result.rowCount), [1, 1]);
  assert.equal(fake.accepts(), 3);
});

test('a dropped in-flight query fails once and is not replayed', async (t) => {
  const fake = await standIn(t);
  const db = await connectRuntime(fake.url);
  t.after(() => db.close());
  await assert.rejects(db.query('drop during query'), /terminated/i);
  assert.equal((await retryQuery(db)).rowCount, 1);
  assert.deepEqual(fake.statements, ['drop during query', 'SELECT 1']);
});

test('a connection that stops answering is retired when its query times out', async (t) => {
  const fake = await standIn(t);
  const db = await connectRuntime(fake.url, { queryTimeoutMs: 100 });
  t.after(() => db.close());
  await assert.rejects(db.query('stop responding'), /query timed out/);
  assert.equal((await retryQuery(db)).rowCount, 1);
  assert.equal(fake.accepts(), 2);
});


test('a query that expires waiting for a replacement never sends SQL', async (t) => {
  const fake = await standIn(t);
  const db = await connectRuntime(fake.url, { connectTimeoutMs: 2000, queryTimeoutMs: 100, max: 1 });
  t.after(() => db.close());
  await assert.rejects(db.query('drop during query'), /terminated/i);
  const held = fake.holdStartup();
  const timedOut = assert.rejects(retryQuery(db, 'expired write'), /query timed out/);
  const greet = await held;
  await timedOut;
  greet();
  assert.equal((await db.query('SELECT 1')).rowCount, 1);
  assert.deepEqual(fake.statements, ['drop during query', 'SELECT 1']);
});

test('close immediately releases queries waiting on a replacement connection', { timeout: 2500 }, async (t) => {
  const fake = await standIn(t);
  const db = await connectRuntime(fake.url, { connectTimeoutMs: 15_000, queryTimeoutMs: 15_000 });
  await assert.rejects(db.query('drop during query'), /terminated/i);
  const held = fake.holdStartup();
  const ended = assert.rejects(retryQuery(db, 'unsent write'), /connection is closed/);
  await held;
  await db.close();
  await ended;
  assert.deepEqual(fake.statements, ['drop during query']);
});

test('connect gives up on a database that never answers, when given a time limit', { timeout: 5000 }, async (t) => {
  const { connect } = await import('@archie/db');
  const silent = createServer((socket) => { socket.on('error', () => {}); });
  silent.listen(0, '127.0.0.1');
  await once(silent, 'listening');
  t.after(() => { silent.close(); });
  const started = performance.now();
  await assert.rejects(connect(`postgresql://u:p@127.0.0.1:${silent.address().port}/db`, { connectTimeoutMs: 300 }), /timeout/i);
  assert.ok(performance.now() - started < 3000);
});

test('a migration connection that drops later rejects lost instead of crashing the process', { timeout: 5000 }, async (t) => {
  const { connect } = await import('@archie/db');
  const fake = await standIn(t);
  const db = await connect(fake.url);
  const stuck = db.query('stop responding');
  stuck.catch(() => {});
  await fake.drop();
  await assert.rejects(db.lost, /terminated|ECONNRESET|closed/i);
  await assert.rejects(stuck);
  await db.close().catch(() => {});
});

test('a statement limit is set on the server session right after connecting, and must be a whole number', { timeout: 5000 }, async (t) => {
  const { connect } = await import('@archie/db');
  const fake = await standIn(t);
  const db = await connect(fake.url, { statementTimeoutMs: 1234 });
  assert.deepEqual(fake.statements, ['SET statement_timeout = 1234; SET lock_timeout = 1234; SET idle_in_transaction_session_timeout = 1234']);
  await db.close();
  for (const bad of [0, -1, 1.5, '1; DROP TABLE x', Number.NaN]) {
    await assert.rejects(connect(fake.url, { statementTimeoutMs: bad }), /positive whole number/);
  }
  assert.equal(fake.accepts(), 1);
});

// Needs a real server with two sessions, so it runs where TEST_DATABASE_URL is set (CI).
test('the server ends a migration session\'s lock wait and long statement by itself', { skip: !process.env.TEST_DATABASE_URL, timeout: 20_000 }, async () => {
  const { connect } = await import('@archie/db');
  const url = process.env.TEST_DATABASE_URL;
  const holder = await connect(url);
  const limited = await connect(url, { statementTimeoutMs: 300 });
  try {
    await holder.query('SELECT pg_advisory_lock(4242001)');
    const started = performance.now();
    await assert.rejects(limited.query('SELECT pg_advisory_lock(4242001)'), (error) => ['55P03', '57014'].includes(error.code));
    await assert.rejects(limited.query('SELECT pg_sleep(5)'), (error) => error.code === '57014');
    assert.ok(performance.now() - started < 4000);
  } finally {
    await holder.query('SELECT pg_advisory_unlock(4242001)').catch(() => {});
    await Promise.all([holder.close(), limited.close()]);
  }
});

test('connections keep TCP keepalive on, so an idle one is not quietly dropped on the way', async (t) => {
  const server = await standIn(t);
  const calls = [];
  const original = Socket.prototype.setKeepAlive;
  Socket.prototype.setKeepAlive = function (...args) { calls.push(args); return original.apply(this, args); };
  t.after(() => { Socket.prototype.setKeepAlive = original; });
  const runtime = await connectRuntime(server.url);
  t.after(() => runtime.close());
  const session = await connect(server.url);
  t.after(() => session.close());
  assert.deepEqual(calls, [[true, 10_000], [true, 10_000]]);
});

test('the runtime runs queries concurrently up to its configured connection limit', async (t) => {
  const fake = await standIn(t);
  const db = await connectRuntime(fake.url, { max: 2 });
  t.after(() => db.close());

  const firstHeld = fake.holdQuery();
  const first = db.query('hold');
  const releaseFirst = await firstHeld;
  const secondHeld = fake.holdQuery();
  const second = db.query('hold');
  const releaseSecond = await secondHeld;
  const queued = db.query('queued');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fake.sessions, [[1, 'hold'], [2, 'hold']]);

  releaseFirst();
  await queued;
  releaseSecond();
  await Promise.all([first, second]);
  assert.deepEqual(fake.sessions, [[1, 'hold'], [2, 'hold'], [1, 'queued']]);
});

test('a failed query discards its connection even when PostgreSQL stays online', async (t) => {
  const fake = await standIn(t);
  const db = await connectRuntime(fake.url, { max: 1 });
  t.after(() => db.close());
  await assert.rejects(db.query('duplicate'), { code: '23505' });
  await db.query('SELECT 1');
  assert.deepEqual(fake.sessions, [[1, 'duplicate'], [2, 'SELECT 1']]);
});

test('a session keeps its client through rollback and closes it afterward', async (t) => {
  const fake = await standIn(t);
  const db = await connect(fake.url);
  try {
    await db.exec('BEGIN');
    await assert.rejects(db.query('duplicate'), { code: '23505' });
    await db.exec('ROLLBACK');
  } finally {
    await db.close();
  }
  assert.deepEqual(fake.sessions, [[1, 'BEGIN'], [1, 'duplicate'], [1, 'ROLLBACK']]);
  const runtime = await connectRuntime(fake.url);
  t.after(() => runtime.close());
  await runtime.query('SELECT 1');
  assert.deepEqual(fake.sessions.at(-1), [2, 'SELECT 1']);
});

test('dbError summarizes SQLSTATE and omits SQL, values, URLs and arbitrary metadata', () => {
  const dsn = 'postgres://admin:secret@db.example/archie';
  const value = 'private-customer-value';
  const error = Object.assign(new pg.DatabaseError(`Invalid value ${value}`, 0, 'error'), {
    code: '23505', constraint: 'identities_pkey', table: 'identities',
    detail: `Key (id)=(${value}) already exists`, where: dsn,
    query: 'INSERT INTO identities VALUES ($1)', parameters: [value], stack: dsn,
  });
  assert.deepEqual(dbError(error), {
    code: '23505', constraint: 'identities_pkey', table: 'identities', error: 'Unique constraint violation',
  });
  error.constraint = dsn;
  error.table = 'unstructuredsecret';
  assert.deepEqual(dbError(error), { code: '23505', error: 'Unique constraint violation' });
  error.table = 'identities';
  error.constraint = 'identities_unstructuredsecret';
  assert.deepEqual(dbError(error), { code: '23505', table: 'identities', error: 'Unique constraint violation' });
  assert.deepEqual(dbError(Object.assign(new Error(dsn), { code: value, cause: error })), {
    error: 'Operation failed', kind: 'Error',
  });
});

test('a shutdown in ReadyForQuery is a normal startup error for both handle types', async (t) => {
  const fake = await standIn(t);
  fake.failAtReady();
  await assert.rejects(connectRuntime(fake.url), { code: '57P01' });
  await assert.rejects(connect(fake.url), { code: '57P01' });
});

test('a shutdown in a replacement checkout fails the caller without sending SQL', async (t) => {
  const fake = await standIn(t);
  const db = await connectRuntime(fake.url, { max: 1 });
  t.after(() => db.close());
  await assert.rejects(db.query('drop during query'));
  fake.failAtReady();
  await assert.rejects(retryQuery(db, 'unsent write'), { code: '57P01' });
  assert.deepEqual(fake.statements, ['drop during query']);
});

test('runtime transactions hold the same client through rollback, then discard it', async (t) => {
  const fake = await standIn(t);
  const db = await connectRuntime(fake.url, { max: 2 });
  t.after(() => db.close());
  await assert.rejects(db.transaction(async (tx) => {
    await tx.query('duplicate');
  }), { code: '23505' });
  await db.query('SELECT 1');
  assert.deepEqual(fake.sessions, [[1, 'BEGIN ISOLATION LEVEL READ COMMITTED'], [1, 'duplicate'], [1, 'ROLLBACK'], [2, 'SELECT 1']]);
});

// The login check of a service's connection runs after the handshake and before the pool has the client. An error nobody
// listens for in that gap would end the process (and fail the test as an uncaught exception).
test('a connection lost during the login check is a failed start, not a crash', { timeout: 5000 }, async (t) => {
  const fake = await standIn(t);
  for (const lose of [(socket) => socket.end(), (socket) => socket.resetAndDestroy()]) {
    fake.onLoginCheck((answer, socket) => lose(socket));
    await assert.rejects(connectRuntime(fake.url, { service: 'web' }), /terminated|ECONNRESET/i);
  }
  fake.onLoginCheck((answer, socket) => socket.end(message('E', Buffer.from('SFATAL\0C57P01\0Mserver shut down\0\0'))));
  await assert.rejects(connectRuntime(fake.url, { service: 'web' }), { code: '57P01' });
});

test('a replacement connection lost during its login check fails that caller only, and is checked again next time', { timeout: 5000 }, async (t) => {
  const fake = await standIn(t);
  let checks = 0;
  fake.onLoginCheck((answer, socket) => { checks += 1; if (checks === 2) socket.destroy(); else answer(checks !== 3); });
  const db = await connectRuntime(fake.url, { service: 'web', max: 1 });
  t.after(() => db.close());
  await assert.rejects(db.query('drop during query'), /terminated/i);
  await assert.rejects(retryQuery(db, 'unsent write'), /terminated|ECONNRESET/i);
  await assert.rejects(retryQuery(db, 'unsent write'), { code: 'DB_RUNTIME_LOGIN' });
  await retryQuery(db, 'SELECT 1');
  assert.equal(checks, 4);
  assert.deepEqual(fake.statements, ['drop during query', 'SELECT 1'], 'nothing is sent on a connection that was not checked');
});

test('close interrupts a login check that is still pending', { timeout: 2500 }, async (t) => {
  const fake = await standIn(t);
  fake.onLoginCheck((answer) => answer(true));
  const db = await connectRuntime(fake.url, { service: 'web', max: 1, connectTimeoutMs: 15_000, queryTimeoutMs: 15_000 });
  await assert.rejects(db.query('drop during query'), /terminated/i);
  const pending = new Promise((resolve) => { fake.onLoginCheck(resolve); });
  const ended = assert.rejects(retryQuery(db, 'unsent write'), { code: 'DB_CLOSED' });
  await pending;
  await db.close();
  await ended;
  assert.deepEqual(fake.statements, ['drop during query']);
});

test('a login check that is never answered ends with the connect timeout', { timeout: 5000 }, async (t) => {
  const fake = await standIn(t);
  fake.onLoginCheck(() => {});
  await assert.rejects(connectRuntime(fake.url, { service: 'web', connectTimeoutMs: 300 }), /timeout/i);
});
