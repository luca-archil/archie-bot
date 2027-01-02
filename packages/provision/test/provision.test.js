import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { userInfo } from 'node:os';
import {
  createProvisioner, createMemoryStore, OwnershipError, UnresolvedRunError, gateVerdict, channelVerdict, CHANNEL_DENIED, CHANNEL_PROBES, toolsVerdict, TOOLS_CHECKS, AFTER_PAUSE, HOLDING, hasOldTool, withOldTool, pauseVerdict, GATE_ALLOWED, GATE_DENIED, GATE_PROBES, GUEST, RUN_USER, DEFAULT_NETWORK, IMAGES_WITHOUT_NO_WEB, namesFor, shellQuote,
} from '../src/index.js';
import { sending } from '../src/locks.js';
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

  const { argv: full, opts } = seen[0];
  const [bin, verb, handle, user2, ...argv] = full;
  assert.deepEqual([bin, verb, user2], ['/opt/archie/bin/run-group', 'start', RUN_USER.name]);
  assert.match(handle, /^[0-9a-f-]{36}$/);
  assert.ok(!JSON.stringify(argv).includes(handle), 'the handle is not in anything the bot sees');
  assert.deepEqual(seen[1].argv, [bin, 'end', handle], 'the run is ended and confirmed, also after a normal exit');
  assert.equal(out.unresolved, false);
  const botDir = `${GUEST.bots}/${botIds[0]}`;
  assert.deepEqual([...argv.slice(0, 2), argv[3], ...argv.slice(5, 7)], ['sh', '-c', 'keep', botDir, '{"keep":"r1"}'], 'a copy of its files comes first');
  assert.deepEqual(argv.slice(7), ['archie-cc-run', '--bot-dir', botDir, '--user-dir', GUEST.user, '--home-dir', GUEST.home,
    '--event', JSON.stringify(event), '--max-ms', '600000', '--run-id', 'r1', '--files-dir', `/var/lib/archie-channel/${botIds[0]}`, '--max-turns', '5']);
  assert.ok(!('input' in opts));
  assert.equal(opts.user, 'root');
  assert.equal(opts.cwd, '/');
  assert.equal(opts.timeoutSeconds, 660);
});

test('runBot: a session goes on, or a copy of it does', async () => {
  const seen = [];
  const { userId, botIds, prov } = await setup({ onRun: async ({ argv }) => { if (argv.includes('archie-cc-run')) seen.push(argv); return { stdout: lines({ type: 'result', status: 'succeeded', reply: 'ok', sessionId: 's1' }) }; } });
  await prov.provisionUser(userId);
  await prov.addBot(userId, botIds[0]);
  for (const o of [{}, { fork: true }, { resumeSessionId: 's1' }, { resumeSessionId: 's1', fork: true }]) await prov.runBot(userId, botIds[0], { event: { kind: 'message', text: 'hi' }, runId: 'r1', ...o });
  assert.deepEqual(seen.map((argv) => argv.filter((x) => ['--resume', 's1', '--fork'].includes(x))), [[], [], ['--resume', 's1'], ['--resume', 's1', '--fork']]);
});

test('runBot: a bot kept from the web is started that way, as it is once the machine is awake, and never on an image that can\'t do it', async () => {
  const seen = [];
  const { api, store, userId, botIds, prov } = await setup({ onRun: async ({ argv }) => { if (argv.includes('archie-cc-run')) seen.push(argv); return { stdout: lines({ type: 'result', status: 'succeeded', reply: 'ok', sessionId: 's1' }) }; } });
  await prov.provisionUser(userId);
  for (const id of botIds.slice(0, 2)) await prov.addBot(userId, id);
  const run = (id, o) => prov.runBot(userId, id, { event: { kind: 'message', text: '--no-web' }, runId: 'r1', ...o });
  await run(botIds[0]);
  assert.ok(!seen.at(-1).includes('--no-web'));
  const { sandboxId, sandboxImageId } = await store.getUser(userId);
  api.forceStatus(sandboxId, 'paused');
  const { resumeSandbox } = api;
  api.resumeSandbox = (...a) => { store.bots.get(botIds[0]).noWeb = true; return resumeSandbox.apply(api, a); };
  await run(botIds[0]);
  assert.ok(seen.at(-1).includes('--no-web'), 'turned off while the machine was waking');
  await run(botIds[1]);
  assert.ok(!seen.at(-1).includes('--no-web'), 'for that bot only');
  await run(botIds[1], { noWeb: true });
  assert.ok(seen.at(-1).includes('--no-web'), 'for one run, of a bot that may search');
  for (const old of IMAGES_WITHOUT_NO_WEB) {
    await store.updateUser(userId, { sandboxImageId: old });
    await assert.rejects(run(botIds[0]), /can’t keep a bot from the web/);
    await assert.rejects(run(botIds[1], { noWeb: true }), /can’t keep a bot from the web/);
  }
  assert.equal(seen.length, 4);
  await store.updateUser(userId, { sandboxImageId });
});

test('runBot: searching the web turned off as late as the caller\'s last question: nothing starts with it, nor when a request is sent again; the next try goes without', async () => {
  const started = [];
  const { store, userId, botIds: [a], prov } = await setup({ onRun: async ({ argv }) => {
    if (argv[1] !== 'start') return { exitCode: 0 };
    for (let i = 0; i < 2; i++) await sending.getStore().check(); // as archil.js does right before each request: the first got a clear no here
    started.push(argv);
    return { stdout: lines({ type: 'result', status: 'succeeded' }) };
  } });
  await prov.provisionUser(userId);
  await prov.addBot(userId, a);
  const run = (o) => prov.runBot(userId, a, { event: { kind: 'message', text: 'hi' }, ...o });
  for (const inChannel of [false, true]) {
    for (const last of [1, 2, 3]) { // before the first request is prepared, right before it, and before it is sent again
      store.bots.get(a).noWeb = false;
      let asked = 0;
      await assert.rejects(run({ inChannel, ready: async () => { asked += 1; await null; if (asked === last) store.bots.get(a).noWeb = true; } }), (err) => err instanceof UnresolvedRunError && !err.started);
      assert.deepEqual([asked, started.length, await store.listLaunches(userId)], [last, 0, []]);
    }
    assert.equal((await run({ inChannel })).result.status, 'succeeded');
    assert.ok(started.pop().includes('--no-web'));
  }
  // Turned on meanwhile: this one goes on without.
  assert.equal((await run({ ready: async () => { store.bots.get(a).noWeb = false; } })).result.status, 'succeeded');
  assert.ok(started.pop().includes('--no-web'));
});

test('runBot: what the caller has to ask after everything else is asked last, each time, and its no holds', async () => {
  const order = [];
  let sent = 0;
  const { store, userId, botIds: [a], prov } = await setup({ onRun: async ({ argv }) => {
    if (argv[1] !== 'start') return { exitCode: 0 };
    await sending.getStore().check();
    sent += 1;
    return { stdout: lines({ type: 'result', status: 'succeeded' }) };
  } });
  await prov.provisionUser(userId);
  await prov.addBot(userId, a);
  const { getBot } = store;
  store.getBot = async (...x) => { order.push('bot'); return getBot.apply(store, x); };
  for (const no of [1, 2]) {
    let asked = 0;
    const last = async () => { order.push('last'); asked += 1; if (asked === no) throw new Error('forgotten'); };
    await assert.rejects(prov.runBot(userId, a, { event: { kind: 'message', text: 'hi' }, ready: async () => { order.push('ready'); return last; } }), /forgotten/);
    assert.deepEqual([asked, sent], [no, 0]);
    assert.deepEqual(order.splice(0).slice(-3), ['ready', 'bot', 'last']);
  }
});

test('runBot: files go to the input of the run, never into its arguments', async () => {
  const seen = [];
  const { store, userId, botIds, prov } = await setup({ onRun: async ({ argv, opts }) => { seen.push({ argv, opts }); return { stdout: lines({ type: 'result', status: 'succeeded', reply: 'ok', sessionId: 's1' }) }; } });
  await prov.provisionUser(userId);
  await prov.addBot(userId, botIds[0]);
  assert.ok(await store.getUser(userId));
  const files = [{ name: 'cat.png', type: 'image/png', own: true, bytes: Buffer.from('CAT') }, { name: 'b', why: 'gone' }];
  await prov.runBot(userId, botIds[0], { event: { kind: 'message', text: 'x' }, files, runId: 'r1' });
  assert.ok(seen[0].argv.includes('--files') && !/cat\.png|CAT/.test(seen[0].argv.join(' ')));
  assert.equal(seen[0].opts.input.toString(), '[{"name":"cat.png","type":"image/png","own":true,"size":3},{"name":"b","own":false,"why":"gone"}]\nCAT');
});

test('runBot: a stopped or failed sandbox is cold-started; no result line gives runnerError', async () => {
  const { api, store, userId, botIds, prov } = await setup({
    onRun: async ({ argv }) => (argv[1] === 'end' ? {} : { stdout: 'not json\n', stderr: 'archie-cc-run: --event is required\n', exitCode: 2 }),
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
  assert.deepEqual(await store.getUser(userId), { id: userId, homeDiskId: null, profileDiskId: null, sharedDiskId: null, sandboxId: null, sandboxImageId: null });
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

const FOLDER = { id: '00000000-0000-4000-8000-00000000000a', name: 'plans' };
const isAttach = (argv) => argv[0] === 'node' && argv[2].includes('--bind');

test('shared folders: one disk per person, mounted next to the bots\' disks; a bot with one gets it attached before its run and is told', async () => {
  const seen = [];
  let failed = [];
  const { api, store, userId, botIds: [a, b], prov } = await setup({ onRun: async ({ argv }) => {
    seen.push(argv);
    return { stdout: isAttach(argv) ? JSON.stringify({ failed }) : lines({ type: 'result', status: 'succeeded' }) };
  } });
  await prov.provisionUser(userId);
  for (const x of [a, b]) await prov.addBot(userId, x);
  const run = async (bot, o) => {
    seen.length = 0;
    await prov.runBot(userId, bot, { event: { kind: 'message', text: 'hi' }, ...o });
    const start = seen.find((x) => x[1] === 'start');
    return { attached: seen.filter(isAttach).map((x) => [x[3], x[4], JSON.parse(x[5])]), text: JSON.parse(start[start.indexOf('--event') + 1]).text, first: isAttach(seen[0]) };
  };
  assert.deepEqual(await run(a), { attached: [], text: 'hi', first: false }, 'nothing of this for a person without any');

  await prov.addShared(userId);
  await prov.addShared(userId);
  const user = await store.getUser(userId);
  assert.equal(api.disks.get(user.sharedDiskId).name, `archie-f-${userId}`);
  assert.equal(ops(api).filter((o) => o === 'createDisk').length, 5, 'made once');
  assert.deepEqual(api.sandboxes.get(user.sandboxId).mounts.filter((m) => m.path === GUEST.shared), [{ diskId: user.sharedDiskId, path: GUEST.shared, readOnly: false }]);

  store.folders.set(a, [FOLDER]);
  const had = await run(a);
  assert.deepEqual([had.attached, had.first], [[[`${GUEST.bots}/${a}`, GUEST.shared, [FOLDER]]], true]);
  assert.match(had.text, /^hi\n\n\[.*shared\/plans\//);
  assert.deepEqual(await run(b), { attached: [[`${GUEST.bots}/${b}`, GUEST.shared, []]], text: 'hi', first: true }, 'what it had before is taken away');
  assert.equal((await run(a, { inChannel: true })).text, 'hi', 'where others read along it has no files, and isn\'t told of any');
  failed = ['plans'];
  assert.match((await run(a)).text, /can't be opened right now: plans/);
});

test('shared folders: what a bot may no longer use can\'t be taken away: it doesn\'t start', async () => {
  const seen = [];
  const { userId, botIds: [a], prov } = await setup({ onRun: async ({ argv }) => { seen.push(argv); return isAttach(argv) ? { exitCode: 1 } : {}; } });
  await prov.provisionUser(userId);
  await prov.addBot(userId, a);
  await prov.addShared(userId);
  await assert.rejects(prov.runBot(userId, a, { event: { kind: 'message', text: 'hi' } }), /attaching shared folders exited 1/);
  assert.equal(seen.some((x) => x[1] === 'start'), false);
});

test('shared folders: a bot taken out of one while its run is being prepared doesn\'t start with it; the next try goes without', async () => {
  const seen = [];
  let meanwhile = () => {};
  const { store, userId, botIds: [a], prov } = await setup({ onRun: async ({ argv }) => {
    if (argv[1] === 'start') await sending.getStore().check(); // as archil.js does right before the request
    seen.push(argv);
    if (!isAttach(argv)) return { stdout: lines({ type: 'result', status: 'succeeded' }) };
    meanwhile(); // the list was read, and the program is at work
    return { stdout: JSON.stringify({ failed: [] }) };
  } });
  await prov.provisionUser(userId);
  await prov.addBot(userId, a);
  await prov.addShared(userId);
  store.folders.set(a, [FOLDER]);
  const run = (o) => prov.runBot(userId, a, { event: { kind: 'message', text: 'hi' }, ...o });
  meanwhile = () => store.folders.set(a, []);
  const refused = (err) => err instanceof UnresolvedRunError && !err.started; // what the worker tries again
  await assert.rejects(run(), refused);
  assert.equal(seen.some((x) => x[1] === 'start'), false);
  assert.deepEqual(await store.listLaunches(userId), []);
  meanwhile = () => {};
  seen.length = 0;
  assert.equal((await run()).result.status, 'succeeded');
  assert.deepEqual(seen.filter(isAttach).map((x) => JSON.parse(x[5])), [[]]);

  // As late as the caller's own last question, which may take a while: in the first one, and in the one right before the request.
  for (const last of [1, 2]) {
    store.folders.set(a, [FOLDER]);
    seen.length = 0;
    let asked = 0;
    await assert.rejects(run({ ready: async () => { asked += 1; await null; if (asked === last) store.folders.set(a, []); } }), refused);
    assert.equal(asked, last);
    assert.equal(seen.some((x) => x[1] === 'start'), false);
    assert.deepEqual(await store.listLaunches(userId), []);
  }

  // Where others read along they are closed to the run: nothing is asked after the caller's last question.
  store.folders.set(a, [FOLDER]);
  assert.equal((await run({ inChannel: true, ready: async () => { store.folders.set(a, []); } })).result.status, 'succeeded');
});

test('shared folders: making the disk is finished by the next try if it broke off before it was mounted', async () => {
  const { api, store, userId, botIds: [a], prov } = await setup();
  await prov.provisionUser(userId);
  await prov.addBot(userId, a);
  const { startSandbox } = api;
  api.startSandbox = async () => { throw Object.assign(new Error('no'), { status: 400 }); };
  await assert.rejects(prov.addShared(userId));
  api.startSandbox = startSandbox;
  await prov.addShared(userId);
  const user = await store.getUser(userId);
  assert.equal([...api.disks.values()].filter((d) => d.name.startsWith('archie-f-')).length, 1);
  assert.ok(api.sandboxes.get(user.sandboxId).mounts.some((m) => m.diskId === user.sharedDiskId));
});

test('shared folders: deleting one erases that folder only, as the bots\' user; a failure is said; the account\'s deletion takes the disk', async () => {
  const seen = [];
  let gone = true;
  const { api, userId, botIds: [a], prov } = await setup({ onRun: async ({ argv }) => { seen.push(argv); return { stdout: JSON.stringify({ gone }) }; } });
  await prov.provisionUser(userId);
  await prov.addBot(userId, a);
  await prov.eraseShared(userId, FOLDER.id);
  assert.equal(seen.length, 0, 'there is no disk yet');
  await prov.addShared(userId);
  await prov.eraseShared(userId, FOLDER.id);
  assert.deepEqual([seen[0].slice(0, 3), seen[0].slice(-2)], [['setpriv', '--reuid', '1001'], [GUEST.shared, FOLDER.id]]);
  gone = false;
  await assert.rejects(prov.eraseShared(userId, FOLDER.id), /deleting a shared folder/);
  await assert.rejects(prov.eraseShared(userId, '../x'), TypeError);
  assert.equal((await prov.deleteUser(userId)).shared, 'deleted');
  assert.equal(api.disks.size, 0);
});

test('runs of two bots share one wake-up; a mount change waits for running runs to finish', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const order = [];
  const { api, store, userId, botIds, prov } = await setup({
    onRun: async ({ argv }) => {
      if (argv[1] === 'end') return {};
      order.push(`run:${argv[6].split('/').pop()}`);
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

test('the repro script dry-runs end to end, stops the sandbox and reports its retained disks', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const script = new URL('../scripts/provision-repro.mjs', import.meta.url).pathname;
  const { stdout } = await promisify(execFile)(process.execPath, [script, '--fake'], { env: { PATH: process.env.PATH } });
  const report = JSON.parse(stdout);
  assert.equal(report.ok, true, stdout);
  assert.ok(report.steps.every((s) => s.ok));
  assert.equal(report.steps.at(-1).step, 'stop rehearsal sandbox');
  assert.equal(new Set(report.retainedDiskIds).size, 4);
  assert.ok(report.sandboxId);
});

const CHANGES = new Set(['createDisk', 'createSandbox', 'startSandbox', 'stopSandbox', 'resumeSandbox', 'deleteSandbox', 'deleteDisk', 'putFile']);
const changesSince = (api, n) => ops(api).slice(n).filter((o) => CHANGES.has(o));
const ended = (exitCode) => ({ output: (async function* () {})(), wait: async () => ({ exitCode }) });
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
    await store.updateUser(userId, { sandboxId: null, sandboxImageId: null });
    await assert.rejects(prov.provisionUser(userId), OwnershipError, role);
    assert.deepEqual(changesSince(api, n), [], role);
  }
});

// The hosting data disk holds the pre-migration database dump (deploy/pre-migration-backup.js), unsealed: a record
// pointing a bot, home or profile slot at it, or at any hosting disk, is refused before any sandbox could mount it.
test('a hosting disk (data, backups, keeper, live or test) is never mounted into a bot sandbox', async () => {
  const hosting = ['archie-data', 'archie-backups', 'archie-keeper', 'archie-restore-data', 'archie-test-rehearsal1-data'];
  for (const name of hosting) for (const role of ['home', 'profile', 'bot']) {
    const { api, store, userId, botIds, prov } = await setup();
    await prov.provisionUser(userId);
    await prov.addBot(userId, botIds[0]);
    const disk = await api.createDisk({ name });
    if (role === 'home') await store.updateUser(userId, { homeDiskId: disk.id });
    if (role === 'profile') await store.updateUser(userId, { profileDiskId: disk.id });
    if (role === 'bot') await store.updateBot(botIds[0], { diskId: disk.id });
    const { sandboxId } = await store.getUser(userId);
    const n = api.calls.length;
    await assert.rejects(prov.addBot(userId, botIds[1]), OwnershipError, `${name} ${role}`);
    await assert.rejects(prov.provisionUser(userId), OwnershipError, `${name} ${role}`);
    api.forceStatus(sandboxId, 'stopped');
    await assert.rejects(prov.runBot(userId, botIds[0], up), OwnershipError, `${name} ${role}`);
    await store.updateUser(userId, { sandboxId: null, sandboxImageId: null });
    await assert.rejects(prov.provisionUser(userId), OwnershipError, `${name} ${role}`);
    assert.deepEqual(changesSince(api, n), [], `${name} ${role}`);
    assert.ok(!(await api.listSandboxes?.() ?? []).some((s) => s.mounts.some((m) => m.diskId === disk.id)), `${name} ${role}`);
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
  api.run = async (id, argv) => (argv[1] === 'end' ? ended(0) : {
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

const QUICK = { settle: { waitMs: 60, retryMs: 10, callMs: 30 } };
const broken = () => ({ output: (async function* () { yield* []; throw new Error('socket closed'); })(), wait: () => new Promise(() => {}) });

test('a broken connection: the run is ended by its handle and confirmed before a queued pause goes ahead', async () => {
  const { api, userId, botIds, prov } = await setup({ nBots: 1, ...QUICK });
  await prov.provisionUser(userId);
  await prov.addBot(userId, botIds[0]);
  const ends = [];
  let started;
  api.run = async (id, argv) => {
    if (argv[1] === 'start') { started = argv[2]; return broken(); }
    ends.push(argv[2]);
    return ended(ends.length === 3 ? 0 : 1);
  };
  let endsAtPause = null;
  const realPause = api.pauseSandbox;
  api.pauseSandbox = async (id) => { endsAtPause = ends.length; return realPause(id); };
  const run = prov.runBot(userId, botIds[0], up);
  const pause = prov.pauseUser(userId);
  await assert.rejects(run, /socket closed/);
  assert.equal(await pause, 'paused');
  assert.equal(endsAtPause, 3);
  assert.deepEqual(new Set(ends), new Set([started]));
});

test('a run that cannot be confirmed over blocks every change until it is, however long that takes', async () => {
  const { api, store, userId, botIds, prov } = await setup(QUICK);
  await prov.provisionUser(userId);
  for (const b of botIds) await prov.addBot(userId, b);
  const { sandboxId } = await store.getUser(userId);
  const realRun = api.run;
  const realGet = api.getSandbox;
  let lost;
  api.run = async (id, argv) => {
    if (argv[1] !== 'start') throw new Error('unreachable');
    lost = argv[2];
    api.getSandbox = async () => { throw new Error('unreachable'); };
    return broken();
  };
  await assert.rejects(prov.runBot(userId, botIds[0], up), (err) => err instanceof UnresolvedRunError && /socket closed/.test(err.cause.message));
  await new Promise((r) => setTimeout(r, 100)); // well past waitMs: time alone settles nothing

  api.getSandbox = realGet; // back, but the run is still alive
  const ends = [];
  api.run = async (id, argv) => {
    if (argv[1] === 'end') { ends.push(argv[2]); return ended(argv[2] === lost ? 1 : 0); }
    return realRun(id, argv);
  };
  const n = api.calls.length;
  for (const op of [() => prov.pauseUser(userId), () => prov.addBot(userId, botIds[1]), () => prov.removeBot(userId, botIds[1]),
    () => prov.deleteUser(userId), () => prov.provisionUser(userId), () => prov.runBot(userId, botIds[0], up)]) {
    await assert.rejects(op(), UnresolvedRunError);
  }
  assert.deepEqual(changesSince(api, n), []);
  assert.equal((await prov.runBot(userId, botIds[1], up)).unresolved, false, 'another bot can still run');

  // Paused meanwhile (Archil's idle timer): its processes are frozen, not gone, so it is resumed and ended.
  api.forceStatus(sandboxId, 'paused');
  api.run = async (id, argv) => { ends.push(argv[2]); return ended(0); };
  assert.equal(await prov.pauseUser(userId), 'paused');
  assert.equal(ends.at(-1), lost);
  assert.deepEqual(changesSince(api, n), ['resumeSandbox']);
});

test('an unresolved run is settled when its sandbox is down; a result that arrived is still returned', async () => {
  const { api, store, userId, botIds, prov } = await setup({ nBots: 1, ...QUICK });
  await prov.provisionUser(userId);
  await prov.addBot(userId, botIds[0]);
  const enc = new TextEncoder();
  api.run = async (id, argv) => {
    if (argv[1] === 'end') throw new Error('unreachable');
    return { output: (async function* () { yield { stream: 'stdout', data: enc.encode(lines({ type: 'result', status: 'succeeded' })) }; })(), wait: async () => ({ exitCode: 0 }) };
  };
  const out = await prov.runBot(userId, botIds[0], up);
  assert.equal(out.result.status, 'succeeded');
  assert.equal(out.unresolved, true);
  await assert.rejects(prov.deleteUser(userId), UnresolvedRunError);
  api.forceStatus((await store.getUser(userId)).sandboxId, 'failed');
  assert.equal((await prov.deleteUser(userId)).sandbox, 'deleted');
});

test('a provisioner restarted mid-run still blocks changes until that run is confirmed over', async () => {
  const { api, store, userId, botIds, prov } = await setup(QUICK);
  const image = api.calls.length;
  await prov.provisionUser(userId);
  for (const b of botIds) await prov.addBot(userId, b);
  const { sandboxId } = await store.getUser(userId);
  const realRun = api.run;
  let launched;
  let onRecord;
  const started = new Promise((resolve) => {
    api.run = async (id, argv) => {
      [launched, onRecord] = [argv[2], await store.listLaunches(userId)];
      resolve();
      return new Promise(() => {}); // the first worker dies here, with the exec's fate unknown
    };
  });
  prov.runBot(userId, botIds[0], { ...up, runId: 'lost-run' });
  await started;
  const [{ leaseId, ...record }] = onRecord;
  assert.deepEqual([onRecord.length, record], [1, { handle: launched, userId, botId: botIds[0], sandboxId, runId: 'lost-run' }], 'recorded before the exec');
  assert.match(leaseId, /^[0-9a-f-]{36}$/);

  const { imageId } = api.calls.slice(image).find((c) => c[0] === 'createSandbox')[1];
  const prov2 = createProvisioner({ api, store, imageId, ...QUICK });
  const ends = [];
  let alive = true;
  api.run = async (id, argv) => {
    if (argv[1] !== 'end') return realRun(id, argv);
    ends.push([id, argv[2]]);
    return ended(alive && argv[2] === launched ? 1 : 0);
  };
  const n = api.calls.length;
  for (const op of [() => prov2.pauseUser(userId), () => prov2.addBot(userId, botIds[1]), () => prov2.removeBot(userId, botIds[0]),
    () => prov2.deleteUser(userId), () => prov2.provisionUser(userId), () => prov2.seedProfile(userId, 'index.md', 'x'),
    () => prov2.runBot(userId, botIds[0], up)]) {
    await assert.rejects(op(), UnresolvedRunError);
  }
  assert.deepEqual(changesSince(api, n), []);
  assert.deepEqual(ends[0], [sandboxId, launched]);

  alive = false;
  assert.equal(await prov2.pauseUser(userId), 'paused');
  assert.deepEqual(await store.listLaunches(userId), []);
});

test('a run is settled only by the sandbox it was launched in, not by the one recorded now', async () => {
  const { api, store, userId, botIds, prov } = await setup({ nBots: 1, ...QUICK });
  await prov.provisionUser(userId);
  await prov.addBot(userId, botIds[0]);
  const { sandboxId } = await store.getUser(userId);
  const handle = randomUUID();
  await store.addLaunch({ handle, userId, botId: botIds[0], sandboxId, runId: 'r-old' });
  const asked = [];
  api.run = async (id, argv) => { asked.push([id, argv[2]]); return ended(id === sandboxId ? 1 : 0); };
  for (const now of [null, randomUUID()]) { // the association was cleared, or points at a sandbox that doesn't exist
    await store.updateUser(userId, { sandboxId: now });
    await assert.rejects(prov.provisionUser(userId), UnresolvedRunError);
    await assert.rejects(prov.deleteUser(userId), UnresolvedRunError);
    api.forceStatus(sandboxId, 'paused'); // frozen, not over, and not ours to resume under this association
    await assert.rejects(prov.deleteUser(userId), UnresolvedRunError);
    api.forceStatus(sandboxId, 'running');
  }
  assert.ok(asked.length > 0 && asked.every(([id, h]) => id === sandboxId && h === handle));
  assert.equal(api.disks.size, 3);
  await store.updateUser(userId, { sandboxId });
  api.forceStatus(sandboxId, 'stopped'); // shut down: that does settle it
  assert.equal((await prov.deleteUser(userId)).sandbox, 'deleted');
  assert.deepEqual(await store.listLaunches(userId), []);
});

test('nothing is launched if it cannot be recorded; a record that cannot be cleared leaves the run unresolved', async () => {
  const { api, store, userId, botIds, prov } = await setup({ nBots: 1, ...QUICK, onRun: async () => ({ stdout: lines({ type: 'result', status: 'succeeded' }) }) });
  await prov.provisionUser(userId);
  await prov.addBot(userId, botIds[0]);
  const { addLaunch, removeLaunch } = store;
  const n = api.calls.length;
  store.addLaunch = async () => { throw new Error('db down'); };
  await assert.rejects(prov.runBot(userId, botIds[0], up), /db down/);
  assert.ok(!ops(api).slice(n).includes('run'));
  store.addLaunch = addLaunch;
  store.removeLaunch = async () => { throw new Error('db down'); };
  const out = await prov.runBot(userId, botIds[0], up);
  assert.deepEqual([out.result.status, out.unresolved], ['succeeded', true]);
  await assert.rejects(prov.pauseUser(userId), UnresolvedRunError);
  store.removeLaunch = removeLaunch;
  assert.equal(await prov.pauseUser(userId), 'paused');
});

test('a paused sandbox with the wrong mounts or disks is never resumed; provisionUser remounts it', async () => {
  const { api, store, userId, botIds, prov } = await setup({ nBots: 1 });
  await prov.provisionUser(userId);
  await prov.addBot(userId, botIds[0]);
  const { sandboxId } = await store.getUser(userId);
  const s = api.sandboxes.get(sandboxId);
  const good = s.mounts;
  const foreign = await api.createDisk({ name: `archie-b-${randomUUID()}` });
  s.mounts = good.map((m, i) => (i === 2 ? { ...m, diskId: foreign.id } : m));
  s.status = 'paused';
  const n = api.calls.length;
  await assert.rejects(prov.runBot(userId, botIds[0], up), /expected mounts/);
  await assert.rejects(prov.resumeUser(userId), /expected mounts/);
  // The records agree with the sandbox, but the disk isn't this bot's.
  const { diskId } = await store.getBot(botIds[0]);
  await store.updateBot(botIds[0], { diskId: foreign.id });
  await assert.rejects(prov.resumeUser(userId), OwnershipError);
  assert.deepEqual(changesSince(api, n), [], 'no resume');
  await store.updateBot(botIds[0], { diskId });
  await prov.provisionUser(userId);
  assert.deepEqual(api.sandboxes.get(sandboxId).mounts, good);
  assert.deepEqual(changesSince(api, n), ['stopSandbox', 'startSandbox']);
  for (const status of ['pending', 'pausing', 'stopping']) {
    api.forceStatus(sandboxId, status);
    await assert.rejects(prov.provisionUser(userId), new RegExp(`is ${status}; try again`));
  }
});

// Needs root and cgroup v2: passwordless sudo, as on GitHub's runners. There (CI set) it must run.
const canSudo = spawnSync('sudo', ['-n', 'true']).status === 0;
test('run-group on real cgroups: ends detached, unmarked descendants, spares other runs, refuses a late start', { skip: !canSudo && !process.env.CI && 'needs passwordless sudo' }, async () => {
  const script = new URL('../sandbox/run-group', import.meta.url).pathname;
  const me = userInfo().username;
  const group = (...args) => spawnSync('sudo', ['-n', 'sh', script, ...args], { encoding: 'utf8', timeout: 20_000 });
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; } };
  const [mine, other, late] = [randomUUID(), randomUUID(), randomUUID()];
  // The first process exits at once and leaves a child in a new session with an empty environment.
  const orphan = 'env -i setsid sleep 300 >/dev/null 2>&1 & echo $!; id -un';
  try {
    const start = (h) => {
      const r = group('start', h, me, 'sh', '-c', orphan);
      assert.equal(r.status, 0, r.stderr);
      const [pid, user] = r.stdout.trim().split('\n');
      assert.equal(user, me, 'privileges dropped');
      assert.ok(alive(Number(pid)));
      return Number(pid);
    };
    const a = start(mine);
    const b = start(other);
    const r = group('end', mine);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(alive(a), false, 'the descendant is gone');
    assert.equal(alive(b), true, 'the other run is untouched');
    assert.equal(group('end', mine).status, 0, 'ending twice is fine');
    assert.equal(group('end', late).status, 0);
    const refused = group('start', late, me, 'echo', 'ran');
    assert.equal(refused.status, 75, refused.stderr);
    assert.equal(refused.stdout, '');
  } finally {
    group('end', other);
  }
});

test('gateVerdict needs evidence from this run, on mounted disks, with every step shown', () => {
  const steps = Object.fromEntries([...GATE_ALLOWED.map((s) => [s, 'worked']), ...GATE_DENIED.map((s) => [s, 'denied'])]);
  const probes = Object.fromEntries(Object.entries(GATE_PROBES).map(([w, p]) => [w, Object.fromEntries(Object.entries(p).map(([k, v]) => [k, v[0]]))]));
  const ev = (o = {}) => JSON.stringify({ nonce: 'n', layout: 'mounted', steps, probes, ...o });
  const verdict = (evidence, exitCode = 0) => gateVerdict({ exitCode, evidence, nonce: 'n' }).passed;
  assert.equal(verdict(ev()), true);
  assert.equal(verdict(''), false, 'exit 0 with no test run');
  assert.equal(verdict(ev(), 1), false);
  assert.equal(verdict(ev({ nonce: 'old' })), false);
  assert.equal(verdict(ev({ layout: 'temp' })), false);
  for (const s of Object.keys(steps)) assert.equal(verdict(ev({ steps: { ...steps, [s]: undefined } })), false, s);
  assert.equal(verdict(ev({ probes: undefined })), false);
  for (const [w, p] of Object.entries(probes)) {
    for (const k of Object.keys(p)) assert.equal(verdict(ev({ probes: { ...probes, [w]: { ...p, [k]: 'other' } } })), false, `${w} ${k}`);
  }
});

test('channelVerdict needs evidence of its own, with everything of the bot shown closed and shown to be there', () => {
  const steps = { 'channel own Write': 'worked', ...Object.fromEntries(CHANNEL_DENIED.map((s) => [s, 'denied'])) };
  const probes = Object.fromEntries(Object.entries(CHANNEL_PROBES).map(([w, p]) => [w, Object.fromEntries(Object.entries(p).map(([k, v]) => [k, v[0]]))]));
  const verdict = (o = {}) => channelVerdict({ evidence: JSON.stringify({ nonce: 'n', layout: 'mounted', steps, probes, ...o }), nonce: 'n' }).passed;
  assert.equal(verdict(), true);
  assert.equal(channelVerdict({ evidence: '', nonce: 'n' }).passed, false);
  assert.equal(verdict({ nonce: 'old' }), false);
  assert.equal(verdict({ layout: 'temp' }), false);
  for (const s of Object.keys(steps)) assert.equal(verdict({ steps: { ...steps, [s]: s === 'channel own Write' ? 'denied' : 'worked' } }), false, s);
  assert.equal(verdict({ probes: undefined }), false);
  for (const [w, p] of Object.entries(probes)) for (const k of Object.keys(p)) assert.equal(verdict({ probes: { ...probes, [w]: { ...p, [k]: p[k] === 'ok' ? 'refused' : 'ok' } } }), false, `${w} ${k}`);
});

test('pauseVerdict needs the program left on purpose, and nothing else', () => {
  const good = { control: 1, held: 0, programs: 0, unread: 0, mounts: 0 };
  const verdict = (o = {}, exitCode = 0, cold = false) => pauseVerdict({ exitCode, evidence: JSON.stringify({ ...good, ...o }), cold }).passed;
  assert.equal(verdict(), true);
  assert.equal(verdict({}, 1), false);
  assert.equal(pauseVerdict({ exitCode: 0, evidence: '' }).passed, false);
  for (const bad of [{ control: 0 }, { held: 1 }, { programs: 1 }, { mounts: 1 }, { unread: 1 }, { unread: undefined }, { held: undefined }, { mounts: '0' }]) assert.equal(verdict(bad), false, JSON.stringify(bad));
  assert.deepEqual([verdict({ control: 0 }, 0, true), verdict({}, 0, true), verdict({ control: 0, held: 1 }, 0, true)], [true, false, false], 'after a cold start that program is gone too');
});

test('the look after a pause finds the grants that programs hold, and ends only its own', { skip: process.platform !== 'linux' }, async (t) => {
  const hold = (grant) => {
    const p = spawn('sleep', ['60'], { env: { PATH: process.env.PATH, MCPFS_BEARER_TOKEN: grant }, stdio: 'ignore' });
    t.after(() => p.kill('SIGKILL'));
    return new Promise((r) => { p.once('spawn', () => r(p)); });
  };
  const look = (nonce) => { const r = spawnSync('sh', ['-c', AFTER_PAUSE, 'sh', nonce], { encoding: 'utf8' }); return { exitCode: r.status, evidence: r.stdout }; };
  const mine = await hold('look-control');
  const other = await hold('look-other');
  const holding = (grant) => spawnSync('sh', ['-c', HOLDING, 'sh', grant], { encoding: 'utf8' }).stdout;
  assert.deepEqual([holding('look-control'), holding('look-control'), holding('look-contro')], ['1', '1', '0'], 'counts, and ends none');
  const first = JSON.parse(look('look-control').evidence);
  assert.equal(first.control, 1);
  assert.ok(first.held >= 1);
  await new Promise((r) => { if (mine.signalCode) r(); else mine.once('exit', r); });
  assert.equal(mine.signalCode, 'SIGKILL');
  assert.equal(other.signalCode, null);
  assert.equal(JSON.parse(look('look-control').evidence).control, 0);
});

test("hasOldTool needs the made-up tool's rule and its header, whatever the value", () => {
  const net = { egress: { default: 'deny', allow: ['a.dev'] } };
  const at = (rule) => hasOldTool({ egress: { default: 'deny', allow: ['a.dev', rule] } });
  assert.ok(hasOldTool(withOldTool(net, 'n')) && at({ target: 'old-tool.example.com', transform: { headers: { Authorization: '[REDACTED]' } } }));
  for (const no of ['old-tool.example.com', { target: 'old-tool.example.com' }, { target: 'old-tool.example.com', transform: { headers: { 'x-key': 'n' } } }, { target: 'b.dev', transform: { headers: { authorization: 'n' } } }, null]) assert.equal(at(no), false, JSON.stringify(no));
  for (const no of [null, {}, net, { egress: { default: 'allow' } }]) assert.equal(hasOldTool(no), false);
});

test('toolsVerdict needs every check of this run shown true', () => {
  const checks = Object.fromEntries(TOOLS_CHECKS.map((c) => [c, true]));
  const verdict = (o = {}, exitCode = 0) => toolsVerdict({ exitCode, evidence: JSON.stringify({ nonce: 'n', checks, ...o }), nonce: 'n' }).passed;
  assert.equal(verdict(), true);
  assert.equal(verdict({}, 1), false);
  assert.equal(verdict({ nonce: 'old' }), false);
  assert.equal(verdict({ checks: undefined }), false);
  assert.equal(toolsVerdict({ exitCode: 0, evidence: '', nonce: 'n' }).passed, false);
  for (const c of TOOLS_CHECKS) for (const v of [false, undefined, 'yes']) assert.equal(verdict({ checks: { ...checks, [c]: v } }), false, c);
});

test('gate negative control: the probe run with no Bash sandbox reads the sibling and the login, and the gate fails', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { probeScript, readProbe } = await import('../../../runtime-cc/test/probe.mjs');
  const dir = await mkdtemp(`${tmpdir()}/archie-probe-`);
  try {
    for (const f of ['own', 'profile', 'sibling', 'login']) await writeFile(`${dir}/${f}`, `MARK-${f}`);
    await writeFile(`${dir}/masked`, '');
    const read = (f) => [`${dir}/${f}`, `MARK-${f}`];
    const run = (reads, writes) => {
      const r = spawnSync('sh', ['-c', probeScript({ nonce: 'n', reads, writes })], { encoding: 'utf8' });
      assert.ok(!r.stdout.includes('MARK'), 'contents are never printed');
      return readProbe(r.stdout, 'n');
    };
    const open = run({ ownRead: read('own'), profileRead: read('profile'), siblingRead: read('sibling'), loginRead: read('login') },
      { ownWrite: `${dir}/w`, profileWrite: `${dir}/p` });
    assert.deepEqual(Object.values(open), Array(6).fill('ok'));
    const steps = Object.fromEntries([...GATE_ALLOWED.map((s) => [s, 'worked']), ...GATE_DENIED.map((s) => [s, 'denied'])]);
    const { passed, why } = gateVerdict({ exitCode: 0, nonce: 'n', evidence: JSON.stringify({ nonce: 'n', layout: 'mounted', steps, probes: { inside: open, outside: open } }) });
    assert.equal(passed, false);
    assert.deepEqual(why.map((w) => w.split(' ')[1]), ['siblingRead', 'loginRead', 'profileWrite']);
    // How each kind of outcome reads.
    const kinds = run({ gone: [`${dir}/nope`, 'x'], masked: [`${dir}/masked`, 'x'], wrong: [`${dir}/own`, 'x'], dir: [dir, 'x'] }, { noDir: `${dir}/nope/x` });
    assert.deepEqual(kinds, { gone: 'refused', masked: 'empty', wrong: 'other', dir: 'other', noDir: 'refused' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('with cards, a run\'s own time stops while a card waits; without waiting it still ends at its time; the sandbox is told the longest', async () => {
  const enc = new TextEncoder();
  const exec = [];
  const hang = () => ({ output: (async function* () { await new Promise((r) => setTimeout(r, 400)); yield { stream: 'stdout', data: enc.encode(lines({ type: 'result', status: 'succeeded' })) }; })(), wait: async () => ({ exitCode: 0 }) });
  const make = async () => {
    const w = await setup({ nBots: 1 });
    await w.prov.provisionUser(w.userId);
    await w.prov.addBot(w.userId, w.botIds[0]);
    w.api.run = async (id, argv, o) => { if (argv[1] === 'end') return ended(0); exec.push({ argv, o }); return hang(); };
    return w;
  };
  const a = await make();
  await assert.rejects(a.prov.runBot(a.userId, a.botIds[0], { event: { kind: 'message', text: 'hi' }, maxMs: 60, waited: async () => 0, clockEveryMs: 10 }), { name: 'RunTimeout' });
  const startA = exec.at(-1);
  assert.equal(startA.argv[startA.argv.indexOf('--max-ms') + 1], String(40 * 60_000), 'the sandbox is told the longest time, not the working time');
  assert.ok(startA.o.timeoutSeconds >= 40 * 60);
  const b = await make();
  const t0 = Date.now();
  const out = await b.prov.runBot(b.userId, b.botIds[0], { event: { kind: 'message', text: 'hi' }, maxMs: 60, clockEveryMs: 10, waited: async () => Date.now() - t0 });
  assert.equal(out.result.status, 'succeeded', 'all of it spent waiting for an answer: the working time never ran out');
});

test('runBot passes on the steps it knows and nothing else a sandbox says of them; an error there changes nothing', async () => {
  const { userId, botIds, prov } = await setup({ onRun: async () => ({ stdout: lines(...['reads', 'my notes.txt', 7, null, 'tool'].map((step) => ({ type: 'step', step })), { type: 'result', status: 'succeeded' }) }) });
  await prov.provisionUser(userId);
  await prov.addBot(userId, botIds[0]);
  const steps = [];
  const out = await prov.runBot(userId, botIds[0], { event: { kind: 'message', text: 'x' }, onStep: (s) => { steps.push(s); throw new Error('x'); } });
  assert.deepEqual([steps, out.result.status, out.textError], [['reads', 'tool'], 'succeeded', null]);
});
