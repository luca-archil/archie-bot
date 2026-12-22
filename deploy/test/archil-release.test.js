import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { migrateUp } from '@archie/db';
import { openTestDb } from '../../packages/db/test/helpers.js';

async function localPort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  return port;
}

const revision = 'a'.repeat(64);
const testDb = process.env.TEST_DATABASE_URL;
const origin = (port) => `http://127.0.0.1:${port}`;

test('the integrated release boot command serves Archie and its keeper on loopback', { skip: !testDb, timeout: 45_000 }, async (t) => {
  const db = await openTestDb();
  t.after(() => db.close());
  await migrateUp(db);
  const database = new URL(testDb);
  database.searchParams.set('options', `-c search_path=${db.schema}`);
  // The start entry backs up to the data disk before it migrates: ARCHIE_VAULT_FILE names it, as on Archil.
  const dataDisk = await mkdtemp(join(tmpdir(), 'archie-data-'));
  t.after(() => rm(dataDisk, { recursive: true, force: true }));
  const appPort = await localPort();
  const keeperPort = await localPort();
  const started = [];
  t.after(async () => {
    for (const { child } of started) child.kill('SIGTERM');
    await Promise.race([Promise.all(started.map(({ done }) => done)), delay(3000)]);
    for (const { child } of started) child.kill('SIGKILL');
  });

  function launch(entry, env) {
    const child = spawn(process.execPath, ['deploy/release.js', entry, revision], {
      cwd: new URL('../..', import.meta.url),
      env: { PATH: process.env.PATH, ARCHIE_SETTINGS: 'env', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output = (output + chunk).slice(-3000); });
    started.push({ child, done: once(child, 'exit'), output: () => output.replaceAll(database.href, '[test database]') });
  }
  launch('start', { PORT: String(appPort), DATABASE_URL: database.href, ARCHIE_KEEPER_URL: origin(keeperPort), ARCHIE_VAULT_FILE: join(dataDisk, 'keys.json') });
  launch('keeper', { PORT: String(keeperPort), ARCHIE_HEALTH_URL: origin(appPort) });

  const readyBy = performance.now() + 25_000;
  for (const port of [appPort, keeperPort]) {
    let healthy = false;
    while (!healthy && performance.now() < readyBy) {
      try {
        const response = await fetch(`${origin(port)}/healthz`, { signal: AbortSignal.timeout(700) });
        const data = await response.json();
        healthy = response.ok && response.headers.get('x-archie-release') === revision && data.ok === true;
      } catch { /* wait for both public entry points to listen */ }
      if (!healthy) await delay(100);
    }
    const logs = started.map(({ output }) => output()).join('\n');
    assert.ok(healthy, `release was unhealthy on loopback port ${port}\n${logs}`);
  }
  for (const { child } of started) child.kill('SIGTERM');
  assert.deepEqual(await Promise.all(started.map(({ done }) => done)), [[0, null], [0, null]]);
});
