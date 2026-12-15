import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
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
