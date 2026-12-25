#!/usr/bin/env node
// Step 4's repro: on a test Archil account, create a user with 2 bots, run the fake-claude runner in the
// user's sandbox for each, pause and resume, then stop the sandbox and retain its disks. Prints a JSON report
// with timings, including cold wake (resume from pause) and cold start (start from stopped).
//
// For real it is run by shared-account.mjs, which puts a guard in front of Archil; it refuses to run without one.
//   node packages/provision/scripts/provision-repro.mjs --fake     dry run against the in-memory fake
//
// Resources are named archie-test-* and labelled with this run's tag; cleanup runs even if a step fails.
// No real Claude login: the runner uses the image's fake claude (bin/fake-claude).
import { parseArgs } from 'node:util';
import { writeFile } from 'node:fs/promises';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { FILE_LIMITS } from '@archie/core';
import {
  CHANNEL_ROOT, createArchilApi, createProvisioner, createMemoryStore, buildSandboxImage, namesFor, GUEST, RUN_USER,
} from '../src/index.js';
import { createFakeArchil } from '../src/fake-archil.js';
import { uncheckedArgv, withMountCheck } from './lib/mount-check.mjs';
import { stopRehearsalSandbox } from './lib/stop-rehearsal-sandbox.mjs';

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

  // As much as people can send with one message: does it all get through the exec's input unchanged, and is it gone afterwards?
  await time(`run with ${FILE_LIMITS.all >> 20} MB of files`, async () => {
    const files = [FILE_LIMITS.bytes, FILE_LIMITS.all - FILE_LIMITS.bytes].map((size, i) => ({ name: `sent ${i + 1}.bin`, own: true, bytes: randomBytes(size) }));
    const [at, claude, sums] = [`${CHANNEL_ROOT}/${bots[0]}`, `/tmp/repro-claude-${tag}`, `/tmp/repro-sums-${tag}`];
    // The fake claude, but it first notes what files it finds.
    const script = `#!/bin/sh\n[ "$1" = --version ] || (cd ${at}/files && sha256sum *) > ${sums}\nexec /opt/archie/bin/fake-claude "$@"\n`;
    if (await inside('sh', '-c', `printf %s ${JSON.stringify(Buffer.from(script).toString('base64'))} | base64 -d > ${claude} && chmod 700 ${claude}`) !== 0) throw new Error('could not write the checking claude');
    const out = await prov.runBot(userId, bots[0], { event: { kind: 'message', text: 'files' }, files, runId: `repro-${tag}-files`, claudeBin: claude });
    if (out.result?.status !== 'succeeded') throw new Error(out.runnerError ?? JSON.stringify(out.result));
    const want = files.map(({ bytes }, i) => `${createHash('sha256').update(bytes).digest('hex')}  ${i + 1}.bin\n`).join('');
    if (await inside('sh', '-c', `[ "$(cat ${sums})" = "${want.trim()}" ]`) !== 0) throw new Error('the files did not arrive as they were sent');
    if (await inside('sh', '-c', `[ ! -e ${at} ] || [ -z "$(find ${at} -type f)" ]`) !== 0) throw new Error('the files are still there after the run');
  });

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
  const { sandboxId, homeDiskId, profileDiskId } = await store.getUser(userId);
  const botsOnDisk = await store.listBotDisks(userId);
  report.retainedDiskIds = [homeDiskId, profileDiskId, ...botsOnDisk.map(({ diskId }) => diskId)].filter(Boolean);
  report.sandboxId = sandboxId ?? null;
  try {
    await time('stop rehearsal sandbox', () => stopRehearsalSandbox(api, sandboxId, names.sandbox(userId)));
  } catch (err) {
    report.ok = false;
    report.cleanupError = err.message;
  }
}

// Last, and whatever the results above say.
const mounts = api.mountProblem();
if (mounts) { report.ok = false; report.mountProblem = mounts; }

const text = JSON.stringify(report, null, 2);
process.stdout.write(text + '\n');
if (values.out) await writeFile(values.out, text + '\n');
process.exitCode = report.ok ? 0 : 1;
