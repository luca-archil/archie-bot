#!/usr/bin/env node
// Step 4's repro: on a test Archil account, create a user with 2 bots, run the fake-claude runner in the
// user's sandbox for each, pause and resume, delete everything, and check nothing is left. Prints a JSON report
// with timings, including cold wake (resume from pause) and cold start (start from stopped).
//
// For real it is run by shared-account.mjs, which puts a guard in front of Archil; it refuses to run without one.
//   node packages/provision/scripts/provision-repro.mjs --fake     dry run against the in-memory fake
//
// Resources are named archie-test-* and labelled with this run's tag; cleanup runs even if a step fails.
// No real Claude login: the runner uses the image's fake claude (bin/fake-claude).
import { parseArgs } from 'node:util';
import { writeFile } from 'node:fs/promises';
import { randomUUID, randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  createArchilApi, createProvisioner, createMemoryStore, buildSandboxImage, namesFor, GUEST, RUN_USER,
} from '../src/index.js';
import { createFakeArchil } from '../src/fake-archil.js';
import { uncheckedArgv, withMountCheck } from './lib/mount-check.mjs';

const { values } = parseArgs({ options: { fake: { type: 'boolean', default: false }, out: { type: 'string' } } });
if (!values.fake && (!/^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.ARCHIE_GUARD_URL ?? '') || !process.env.ARCHIE_SANDBOX_IMAGE_ID || !process.env.ARCHIE_IDS)) {
  console.error('provision-repro: run it through shared-account.mjs, or with --fake');
  process.exit(2);
}
const report = { mode: values.fake ? 'fake' : 'archil', steps: [], timingsMs: {}, ok: false };
const time = async (label, fn) => {
  const t0 = performance.now();
  try {
    const v = await fn();
    report.timingsMs[label] = Math.round(performance.now() - t0);
    report.steps.push({ step: label, ok: true });
    return v;
  } catch (err) {
    report.steps.push({ step: label, ok: false, error: err.message });
    throw err;
  }
};

const api = withMountCheck(values.fake
  ? createFakeArchil({
    onRun: async ({ argv }) => (argv.includes('archie-cc-run')
      ? { stdout: JSON.stringify({ type: 'result', status: 'succeeded', reply: 'fake' }) + '\n' }
      : { exitCode: uncheckedArgv(argv)[0] === 'touch' ? 1 : 0 }),
  })
  : await createArchilApi({ baseUrl: process.env.ARCHIE_GUARD_URL }));
const tag = randomBytes(4).toString('hex');
const names = namesFor('archie-test');
const store = createMemoryStore();
const [userId, ...bots] = values.fake ? [randomUUID(), randomUUID(), randomUUID()] : process.env.ARCHIE_IDS.split(',');
store.addUser(userId);
for (const b of bots) store.addBot(b, userId);

let prov;
try {
  const imageId = values.fake ? await time('build image', () => buildSandboxImage(api)) : process.env.ARCHIE_SANDBOX_IMAGE_ID;
  prov = createProvisioner({ api, store, imageId, names, labels: { repro: tag } });

  await time('provision user (home + profile disks, sandbox)', () => prov.provisionUser(userId));
  for (const [i, b] of bots.entries()) await time(`add bot ${i + 1} (disk + remount)`, () => prov.addBot(userId, b));

  const { sandboxId } = await store.getUser(userId);
  await time('seed profile (from outside the sandbox)', () => prov.seedProfile(userId, 'index.md', '- name: Sam\n'));
  const inside = async (...argv) => {
    const p = await api.run(sandboxId, argv, { user: RUN_USER.name });
    for await (const chunk of p.output) void chunk;
    return (await p.wait()).exitCode;
  };
  await time('profile is readable and read-only in the sandbox', async () => {
    if (await inside('cat', `${GUEST.user}/profile/index.md`) !== 0) throw new Error('the run user cannot read the profile');
    if (await inside('touch', `${GUEST.user}/profile/should-fail`) === 0) throw new Error('the profile is writable');
  });

  for (const [i, b] of bots.entries()) {
    const out = await time(`run bot ${i + 1} (fake claude)`, () => prov.runBot(userId, b, {
      event: { kind: 'message', text: `repro ${i + 1}` }, runId: `repro-${tag}-${i + 1}`, claudeBin: '/opt/archie/bin/fake-claude',
    }));
    if (out.result?.status !== 'succeeded') throw new Error(`bot ${i + 1}: ${out.runnerError ?? JSON.stringify(out.result)}`);
  }

  // Each run gets its own cgroup; a second `end` and a late `start` for the same handle must both be harmless.
  await time('run-group: end is final', async () => {
    const asRoot = async (...argv) => {
      const p = await api.run(sandboxId, ['/opt/archie/bin/run-group', ...argv], { user: 'root', cwd: '/' });
      for await (const chunk of p.output) void chunk;
      return (await p.wait()).exitCode;
    };
    const handle = randomUUID();
    if (await asRoot('start', handle, RUN_USER.name, 'sh', '-c', 'env -i setsid sleep 300 >/dev/null 2>&1 &') !== 0) throw new Error('start failed');
    if (await asRoot('end', handle) !== 0) throw new Error('end failed');
    if (!values.fake && await asRoot('start', handle, RUN_USER.name, 'true') === 0) throw new Error('a late start was accepted');
  });
  await time('pause', () => prov.pauseUser(userId));
  const wake = await time('cold wake: resume + first run', () => prov.runBot(userId, bots[0], {
    event: { kind: 'message', text: 'after resume' }, runId: `repro-${tag}-wake`, claudeBin: '/opt/archie/bin/fake-claude',
  }));
  report.timingsMs['resume only'] = wake.wakeMs;
  if (wake.result?.status !== 'succeeded') throw new Error(`after resume: ${wake.runnerError}`);
  await time('stop', () => api.stopSandbox(sandboxId));
  const cold = await time('cold start: start + first run', () => prov.runBot(userId, bots[1], {
    event: { kind: 'message', text: 'after stop' }, runId: `repro-${tag}-cold`, claudeBin: '/opt/archie/bin/fake-claude',
  }));
  report.timingsMs['start only'] = cold.wakeMs;
  if (cold.result?.status !== 'succeeded') throw new Error(`after stop: ${cold.runnerError}`);
  report.ok = true;
} catch (err) {
  report.error = err.message;
} finally {
  // Cleanup always runs, by recorded ids only.
  const recorded = { ...(await store.getUser(userId)), bots: await store.listBotDisks(userId) };
  try {
    if (prov) report.deleted = await time('delete everything', () => prov.deleteUser(userId));
  } catch (err) {
    report.ok = false;
    report.cleanupError = err.message;
  }
  const left = [];
  for (const id of [recorded.homeDiskId, recorded.profileDiskId, ...recorded.bots.map((b) => b.diskId)].filter(Boolean)) {
    if (await api.getDisk(id)) left.push(`disk ${id}`);
  }
  if (recorded.sandboxId && await api.getSandbox(recorded.sandboxId)) left.push(`sandbox ${recorded.sandboxId}`);
  for (const s of await api.listSandboxesByLabels({ repro: tag })) left.push(`sandbox ${s.id} (by label)`);
  report.leftBehind = left;
  if (left.length) report.ok = false;
}

// Last, and whatever the results above say.
const mounts = api.mountProblem();
if (mounts) { report.ok = false; report.mountProblem = mounts; }

const text = JSON.stringify(report, null, 2);
process.stdout.write(text + '\n');
if (values.out) await writeFile(values.out, text + '\n');
process.exitCode = report.ok ? 0 : 1;
