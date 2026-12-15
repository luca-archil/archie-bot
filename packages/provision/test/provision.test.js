import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  createProvisioner, createMemoryStore, OwnershipError, GUEST, RUN_USER, DEFAULT_NETWORK, namesFor, shellQuote,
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
    { diskId: user.profileDiskId, path: GUEST.user },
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
