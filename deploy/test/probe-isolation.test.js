import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

import { extraGroups } from '../probe-isolation.js';

const release = new URL('../release.js', import.meta.url).pathname;
const run = (probe) => spawnSync(process.execPath, [release, 'start', 'a'.repeat(64)], { env: { PATH: process.env.PATH, ARCHIE_SETTINGS: 'env', ARCHIE_PROBE: probe, ARCHIE_PROBE_EXIT: 'on', ARCHIE_VAULT_FILE: '/nonexistent/keys.json', ARCHIE_DISCORD_FILE: '/nonexistent/d.json' }, encoding: 'utf8', timeout: 20_000 });

test('the probe fails closed: not root, or a value that is not isolation, ends non-zero and starts nothing', () => {
  for (const value of ['isolation', 'slack-coloc', 'other', 'constructor', '']) {
    const r = run(value);
    assert.equal(r.status, 1, value);
    assert.match(r.stdout, /probe: FAILED/);
    assert.doesNotMatch(r.stdout, /ALL PASS|start: release/);
  }
  if (process.getuid?.() !== 0) { assert.match(run('isolation').stdout, /probe: FAIL started as root/); assert.match(run('slack-coloc').stdout, /probe: FAIL started as root/); }
});

test('the result is written to the data disk\'s day log, and without the exit switch the probe stays up idle, so the hosting does not restart it', async () => {
  const { spawn } = await import('node:child_process');
  const { mkdtempSync, readFileSync, readdirSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'probe-log-'));
  const exited = [];
  const child = spawn(process.execPath, [release, 'start', 'a'.repeat(64)], { env: { PATH: process.env.PATH, ARCHIE_SETTINGS: 'env', ARCHIE_PROBE: 'isolation', ARCHIE_LOG_DIR: dir, ARCHIE_VAULT_FILE: '/nonexistent/keys.json', ARCHIE_DISCORD_FILE: '/nonexistent/d.json' }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.on('exit', (code) => exited.push(code));
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  for (let i = 0; i < 100 && !/idle until stopped/.test(out); i++) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(exited, [], 'still running after the result');
  const [file] = readdirSync(dir);
  const text = readFileSync(join(dir, file), 'utf8');
  assert.match(text, /probe: FAILED/);
  assert.match(text, /probe: FAIL /);
  assert.match(text, /idle until stopped/);
  child.kill('SIGTERM');
  await new Promise((r) => child.on('exit', r));
  rmSync(dir, { recursive: true, force: true });
});

test('the group check reads only the Groups line: an empty list stays empty, an extra group is reported, a missing line never passes', () => {
  const status = (groups) => `Gid:\t10020\t10020\t10020\t10020\nFDSize:\t64\n${groups}NStgid:\t77\nNSpid:\t77\n`;
  assert.deepEqual(extraGroups(status('Groups:\t \n'), 10020), []);
  assert.deepEqual(extraGroups(status('Groups:\t\n'), 10020), []);
  assert.deepEqual(extraGroups(status('Groups:\t10020 \n'), 10020), [], 'the main group may be listed');
  assert.deepEqual(extraGroups(status('Groups:\t10020 44 0 \n'), 10020), [0, 44], 'anything else is extra');
  assert.equal(extraGroups(status(''), 10020), null);
});
