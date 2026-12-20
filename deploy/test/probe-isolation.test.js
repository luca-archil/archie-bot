import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const release = new URL('../release.js', import.meta.url).pathname;
const run = (probe) => spawnSync(process.execPath, [release, 'start', 'a'.repeat(64)], { env: { PATH: process.env.PATH, ARCHIE_PROBE: probe, ARCHIE_VAULT_FILE: '/nonexistent/keys.json', ARCHIE_DISCORD_FILE: '/nonexistent/d.json' }, encoding: 'utf8', timeout: 20_000 });

test('the probe fails closed: not root, or a value that is not isolation, ends non-zero and starts nothing', () => {
  for (const value of ['isolation', 'other', '']) {
    const r = run(value);
    assert.equal(r.status, 1, value);
    assert.match(r.stdout, /probe: FAILED/);
    assert.doesNotMatch(r.stdout, /ALL PASS|start: release/);
  }
  if (process.getuid?.() !== 0) assert.match(run('isolation').stdout, /probe: FAIL started as root/);
});
