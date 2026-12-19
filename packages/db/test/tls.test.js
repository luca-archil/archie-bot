import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { connect, connectRuntime, pgConnectionString, sslMode } from '@archie/db';

const AWAY = 'postgresql://archie:stand-in-secret@db.example.test:5432/archie';

test('tls: a database on another machine is encrypted, require when the URL names no mode', () => {
  assert.equal(sslMode(AWAY), 'require');
  for (const mode of ['require', 'verify-ca', 'verify-full']) assert.equal(sslMode(`${AWAY}?sslmode=${mode}`), mode);
  for (const mode of ['disable', 'allow', 'prefer', 'no-verify', 'Require', '']) {
    assert.throws(() => sslMode(`${AWAY}?sslmode=${mode}`), (err) => /unencrypted/.test(err.message) && !err.message.includes('stand-in-secret'), mode);
  }
  // A host given as a parameter that isn't a socket path is another machine too.
  assert.throws(() => sslMode('postgresql://u:p@localhost/archie?host=db.example.test&sslmode=disable'), /unencrypted/);
});

test('tls: a database on this machine keeps what its URL says', () => {
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    assert.equal(sslMode(`postgresql://u:p@${host}:5432/archie`), 'prefer');
    assert.equal(sslMode(`postgresql://u:p@${host}:5432/archie?sslmode=disable`), 'disable');
  }
  assert.equal(sslMode('postgresql:///archie?host=/var/run/postgresql'), 'prefer');
  assert.equal(pgConnectionString('postgres://test@127.0.0.1:5432/test'), 'postgres://test@127.0.0.1:5432/test');
});

test('tls: node-postgres gets the mode the libpq way', () => {
  const url = new URL(pgConnectionString(AWAY));
  assert.equal(url.searchParams.get('sslmode'), 'require');
  assert.equal(url.searchParams.get('uselibpqcompat'), 'true');
  assert.equal(url.password, 'stand-in-secret');
  assert.equal(new URL(pgConnectionString(`${AWAY}?sslmode=verify-full`)).searchParams.get('sslmode'), 'verify-full');
  assert.throws(() => pgConnectionString(`${AWAY}?sslmode=disable`), /unencrypted/);
});

/** A server on a loopback address that isn't 127.0.0.1, so archie counts it as another machine. It refuses TLS. */
async function noTls(t) {
  const seen = { sslRequests: 0, plaintext: 0 };
  const server = createServer((socket) => {
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      // SSLRequest: length 8, code 80877103. Anything else first is a plaintext startup, password and all.
      if (chunk.length >= 8 && chunk.readInt32BE(4) === 80877103) { seen.sslRequests++; socket.write('N'); } else { seen.plaintext++; socket.destroy(); }
    });
  });
  server.listen(0, '127.0.0.2');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `postgresql://archie:stand-in-secret@127.0.0.2:${server.address().port}/archie`, seen };
}

test('tls: a server on another machine that refuses TLS gets no plaintext login, with no mode or any allowed mode', async (t) => {
  const server = await noTls(t);
  for (const suffix of ['', '?sslmode=require', '?sslmode=verify-full']) {
    await assert.rejects(connect(`${server.url}${suffix}`, { connectTimeoutMs: 2000 }), (err) => !String(err.message).includes('stand-in-secret'), suffix);
  }
  const runtime = connectRuntime(server.url, { connectTimeoutMs: 2000 });
  await assert.rejects(runtime);
  assert.equal(server.seen.plaintext, 0);
  assert.equal(server.seen.sslRequests, 4);
  await assert.rejects(connect(`${server.url}?sslmode=prefer`), /unencrypted/);
  assert.equal(server.seen.sslRequests + server.seen.plaintext, 4, 'a refused mode never reaches the server');
});
