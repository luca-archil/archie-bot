import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import { loadConfig } from '@archie/core';
import { createGateway } from '@archie/gateway';

test('gateway: /healthz answers, other paths 404', async () => {
  const server = createGateway(loadConfig({ PORT: '0' }));
  server.listen(0);
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200);
    const body = await health.json();
    assert.equal(body.ok, true);
    assert.ok(body.missingConfig.includes('SLACK_APP_ID'));
    assert.equal((await fetch(`${base}/slack/events`, { method: 'POST' })).status, 404);
  } finally {
    server.close();
  }
});

test('gateway: a malformed request target gets 400 and the gateway keeps serving', async () => {
  const server = createGateway(loadConfig({ PORT: '0' }));
  server.listen(0);
  await once(server, 'listening');
  const { port } = server.address();
  try {
    // fetch() normalizes paths, so send the raw request line ourselves.
    const raw = await new Promise((resolve, reject) => {
      const sock = net.connect(port, '127.0.0.1', () => sock.end('GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
      let data = '';
      sock.on('data', (d) => { data += d; });
      sock.on('end', () => resolve(data));
      sock.on('error', reject);
    });
    assert.match(raw, /^HTTP\/1\.1 400 /);
    assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
  } finally {
    server.close();
  }
});
