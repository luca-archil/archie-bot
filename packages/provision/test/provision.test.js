import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  createProvisioner, createMemoryStore, OwnershipError, gateVerdict, GATE_ALLOWED, GATE_DENIED, GUEST, RUN_USER, DEFAULT_NETWORK, namesFor, shellQuote,
} from '../src/index.js';
import { createFakeArchil } from '../src/fake-archil.js';

const IMAGE = 'img-test';

/** A fake Archil with a ready image, a memory store with one user and `nBots` bots, and a provisioner. */
async function setup({ nBots = 2, onRun, ...opts } = {}) {
  const api = createFakeArchil({ onRun });
  const { imageId } = await api.buildImage({ dockerfile: 'FROM node:22-bookworm\n' });
  const store = createMemoryStore();
  const userId = randomUUID();
  store.addUser(userId);
  const botIds = Array.from({ length: nBots }, () => randomUUID());
  for (const b of botIds) store.addBot(b, userId);
  const prov = createProvisioner({ api, store, imageId: imageId ?? IMAGE, ...opts });
  return { api, store, userId, botIds, prov };
}

const lines = (...objs) => objs.map((o) => JSON.stringify(o)).join('\n') + '\n';
const ops = (api) => api.calls.map((c) => c[0]);

test('provisionUser: home and profile disks owned by the run user, a sandbox mounting them, ids recorded; again is a no-op', async () => {
  const { api, store, userId, prov } = await setup({ nBots: 0 });
  const out = await prov.provisionUser(userId);
  const user = await store.getUser(userId);
  assert.deepEqual(out, { homeDiskId: user.homeDiskId, profileDiskId: user.profileDiskId, sandboxId: user.sandboxId });

  const disks = [...api.disks.values()];
  assert.deepEqual(disks.map((d) => d.name).sort(), [`archie-h-${userId}`, `archie-u-${userId}`]);
  for (const d of disks) assert.deepEqual(d.rootAttrs, { uid: RUN_USER.uid, gid: RUN_USER.gid, mode: 0o700 });

  const spec = api.specOf(user.sandboxId);
  assert.equal(spec.name, `archie-s-${userId}`);
  assert.deepEqual(spec.mounts, [
    { diskId: user.homeDiskId, path: GUEST.home },
    { diskId: user.profileDiskId, path: GUEST.user, readOnly: true },
  ]);
  assert.deepEqual(spec.labels, { app: 'archie-bot', env: 'archie', user: userId });
  assert.deepEqual(spec.network, DEFAULT_NETWORK);
  assert.equal(spec.network.egress.default, 'deny');
  assert.equal(spec.onTimeout, 'pause');
  assert.equal(spec.idleTtlSeconds, 300);

  const before = api.calls.length;
  await prov.provisionUser(userId);
  assert.ok(!api.calls.slice(before).some((c) => c[0].startsWith('create')), 'nothing created twice');
});

test('addBot: its disk is created and mounted at /mnt/archil/bots/<id> by a stop + cold start', async () => {
  const { api, store, userId, botIds, prov } = await setup();
  await prov.provisionUser(userId);
  for (const b of botIds) await prov.addBot(userId, b);
  const user = await store.getUser(userId);
  const s = api.sandboxes.get(user.sandboxId);
  assert.equal(s.status, 'running');
  assert.deepEqual(s.mounts.map((m) => m.path), [GUEST.home, GUEST.user, ...botIds.map((b) => `${GUEST.bots}/${b}`)]);
  for (const b of botIds) {
    const bot = await store.getBot(b);
    assert.equal(api.disks.get(bot.diskId).name, `archie-b-${b}`);
  }
  // Each add: stop, then start with the full mount list.
  const seq = ops(api).filter((o) => o === 'stopSandbox' || o === 'startSandbox');
  assert.deepEqual(seq, ['stopSandbox', 'startSandbox', 'stopSandbox', 'startSandbox']);
});

test('runBot: wakes the sandbox, execs archie-cc-run as the run user with quoted-safe argv, streams text, returns the result', async () => {
  const seen = [];
  const { api, store, userId, botIds, prov } = await setup({
    onRun: async ({ argv, opts }) => {
      seen.push({ argv, opts });
      return {
        stdout: lines({ type: 'text', text: 'Morning!' }, { type: 'text', text: ' Done.' },
          { type: 'result', status: 'succeeded', reply: 'Morning! Done.', sessionId: 's1' }),
        stderr: 'noise',
      };
    },
  });
  await prov.provisionUser(userId);
  await prov.addBot(userId, botIds[0]);
  const user = await store.getUser(userId);
  api.forceStatus(user.sandboxId, 'paused');

  const texts = [];
  const event = { kind: 'message', text: "it's $(rm -rf /) `x` \"q\"" };
  const out = await prov.runBot(userId, botIds[0], { event, runId: 'r1', maxTurns: 5, onText: (t) => texts.push(t) });
  assert.deepEqual(texts, ['Morning!', ' Done.']);
  assert.deepEqual(out.result, { status: 'succeeded', reply: 'Morning! Done.', sessionId: 's1' });
  assert.equal(out.exitCode, 0);
  assert.equal(out.runnerError, null);
  assert.ok(ops(api).includes('resumeSandbox'), 'a paused sandbox is resumed');

  const { argv, opts } = seen[0];
  const botDir = `${GUEST.bots}/${botIds[0]}`;
  assert.deepEqual(argv, ['archie-cc-run', '--bot-dir', botDir, '--user-dir', GUEST.user, '--home-dir', GUEST.home,
    '--event', JSON.stringify(event), '--max-ms', '600000', '--run-id', 'r1', '--max-turns', '5']);
  assert.equal(opts.user, RUN_USER.name);
  assert.equal(opts.cwd, botDir);
  assert.equal(opts.timeoutSeconds, 660);
});

test('runBot: a stopped or failed sandbox is cold-started; no result line gives runnerError', async () => {
  const { api, store, userId, botIds, prov } = await setup({
    onRun: async () => ({ stdout: 'not json\n', stderr: 'archie-cc-run: --event is required\n', exitCode: 2 }),
  });
  await prov.provisionUser(userId);
  await prov.addBot(userId, botIds[0]);
  const { sandboxId } = await store.getUser(userId);
  for (const status of ['stopped', 'failed']) {
    api.forceStatus(sandboxId, status);
    const out = await prov.runBot(userId, botIds[0], { event: { kind: 'message', text: 'hi' } });
    assert.equal(out.result, null);
    assert.equal(out.exitCode, 2);
    assert.equal(out.runnerError, 'archie-cc-run: --event is required');
    assert.equal(api.sandboxes.get(sandboxId).status, 'running');
  }
});

test('the home disk is only ever mounted by the user sandbox at /mnt/archil/home, and nothing is picked by listing', async () => {
  const { api, store, userId, botIds, prov } = await setup({
    onRun: async () => ({ stdout: lines({ type: 'result', status: 'succeeded' }) }),
  });
  await prov.provisionUser(userId);
  for (const b of botIds) await prov.addBot(userId, b);
  const { homeDiskId, sandboxId } = await store.getUser(userId);
  await prov.runBot(userId, botIds[0], { event: { kind: 'message', text: 'hi' } });
  await prov.pauseUser(userId);
  await prov.resumeUser(userId);
  await prov.removeBot(userId, botIds[1]);
  await prov.deleteUser(userId);

  for (const c of api.calls) {
    const json = JSON.stringify(c);
    if (!json.includes(homeDiskId)) continue;
    if (c[0] === 'createSandbox' || c[0] === 'startSandbox') {
      const mounts = c[0] === 'createSandbox' ? c[1].mounts : c[2].mounts;
      const homeMounts = mounts.filter((m) => m.diskId === homeDiskId);
      assert.deepEqual(homeMounts, [{ diskId: homeDiskId, path: GUEST.home }]);
      if (c[0] === 'startSandbox') assert.equal(c[1], sandboxId);
    } else {
      assert.ok(['getDisk', 'deleteDisk'].includes(c[0]), `home disk id appeared in ${c[0]}`);
    }
  }
  assert.ok(!ops(api).some((o) => o.startsWith('list')), 'provisioning never lists');
});

test('deleteUser removes the sandbox and every disk, clears the records, and is safe to repeat', async () => {
  const { api, store, userId, botIds, prov } = await setup();
  await prov.provisionUser(userId);
  for (const b of botIds) await prov.addBot(userId, b);
  const out = await prov.deleteUser(userId);
  assert.equal(out.sandbox, 'deleted');
  assert.deepEqual(Object.values(out.bots), ['deleted', 'deleted']);
  assert.equal(out.profile, 'deleted');
  assert.equal(out.home, 'deleted');
  assert.equal(api.disks.size, 0);
  assert.equal(api.sandboxes.size, 0);
  assert.deepEqual(await store.getUser(userId), { id: userId, homeDiskId: null, profileDiskId: null, sandboxId: null });
  for (const b of botIds) assert.equal((await store.getBot(b)).diskId, null);
  assert.deepEqual(await prov.deleteUser(userId), { sandbox: 'none', bots: {}, profile: 'none', home: 'none' });
});

test('ownership guards: a recorded id that points at something we did not create is never deleted', async () => {
  const { api, store, userId, botIds, prov } = await setup({ nBots: 1 });
  await prov.provisionUser(userId);
  await prov.addBot(userId, botIds[0]);

  // A sandbox someone else created, recorded by mistake under our user.
  const foreign = await api.createSandbox({ name: 'not-ours', labels: { app: 'other' } });
  const ours = (await store.getUser(userId)).sandboxId;
  await store.updateUser(userId, { sandboxId: foreign.id });
  await assert.rejects(prov.deleteUser(userId), OwnershipError);
  assert.equal(api.sandboxes.get(foreign.id).status, 'running', 'foreign sandbox untouched');
  assert.equal(api.disks.size, 3, 'no disk deleted after the guard tripped');
  await store.updateUser(userId, { sandboxId: ours });

  // A disk with a different name recorded as the home disk.
  const other = await api.createDisk({ name: 'someone-elses-data' });
  const home = (await store.getUser(userId)).homeDiskId;
  await store.updateUser(userId, { homeDiskId: other.id });
  await assert.rejects(prov.deleteUser(userId), OwnershipError);
  assert.ok(api.disks.has(other.id), 'foreign disk kept');
  assert.ok(api.disks.has(home), 'real home disk kept too (records point elsewhere)');
});

test('removeBot unmounts the bot disk with a cold start and deletes it; other bots stay mounted', async () => {
  const { api, store, userId, botIds, prov } = await setup();
  await prov.provisionUser(userId);
  for (const b of botIds) await prov.addBot(userId, b);
  const gone = (await store.getBot(botIds[0])).diskId;
  assert.deepEqual(await prov.removeBot(userId, botIds[0]), { disk: 'deleted' });
  assert.ok(!api.disks.has(gone));
  const s = api.sandboxes.get((await store.getUser(userId)).sandboxId);
  assert.deepEqual(s.mounts.map((m) => m.path), [GUEST.home, GUEST.user, `${GUEST.bots}/${botIds[1]}`]);
  assert.equal((await store.getBot(botIds[0])).diskId, null);
});

test('runs of two bots share one wake-up; a mount change waits for running runs to finish', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const order = [];
  const { api, store, userId, botIds, prov } = await setup({
    onRun: async ({ argv }) => {
      order.push(`run:${argv[2].split('/').pop()}`);
      await gate;
      return { stdout: lines({ type: 'result', status: 'succeeded' }) };
    },
  });
  await prov.provisionUser(userId);
  for (const b of botIds) await prov.addBot(userId, b);
  api.forceStatus((await store.getUser(userId)).sandboxId, 'paused');
  const resumesBefore = ops(api).filter((o) => o === 'resumeSandbox').length;

  const runs = botIds.map((b) => prov.runBot(userId, b, { event: { kind: 'message', text: 'hi' } }));
  const extra = randomUUID();
  store.addBot(extra, userId);
  const add = prov.addBot(userId, extra).then(() => order.push('add'));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ops(api).filter((o) => o === 'resumeSandbox').length - resumesBefore, 1, 'one resume for both runs');
  assert.ok(!order.includes('add'), 'addBot waits while runs are in progress');
  release();
  await Promise.all([...runs, add]);
  assert.deepEqual(order.slice(-1), ['add']);
});

test('a bot of another user, a deleted bot, and bad ids are refused', async () => {
  const { store, userId, botIds, prov } = await setup({ nBots: 1 });
  await prov.provisionUser(userId);
  const otherUser = randomUUID();
  store.addUser(otherUser);
  await assert.rejects(prov.addBot(otherUser, botIds[0]), /not found for user/);
  await assert.rejects(prov.runBot(userId, botIds[0], { event: { kind: 'message' } }), /has no disk/);
  await assert.rejects(prov.provisionUser('../etc'), /lowercase uuid/);
  assert.throws(() => namesFor('Bad Prefix'), /name prefix/);
});

test('pauseUser pauses a running sandbox and resumeUser brings it back', async () => {
  const { api, store, userId, prov } = await setup({ nBots: 0 });
  await prov.provisionUser(userId);
  const { sandboxId } = await store.getUser(userId);
  assert.equal(await prov.pauseUser(userId), 'paused');
  assert.equal(api.sandboxes.get(sandboxId).status, 'paused');
  assert.equal(await prov.pauseUser(userId), 'paused');
  assert.equal(await prov.resumeUser(userId), 'running');
});

test('shellQuote quotes every argument so the shell interprets none of them', () => {
  assert.equal(shellQuote(['a', "it's", '$(x)']), `'a' 'it'\\''s' '$(x)'`);
  assert.throws(() => shellQuote([]), /non-empty/);
  assert.throws(() => shellQuote(['a\0b']), /NUL/);
});

test('the repro script dry-runs end to end on the fake: every step ok, nothing left behind', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const script = new URL('../scripts/provision-repro.mjs', import.meta.url).pathname;
  const { stdout } = await promisify(execFile)(process.execPath, [script, '--fake'], { env: { PATH: process.env.PATH } });
  const report = JSON.parse(stdout);
  assert.equal(report.ok, true, stdout);
  assert.deepEqual(report.leftBehind, []);
  assert.ok(report.steps.every((s) => s.ok));
  assert.deepEqual(report.deleted.bots && Object.values(report.deleted.bots), ['deleted', 'deleted']);
});

const CHANGES = new Set(['createDisk', 'createSandbox', 'startSandbox', 'stopSandbox', 'resumeSandbox', 'deleteSandbox', 'deleteDisk', 'putFile']);
const changesSince = (api, n) => ops(api).slice(n).filter((o) => CHANGES.has(o));
const up = { event: { kind: 'message', text: 'hi' } };

test('a disk recorded for the wrong owner or role stops every operation before any change', async () => {
  for (const role of ['home', 'profile', 'bot']) {
    const { api, store, userId, botIds, prov } = await setup();
    await prov.provisionUser(userId);
    await prov.addBot(userId, botIds[0]);
    const foreign = await api.createDisk({ name: `archie-h-${randomUUID()}` }); // another user's home disk
    if (role === 'home') await store.updateUser(userId, { homeDiskId: foreign.id });
    if (role === 'profile') await store.updateUser(userId, { profileDiskId: foreign.id });
    if (role === 'bot') await store.updateBot(botIds[0], { diskId: foreign.id });
    const { sandboxId } = await store.getUser(userId);
    const n = api.calls.length;
    await assert.rejects(prov.addBot(userId, botIds[1]), OwnershipError, role);
    await assert.rejects(prov.removeBot(userId, botIds[0]), OwnershipError, role);
    await assert.rejects(prov.deleteUser(userId), OwnershipError, role);
    await assert.rejects(prov.provisionUser(userId), OwnershipError, role);
    api.forceStatus(sandboxId, 'stopped');
    await assert.rejects(prov.runBot(userId, botIds[0], up), OwnershipError, role); // a cold start would mount it
    if (role === 'profile') await assert.rejects(prov.seedProfile(userId, 'index.md', 'x'), OwnershipError);
    // Also when the sandbox doesn't exist yet and would be created with the wrong disk.
    await store.updateUser(userId, { sandboxId: null });
    await assert.rejects(prov.provisionUser(userId), OwnershipError, role);
    assert.deepEqual(changesSince(api, n), [], role);
  }
});

test('deletion can be retried when some disks are already gone; a missing disk is never mounted', async () => {
  const { api, store, userId, botIds, prov } = await setup();
  await prov.provisionUser(userId);
  for (const b of botIds) await prov.addBot(userId, b);
  api.disks.delete((await store.getBot(botIds[0])).diskId);
  const n = api.calls.length;
  await assert.rejects(prov.removeBot(userId, botIds[1]), /no longer exists/);
  assert.deepEqual(changesSince(api, n), []);
  assert.deepEqual(await prov.removeBot(userId, botIds[0]), { disk: 'missing' });
  api.disks.delete((await store.getUser(userId)).homeDiskId);
  assert.equal((await prov.deleteUser(userId)).home, 'missing');
  assert.equal(api.disks.size, 0);
});

test('a start, create or resume that resolves as failed or with other mounts is an error, and no disk is deleted', async () => {
  const { api, store, userId, botIds, prov } = await setup();
  const realCreate = api.createSandbox;
  api.createSandbox = async (spec) => {
    const s = await realCreate(spec);
    api.forceStatus(s.id, 'failed');
    return { ...s, status: 'failed' };
  };
  await assert.rejects(prov.provisionUser(userId), /is failed, expected running/);
  const { sandboxId } = await store.getUser(userId);
  assert.ok(sandboxId, 'the failed sandbox is recorded');
  await prov.provisionUser(userId); // retry restarts the same one
  assert.equal(api.sandboxes.size, 1);
  assert.equal(api.sandboxes.get(sandboxId).status, 'running');
  await prov.addBot(userId, botIds[0]);

  const realStart = api.startSandbox;
  const failStart = async (id, o) => {
    const s = await realStart(id, o);
    api.forceStatus(id, 'failed');
    return { ...s, status: 'failed' };
  };
  api.startSandbox = failStart;
  await assert.rejects(prov.addBot(userId, botIds[1]), /is failed, expected running/);
  const { diskId } = await store.getBot(botIds[0]);
  await assert.rejects(prov.removeBot(userId, botIds[0]), /is failed, expected running/);
  assert.ok(api.disks.has(diskId), 'disk kept');
  assert.equal((await store.getBot(botIds[0])).diskId, diskId, 'record kept for a retry');
  api.startSandbox = async (id, o) => ({ ...(await realStart(id, o)), mounts: [] });
  await assert.rejects(prov.removeBot(userId, botIds[0]), /expected mounts/);
  assert.ok(api.disks.has(diskId));
  api.startSandbox = realStart;
  await prov.addBot(userId, botIds[1]); // the retry reuses the recorded disk
  assert.equal([...api.disks.values()].filter((d) => d.name === `archie-b-${botIds[1]}`).length, 1);

  api.forceStatus(sandboxId, 'paused');
  const realResume = api.resumeSandbox;
  api.resumeSandbox = async (id) => ({ ...(await realResume(id)), status: 'failed' });
  await assert.rejects(prov.runBot(userId, botIds[0], up), /is failed, expected running/);
});

test('addBot without a sandbox says so and creates nothing', async () => {
  const { api, store, userId, botIds, prov } = await setup();
  await assert.rejects(prov.addBot(userId, botIds[0]), /has no sandbox; call provisionUser first/);
  assert.equal(api.disks.size, 0);
  assert.equal((await store.getBot(botIds[0])).diskId, null);
});

test('onText that throws or rejects does not end the run early: the result arrives and a queued pause waits', async () => {
  let finish;
  const finished = new Promise((r) => { finish = r; });
  const { api, userId, botIds, prov } = await setup({ nBots: 1 });
  await prov.provisionUser(userId);
  await prov.addBot(userId, botIds[0]);
  const enc = new TextEncoder();
  api.run = async () => ({
    output: (async function* () {
      yield { stream: 'stdout', data: enc.encode(lines({ type: 'text', text: 'a' }, { type: 'text', text: 'b' })) };
      await finished;
      yield { stream: 'stdout', data: enc.encode(lines({ type: 'result', status: 'succeeded' })) };
    })(),
    wait: async () => ({ status: 'completed', exitCode: 0 }),
  });
  let calls = 0;
  const run = prov.runBot(userId, botIds[0], {
    ...up, onText: () => { calls += 1; if (calls === 1) throw new Error('slack is down'); return Promise.reject(new Error('later')); },
  });
  const n = api.calls.length;
  const pause = prov.pauseUser(userId);
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(!ops(api).slice(n).includes('pauseSandbox'), 'pause waits for the run');
  finish();
  const out = await run;
  assert.equal(calls, 2);
  assert.equal(out.result.status, 'succeeded');
  assert.equal(out.textError.message, 'slack is down');
  assert.equal(await pause, 'paused');
});

test('a broken connection holds the lock until the run is confirmed over, or its time limit has passed', async () => {
  for (const ending of ['confirmed', 'deadline']) {
    const { api, userId, botIds, prov } = await setup({ nBots: 1, settle: { graceMs: 150, retryMs: 10, callMs: 50 } });
    await prov.provisionUser(userId);
    await prov.addBot(userId, botIds[0]);
    let checks = 0;
    const seen = [];
    const t0 = Date.now();
    api.run = async (id, argv) => {
      if (argv[0] === 'archie-cc-run') {
        return { output: (async function* () { yield* []; throw new Error('socket closed'); })(), wait: () => new Promise(() => {}) };
      }
      seen.push(argv);
      checks += 1;
      const gone = ending === 'confirmed' && checks === 3;
      return { output: (async function* () {})(), wait: async () => ({ exitCode: gone ? 0 : 1 }) };
    };
    const n = api.calls.length;
    const run = prov.runBot(userId, botIds[0], { ...up, runId: 'run-abc', maxMs: 100 });
    const pause = prov.pauseUser(userId);
    let pausedAfter = null;
    const realPause = api.pauseSandbox;
    api.pauseSandbox = async (id) => { pausedAfter = checks; return realPause(id); };
    await assert.rejects(run, /socket closed/);
    await pause;
    assert.ok(ops(api).slice(n).includes('pauseSandbox'));
    assert.ok(pausedAfter >= 3, 'not released before the run was confirmed over');
    if (ending === 'confirmed') assert.equal(checks, 3);
    else assert.ok(Date.now() - t0 >= 245, 'held to the time limit');
    assert.match(seen[0].at(-2), /run-abc/);
  }
});

test('the end-of-run command ends the runner and a Claude Code in its own process group, and nothing else', { skip: process.platform !== 'linux' }, async () => {
  const { spawn, spawnSync } = await import('node:child_process');
  const { userInfo } = await import('node:os');
  const { api, userId, botIds, prov } = await setup({ nBots: 1, settle: { graceMs: 0, retryMs: 10 } });
  await prov.provisionUser(userId);
  await prov.addBot(userId, botIds[0]);
  let cmd;
  api.run = async (id, argv) => {
    if (argv[0] === 'archie-cc-run') throw new Error('lost');
    cmd = argv;
    return { output: (async function* () {})(), wait: async () => ({ exitCode: 0 }) };
  };
  const runId = randomUUID();
  await assert.rejects(prov.runBot(userId, botIds[0], { ...up, runId }), /lost/);

  const idle = (...args) => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', ...args], { stdio: 'ignore', detached: true });
  const kids = [idle('--run-id', runId), idle(`archie-bot run ${runId}, now.`), idle('--run-id', `${runId}0`)];
  const exits = kids.map((k) => new Promise((r) => { k.once('exit', (code, sig) => r(sig)); }));
  await Promise.all(kids.map((k) => new Promise((r) => { k.once('spawn', r); })));
  await new Promise((r) => setTimeout(r, 200));
  try {
    const argv = [...cmd.slice(0, -1), userInfo().username];
    const r = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(await Promise.all(exits.slice(0, 2)), ['SIGTERM', 'SIGTERM']);
    assert.equal(kids[2].exitCode ?? kids[2].signalCode, null, 'a run with a longer id is untouched');
  } finally {
    kids[2].kill();
  }
});

test('gateVerdict needs evidence from this run, on mounted disks, with every step shown', () => {
  const steps = Object.fromEntries([...GATE_ALLOWED.map((s) => [s, 'worked']), ...GATE_DENIED.map((s) => [s, 'denied'])]);
  const ev = (o = {}) => JSON.stringify({ nonce: 'n', layout: 'mounted', steps, ...o });
  const verdict = (evidence, exitCode = 0) => gateVerdict({ exitCode, evidence, nonce: 'n' }).passed;
  assert.equal(verdict(ev()), true);
  assert.equal(verdict(''), false, 'exit 0 with no test run');
  assert.equal(verdict(ev(), 1), false);
  assert.equal(verdict(ev({ nonce: 'old' })), false);
  assert.equal(verdict(ev({ layout: 'temp' })), false);
  for (const s of Object.keys(steps)) assert.equal(verdict(ev({ steps: { ...steps, [s]: undefined } })), false, s);
});
