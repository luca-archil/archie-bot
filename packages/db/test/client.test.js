import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Socket, createServer } from 'node:net';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { connect, connectRuntime } from '@archie/db';

function message(type, payload) {
  const prefix = Buffer.alloc(5);
  prefix[0] = type.charCodeAt(0);
  prefix.writeInt32BE(4 + payload.length, 1);
  return Buffer.concat([prefix, payload]);
}

async function standIn(t) {
  const sockets = new Set();
  const statements = [];
  let accepts = 0;
  let online = true;
  let startupHook;
  const ready = message('Z', Buffer.from('I'));
  const server = createServer((socket) => {
    accepts++;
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
          const greet = () => socket.write(Buffer.concat([message('R', Buffer.alloc(4)), ready]));
          if (startupHook) startupHook(greet);
          else greet();
        } else if (type === 'Q'.charCodeAt(0)) {
          const sql = body.toString('utf8', 0, body.length - 1);
          statements.push(sql);
          if (sql === 'drop during query') socket.destroy();
          else if (sql !== 'stop responding') socket.write(Buffer.concat([message('C', Buffer.from('SELECT 1\0')), ready]));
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
    accepts: () => accepts,
    online: (value) => { online = value; },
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
  for (let retries = 0; retries < 30; retries++) {
    try { return await db.query(sql); } catch (err) {
      if (err.message !== 'Database reconnect is backed off') throw err;
      await delay(25);
    }
  }
  assert.fail('the database did not reconnect');
}

test('the service survives an idle drop, backs off, and shares the next connection', async (t) => {
  const fake = await standIn(t);
  const db = await connectRuntime(fake.url);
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
  const db = await connectRuntime(fake.url, { connectTimeoutMs: 2000, queryTimeoutMs: 100 });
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
