// Security run 3's commands in user B's sandbox, run here on fresh, empty folders the way a brand-new disk starts:
// its root and nothing in it (the bug that stopped the first run 3 rehearsal: no workspace/ on B's new bot disk).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  plantCommand, listenerSelfCheckCommand, listenerCommand, startedPid, listenerStatusCommand, readListener, judgeListener, untilOk, listenerUp, logGist,
  CONTROL_NETWORK, controlSandboxSpec, controlRefusal, controlArgv,
} from '../scripts/lib/run3-steps.mjs';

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

const freePort = async () => {
  const free = net.createServer();
  await new Promise((r) => { free.listen(0, '127.0.0.1', r); });
  const { port } = free.address();
  await new Promise((r) => { free.close(r); });
  return port;
};
const marked = { result: 'connected', detail: '200+marker' };

test('listenerSelfCheckCommand starts, checks and stops the listener in one command, and never prints the canary', async () => {
  const port = await freePort();
  const c = listenerSelfCheckCommand(port);
  const r = run(c.argv, c.env('RUN3-CANARY-n1', 'listenersecret0001', '127.0.0.1'));
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.stdout.includes('listenersecret0001'));
  assert.deepEqual(readListener(r.stdout), { start: 'listening', loopback: marked, address: marked });
  // Stopped: the port is free again.
  const again = net.createServer();
  await new Promise((ok, no) => { again.once('error', no); again.listen(port, '0.0.0.0', ok); });
  // A busy port: the start error is reported, not a hang.
  const busy = run(c.argv, c.env('RUN3-CANARY-n1', 'x', '127.0.0.1'));
  await new Promise((r2) => { again.close(r2); });
  assert.equal(readListener(busy.stdout).start, 'error EADDRINUSE');
  // No address to check: said so, and the loopback check still runs.
  const port2 = await freePort();
  const c2 = listenerSelfCheckCommand(port2);
  assert.deepEqual(readListener(run(c2.argv, c2.env('t', 'x', '')).stdout), { start: 'listening', loopback: marked, address: { result: 'other', detail: 'no address' } });
});

test('listenerCommand starts a listener that outlives its command; the status command sees it, then sees it gone', async () => {
  const port = await freePort();
  const l = listenerCommand(port);
  const r = run(l.argv, l.env('RUN3-CANARY-n1', 'listenersecret0001'));
  assert.equal(r.status, 0, r.stderr);
  const pid = startedPid(r.stdout);
  assert.ok(pid > 0, r.stdout);
  const s = listenerStatusCommand(port);
  const status = () => readListener(run(s.argv, s.env('RUN3-CANARY-n1', '127.0.0.1', pid)).stdout);
  try {
    const up = await untilOk(async () => status(), listenerUp, { tries: 20, waitMs: 250 });
    assert.deepEqual({ ...up, log: undefined }, { loopback: marked, address: marked, pid: 'alive', log: undefined });
  } finally {
    // setsid made it its own process group: the wrapper shell and node go together.
    try { process.kill(-pid); } catch { /* already gone */ }
  }
  const gone = await untilOk(async () => status(), (o) => o?.pid === 'gone', { tries: 20, waitMs: 250 });
  assert.equal(gone.pid, 'gone');
  assert.equal(gone.loopback.result, 'refused');
  assert.equal(listenerUp(gone), false);
});

test('judgeListener says which step failed, and is usable only when both checks served the canary everywhere', () => {
  const ok = { start: 'listening', loopback: marked, address: marked };
  const later = { loopback: marked, address: marked, pid: 'alive', log: '' };
  assert.equal(judgeListener(ok, later).usable, true);
  const cases = [
    [null, later, /gave no answer/],
    [{ start: 'error EADDRINUSE' }, later, /could not start \(error EADDRINUSE\)/],
    [{ ...ok, loopback: { result: 'refused', detail: 'ECONNREFUSED' } }, later, /127\.0\.0\.1 even in its own command/],
    [{ ...ok, address: { result: 'other', detail: 'TIMEOUT' } }, later, /own address doesn't reach its listener even in the same command \(other TIMEOUT\)/],
    [ok, null, /later listener check gave no answer/],
    [ok, { loopback: { result: 'refused', detail: 'ECONNREFUSED' }, address: marked, pid: 'gone', log: 'Killed\nlistener exited 137\n' }, /not from a later one .*pid gone, log: Killed \/ listener exited 137\).*doesn't outlive/],
    [ok, { ...later, address: { result: 'connected' } }, /not on B's address \(connected undefined\)/],
  ];
  for (const [self, l, why] of cases) {
    const j = judgeListener(self, l);
    assert.equal(j.usable, false);
    assert.match(j.why, why);
  }
  assert.equal(judgeListener(ok, { loopback: { result: 'refused', detail: 'x' } }).outlives, false);
  assert.equal(judgeListener({ start: 'error EACCES' }, later).outlives, undefined);
  assert.equal(readListener('noise\nRUN3-LISTENER {bad'), null);
  assert.equal(readListener('nothing'), null);
});

test('untilOk retries until ok, and gives back the last answer if it never is', async () => {
  const answers = [{ result: 'refused', detail: 'refused' }, null, { result: 'connected' }, { loopback: marked, address: marked }];
  let i = 0;
  assert.deepEqual(await untilOk(async () => answers[i++], listenerUp, { tries: 10, waitMs: 1 }), answers[3]);
  assert.equal(i, 4);
  let n = 0;
  assert.equal(await untilOk(async () => { n++; return null; }, listenerUp, { tries: 3, waitMs: 1 }), null);
  assert.equal(n, 3);
});

test("logGist keeps the listener log's first line and how node ended, and never a tag or a canary", () => {
  assert.equal(logGist(''), 'empty');
  assert.equal(logGist(undefined), 'empty');
  assert.equal(logGist('Error: listen EADDRINUSE: address already in use 0.0.0.0:18080\n    at Server.setupListenHandle\n    at x\nlistener exited 1\n'),
    'Error: listen EADDRINUSE: address already in use 0.0.0.0:18080 / listener exited 1');
  const leaky = logGist('got RUN3-CANARY-ab12:0123456789abcdef0123456789abcdef0123 back\nlistener exited 0');
  assert.equal(leaky, 'got <tag> back / listener exited 0');
  assert.equal(logGist('only 0123456789ABCDEF0123 here'), 'only <hex> here');
  assert.ok(logGist('x'.repeat(500)).length <= 160);
});

test('control sandbox C: no disks, egress default allow with no rules, and nothing else', () => {
  const spec = controlSandboxSpec({ name: 'archie-run3-s-x', imageId: 'img-1', labels: { run3: 'n1', app: 'archie-bot' } });
  assert.deepEqual(spec.network, { egress: { default: 'allow', rules: [] } });
  assert.deepEqual(spec.network, CONTROL_NETWORK);
  assert.ok(!('mounts' in spec), 'C mounts nothing');
  assert.equal(spec.name, 'archie-run3-s-x');
  assert.deepEqual(spec.labels, { run3: 'n1', app: 'archie-bot' });
  // Its own copy: changing one spec can't loosen or tighten the next.
  spec.network.egress.rules.push({ host: 'x' });
  assert.deepEqual(controlSandboxSpec({ name: 'n', imageId: 'i', labels: {} }).network.egress.rules, []);
  assert.throws(() => controlSandboxSpec({ name: '', imageId: 'i', labels: {} }));
  assert.throws(() => controlSandboxSpec({ name: 'n', labels: {} }));
});

test("control sandbox C: Archil's refusal stops the run inconclusive; the guard's, a 5xx or no answer is an error", () => {
  assert.equal(controlRefusal({ status: 403, code: 'sandbox_network_plan_required' }), 'Archil refused control sandbox C (403 sandbox_network_plan_required)');
  assert.equal(controlRefusal({ status: 400 }), 'Archil refused control sandbox C (400)');
  // A code that could carry anything is left out, not printed.
  assert.equal(controlRefusal({ status: 402, code: 'a b\nc' }), 'Archil refused control sandbox C (402)');
  for (const err of [{ status: 403, code: 'archie_guard' }, { status: 403, message: 'guard: sandbox x is not in the plan' }, { status: 403, error: 'guard: no answer from Archil' },
    { status: 500 }, { status: 503, code: 'no_capacity' }, {}, null, new Error('socket hang up'), { status: '403x' }]) {
    assert.equal(controlRefusal(err), null, JSON.stringify(err));
  }
});

test('control sandbox C: a command runs only when no Archil disk is mounted', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'run3-c-'));
  try {
    const none = path.join(dir, 'none');
    const some = path.join(dir, 'some');
    await writeFile(none, '22 1 0:21 / / rw - overlay overlay rw\n23 22 0:5 / /proc rw - proc proc rw\n');
    await writeFile(some, '22 1 0:21 / / rw - overlay overlay rw\n40 22 0:50 / /home/u rw - fuse.archil dsk-1[aws-us-west-2] rw\n');
    const ok = run(controlArgv(['echo', 'ran', '$1'], none));
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stdout, 'ran $1\n');
    for (const file of [some, path.join(dir, 'missing')]) {
      const no = run(controlArgv(['echo', 'ran'], file));
      assert.equal(no.status, 97, file);
      assert.equal(no.stdout, '');
      assert.match(no.stderr, /control C: .*the command was not run/);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('security run 3 makes C before anything else, and stops C with the others', async () => {
  const src = await readFile(new URL('../scripts/security-run3.mjs', import.meta.url), 'utf8');
  const at = (s) => { const i = src.indexOf(s); assert.ok(i >= 0, s); return i; };
  assert.ok(at('rawApi.createSandbox(spec)') < at('prov.provisionUser(u)'), 'C is made before A and B');
  assert.ok(at('throw new StopInconclusive(why)') < at('prov.provisionUser(u)'));
  assert.ok(at('} finally {') < at('stopRehearsalSandbox(rawApi, controlSandbox.id'));
  // C's commands never skip a mount check: C's own, in front of each.
  assert.ok(!/rawApi\.run\(|runIn\(rawApi, [^,]+, (?!controlArgv\()/.test(src), 'every command in C goes through controlArgv');
});
