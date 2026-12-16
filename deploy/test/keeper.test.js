import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { startKeeper, startPeerChecks } from '../keeper.js';

test('peers check only health with no redirect or overlap and stop the active check', async () => {
  const calls = [];
  const stop = startPeerChecks({
    url: 'https://archie.example',
    intervalMs: 2,
    timeoutMs: 1000,
    fetchPeer(url, options) {
      calls.push({ url, ...options });
      return new Promise((resolve, reject) => options.signal.addEventListener('abort', reject, { once: true }));
    },
  });
  try {
    await sleep(20);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://archie.example/healthz');
    assert.equal(calls[0].redirect, 'error');
  } finally { stop(); }
  assert.equal(calls[0].signal.aborted, true);
  await sleep(10);
  assert.equal(calls.length, 1);
});

test('keeper health stays up when its peer is unavailable', async (t) => {
  const server = startKeeper({
    port: 0,
    url: 'https://archie.example/healthz',
    fetchPeer: async () => new Response(null, { status: 503 }),
    log() {},
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const health = await fetch(`${origin}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });
  assert.equal((await fetch(`${origin}/other`)).status, 404);
});
