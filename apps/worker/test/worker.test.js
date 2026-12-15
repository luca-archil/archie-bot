import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '@archie/core';
import { createWorker } from '@archie/worker';

test('worker: starts and stops', async () => {
  const lines = [];
  const worker = createWorker(loadConfig({}), { log: (m) => lines.push(m) });
  assert.equal(worker.running, false);
  await worker.start();
  assert.equal(worker.running, true);
  await worker.stop();
  assert.equal(worker.running, false);
  assert.equal(lines.length, 2);
});
