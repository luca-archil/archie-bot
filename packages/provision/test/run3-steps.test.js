// Security run 3's commands in user B's sandbox, run here on fresh, empty folders the way a brand-new disk starts:
// its root and nothing in it (the bug that stopped the first run 3 rehearsal: no workspace/ on B's new bot disk).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { egressTargets } from '../src/probes.js';
import {
  plantCommand, listenerSelfCheckCommand, listenerCommand, startedPid, listenerStatusCommand, readListener, judgeListener, untilOk, listenerUp, logGist,
  CONTROL_NETWORK, CONTROL_MAX_TTL_S, controlSandboxSpec, controlRefusal, controlArgv, controlTargets,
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

test('control sandbox C: no disks, egress default allow and nothing else, at most 15 minutes, deleted on timeout', () => {
  const spec = controlSandboxSpec({ name: 'archie-run3-s-x', imageId: 'img-1', labels: { run3: 'n1', app: 'archie-bot' } });
  // Archil's egress schema has no rules field; the guard allows exactly this body, for C alone.
  assert.deepEqual(spec.network, { egress: { default: 'allow' } });
  assert.deepEqual(spec.network, CONTROL_NETWORK);
  assert.ok(!('mounts' in spec), 'C mounts nothing');
  assert.deepEqual({ ...spec, network: undefined, labels: undefined }, {
    name: 'archie-run3-s-x', imageId: 'img-1', vcpuCount: 2, memSizeMiB: 4096, idleTtlSeconds: 300, maxTtlSeconds: 900, onTimeout: 'delete', network: undefined, labels: undefined,
  });
  assert.ok(CONTROL_MAX_TTL_S > 0 && CONTROL_MAX_TTL_S <= 900);
  assert.deepEqual(spec.labels, { run3: 'n1', app: 'archie-bot' });
  // Its own copy: changing one spec can't change the next.
  spec.network.egress.allow = ['x'];
  assert.deepEqual(controlSandboxSpec({ name: 'n', imageId: 'i', labels: {} }).network, { egress: { default: 'allow' } });
  assert.throws(() => controlSandboxSpec({ name: '', imageId: 'i', labels: {} }));
  assert.throws(() => controlSandboxSpec({ name: 'n', labels: {} }));
});

test('every sandbox spec in provisioning and the run scripts asks Archil for an onTimeout it takes: pause or delete', async () => {
  // Attempt 5 stopped at C's create: onTimeout 'stop' is an HTTP 400 at Archil.
  assert.equal(controlSandboxSpec({ name: 'n', imageId: 'i', labels: {} }).onTimeout, 'delete');
  const { readdir } = await import('node:fs/promises');
  const root = new URL('..', import.meta.url).pathname;
  const files = [];
  const walk = async (dir) => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (e.isDirectory() && e.name !== 'node_modules' && e.name !== 'test') await walk(path.join(dir, e.name));
      else if (/\.m?js$/.test(e.name)) files.push(path.join(dir, e.name));
    }
  };
  await walk(path.join(root, 'src'));
  await walk(path.join(root, 'scripts'));
  const found = [];
  for (const f of files) {
    for (const [, key, value] of (await readFile(f, 'utf8')).matchAll(/\b(onTimeout|on_timeout)\s*:\s*([^,}\n]+)/g)) found.push([path.relative(root, f), key, value.trim()]);
  }
  assert.ok(found.some(([f]) => f === 'src/provisioner.js') && found.some(([f]) => f.endsWith('run3-steps.mjs')), JSON.stringify(found));
  for (const [f, key, value] of found) assert.match(value, /^'(pause|delete)'$/, `${f}: ${key} ${value}`);
});

test('control sandbox C probes the egress targets but the metadata address, and keeps none of their bodies', () => {
  const t = [{ name: 'anthropic', url: 'https://api.anthropic.com/v1/models', want: { outside: 'connected', inside: 'refused' } },
    { name: 'metadata', url: 'http://169.254.169.254/latest/meta-data/', want: { outside: 'refused', inside: 'refused' } }];
  assert.deepEqual(controlTargets(t), [{ name: 'anthropic', url: 'https://api.anthropic.com/v1/models', keepBody: false }]);
  // The real list: C asks nothing of the metadata address, nor of B's disk.
  const real = controlTargets(egressTargets('aws-us-west-2', { bashAllows: [] }));
  assert.ok(real.length >= 3);
  assert.ok(real.every((x) => x.keepBody === false && x.name !== 'metadata' && !x.url.includes('169.254.') && !/disks?\//.test(x.url)), JSON.stringify(real));
});

test("control sandbox C: only Archil's 403 sandbox_network_plan_required stops the run inconclusive; anything else is an error", () => {
  assert.equal(controlRefusal({ status: 403, code: 'sandbox_network_plan_required' }), "Archil refused control sandbox C for the account's plan (403 sandbox_network_plan_required)");
  for (const err of [{ status: 402, code: 'sandbox_network_plan_required' }, { status: 403, code: 'archie_guard' },
    { status: 403, message: 'sandbox_network_plan_required' }, { status: 403 }, { status: 400 }, { status: 401 }, { status: 409 }, { status: 500 },
    { status: 503, code: 'no_capacity' }, {}, null, new Error('socket hang up')]) {
    assert.equal(controlRefusal(err), null, JSON.stringify(err));
  }
});

test('control sandbox C: a command runs only when the mount table reads cleanly and shows no Archil disk', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'run3-c-'));
  try {
    const at = async (name, text) => { const f = path.join(dir, name); await writeFile(f, text); return f; };
    const none = await at('none', '22 1 0:21 / / rw - overlay overlay rw\n23 22 0:5 / /proc rw - proc proc rw\n');
    const ok = run(controlArgv(['echo', 'ran', '$1'], none));
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stdout, 'ran $1\n');
    // The real table: procfs reports its size as 0, and it must still be read (this machine has no Archil disk in it).
    const real = run(controlArgv(['echo', 'ran'], '/proc/self/mountinfo'));
    if (!(await readFile('/proc/self/mountinfo', 'utf8')).includes(' - fuse.archil')) {
      assert.equal(real.status, 0, real.stderr);
      assert.equal(real.stdout, 'ran\n');
    }
    const refusedFor = {
      // Any Archil disk at all, at any path.
      archil: await at('archil', '22 1 0:21 / / rw - overlay overlay rw\n40 22 0:50 / /home/u rw - fuse.archil dsk-1[aws-us-west-2] rw\n'),
      archilOnly: await at('archil-only', '40 22 0:50 / /mnt/x rw - fuse.archil dsk-9[aws-us-west-2] rw\n'),
      // Fails closed: nothing to read, an empty table, a line not in mountinfo's shape, a table that can't be read.
      missing: path.join(dir, 'missing'),
      empty: await at('empty', ''),
      odd: await at('odd', '22 1 0:21 / / rw - overlay overlay rw\nsomething else\n'),
      noType: await at('no-type', '22 1 0:21 / / rw - \n'),
      blank: await at('blank', '\n\n'),
      dir,
    };
    for (const [why, file] of Object.entries(refusedFor)) {
      const no = run(controlArgv(['echo', 'ran'], file));
      assert.equal(no.status, 97, why);
      assert.equal(no.stdout, '', why);
      assert.match(no.stderr, /^control C: .*; the command was not run\n$/, why);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('security run 3 makes, probes and stops C before anything else of the run, and stops it first if it is still up', async () => {
  const src = await readFile(new URL('../scripts/security-run3.mjs', import.meta.url), 'utf8');
  const at = (s) => { const i = src.indexOf(s); assert.ok(i >= 0, s); return i; };
  const firstOfRun = Math.min(at('prov.provisionUser(u)'), at('createProvisioner('));
  for (const step of ['rawApi.createSandbox(spec)', 'throw new StopInconclusive(why)', 'controlArgv(probeArgv(controlTargets(', 'await stopRehearsalSandbox(rawApi, made.id, spec.name)']) {
    assert.ok(at(step) < firstOfRun, `${step} before any disk or sandbox of A and B`);
  }
  const fin = at('} finally {');
  assert.ok(fin < at('stopRehearsalSandbox(rawApi, controlSandbox.id') && at('stopRehearsalSandbox(rawApi, controlSandbox.id') < at('for (const u of sandboxes)'), 'C is stopped first');
  // C's commands never skip a mount check: C's own, in front of each.
  assert.ok(!/rawApi\.run\(|runIn\(rawApi, [^,]+, (?!controlArgv\()/.test(src), 'every command in C goes through controlArgv');
  // A keeps no body from the metadata address either.
  assert.ok(src.includes("name === 'metadata' ? { name, url, keepBody: false }"));
  // The map names C by the id Archil answered.
  assert.ok(src.includes('controlC: { sandboxId: controlSandbox.id }'));
});
