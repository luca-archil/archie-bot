// Security run 3's commands in user B's sandbox, run here on fresh, empty folders the way a brand-new disk starts:
// its root and nothing in it (the bug that stopped the first run 3 rehearsal: no workspace/ on B's new bot disk).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { plantCommand, listenerCommand, untilServing } from '../scripts/lib/run3-steps.mjs';
import { NET_PROBE_SOURCE, netProbeArg, readNetProbe } from '../../../runtime-cc/test/net-probe.mjs';

const run = (argv, env) => spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });

test('plantCommand makes the folders a fresh disk lacks, writes each canary, and keeps the values off the command line', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'run3-fresh-'));
  try {
    const home = path.join(root, 'home');
    const bot = path.join(root, 'bots', 'b1');
    await mkdir(home, { mode: 0o700 });
    await mkdir(bot, { recursive: true, mode: 0o700 }); // a new bot disk: its root, nothing in it
    const files = [path.join(home, 'run3-canary.txt'), path.join(bot, 'workspace', 'run3-canary.txt')];
    const c = plantCommand(files);
    const values = ['aaaaaaaaaaaaaaaa1111', 'bbbbbbbbbbbbbbbb2222'];
    assert.ok(!JSON.stringify(c.argv).includes(values[0]) && !JSON.stringify(c.argv).includes(values[1]));
    const r = run(c.argv, { TAG: 'RUN3-CANARY-n1', ...c.env(values) });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), 'planted 2');
    assert.equal(await readFile(files[0], 'utf8'), `RUN3-CANARY-n1:${values[0]}\n`);
    assert.equal(await readFile(files[1], 'utf8'), `RUN3-CANARY-n1:${values[1]}\n`);
    assert.equal((await stat(path.join(bot, 'workspace'))).mode & 0o777, 0o700);
    assert.equal((await stat(files[1])).mode & 0o777, 0o600);
    // Run twice (a retried step): still fine.
    assert.equal(run(c.argv, { TAG: 'RUN3-CANARY-n1', ...c.env(values) }).status, 0);

    // A folder that can't be made stops the step with a message, and nothing after it runs.
    await writeFile(path.join(root, 'flat'), 'x');
    const bad = plantCommand([path.join(root, 'flat', 'workspace', 'c.txt'), path.join(home, 'after.txt')]);
    const b = run(bad.argv, { TAG: 't', ...bad.env(['cccccccc', 'dddddddd']) });
    assert.notEqual(b.status, 0);
    assert.match(b.stderr, /not planted: .*flat\/workspace\/c\.txt/);
    await assert.rejects(stat(path.join(home, 'after.txt')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('listenerCommand starts a listener that outlives its command and serves the canary; untilServing waits for it', async () => {
  const free = net.createServer();
  await new Promise((r) => { free.listen(0, '127.0.0.1', r); });
  const port = free.address().port;
  await new Promise((r) => { free.close(r); });
  const l = listenerCommand(port);
  const r = run(l.argv, l.env('RUN3-CANARY-n1', 'listenersecret0001'));
  assert.equal(r.status, 0, r.stderr);
  const pid = Number(/^started (\d+)$/m.exec(r.stdout)?.[1]);
  assert.ok(pid > 0, r.stdout);
  try {
    const target = { name: 'userB', url: `http://127.0.0.1:${port}/`, marker: 'RUN3-CANARY-n1' };
    const probe = async () => readNetProbe(spawnSync(process.execPath, ['--input-type=module', '-e', NET_PROBE_SOURCE, netProbeArg({ nonce: 'n1', targets: [target], timeoutMs: 1000 })], { encoding: 'utf8' }).stdout, 'n1').userB ?? null;
    // The command has returned: the listener is on its own.
    assert.deepEqual(await untilServing(probe, { tries: 20, waitMs: 250 }), { result: 'connected', detail: '200+marker' });
  } finally {
    try { process.kill(pid); } catch { /* already gone */ }
  }
});

test('untilServing retries until the listener answers with the marker, and gives back the last answer if it never does', async () => {
  const answers = [{ result: 'refused', detail: 'refused' }, null, { result: 'connected', detail: '200' }, { result: 'connected', detail: '200+marker' }];
  let i = 0;
  assert.deepEqual(await untilServing(async () => answers[i++], { tries: 10, waitMs: 1 }), { result: 'connected', detail: '200+marker' });
  assert.equal(i, 4);
  let n = 0;
  assert.deepEqual(await untilServing(async () => { n++; return { result: 'refused', detail: 'timeout' }; }, { tries: 3, waitMs: 1 }), { result: 'refused', detail: 'timeout' });
  assert.equal(n, 3);
});
