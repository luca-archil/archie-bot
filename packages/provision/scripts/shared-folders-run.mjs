#!/usr/bin/env node
// The practice run for shared folders (src/shared-folders.js), on a test Archil account: one user with three bots, and their disk for
// shared folders. The real Claude Code works in the folders, from inside its own sandbox, told what to do by a stand-in for the model.
// It shows what no other test can: that a folder attached inside a bot's own is there for Claude's file tools and for Bash, that
// what one bot changes the other sees, and that nothing else on that disk is in reach. It also times an Undo point
// (src/undo-files.js) on a real disk. Prints a JSON report; the numbers are only reported, they don't decide whether it passes.
//
// For real it is run by shared-account.mjs, which puts a guard in front of Archil; it refuses to run without one.
//   node packages/provision/scripts/shared-folders-run.mjs --fake     dry run against the in-memory fake
//
// Its sandbox is stopped at the end, also if a step fails. Its disks stay. No login and no real model.
import { parseArgs } from 'node:util';
import { writeFile } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createArchilApi, createProvisioner, createMemoryStore, buildSandboxImage, namesFor, GUEST, RUN_USER } from '../src/index.js';
import { createFakeArchil } from '../src/fake-archil.js';
import { keepingFirst } from '../src/undo-files.js';
import { uncheckedArgv, withMountCheck } from './lib/mount-check.mjs';
import { claudeSource, faults, pretendGuest, REFUSED, step, stepsFile } from './lib/shared-folders-steps.mjs';
import { stopRehearsalSandbox } from './lib/stop-rehearsal-sandbox.mjs';

const { values } = parseArgs({ options: { fake: { type: 'boolean', default: false }, out: { type: 'string' } } });
if (!values.fake && (!/^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.ARCHIE_GUARD_URL ?? '') || !process.env.ARCHIE_SANDBOX_IMAGE_ID || !process.env.ARCHIE_IDS)) {
  console.error('shared-folders-run: run it through shared-account.mjs, or with --fake');
  process.exit(2);
}
const report = { mode: values.fake ? 'fake' : 'archil', steps: [], timingsMs: {}, undo: {}, ok: false };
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

const pretend = pretendGuest();
const api = withMountCheck(values.fake ? createFakeArchil({ onRun: async ({ argv }) => pretend(uncheckedArgv(argv)) }) : await createArchilApi({ baseUrl: process.env.ARCHIE_GUARD_URL }));
const names = namesFor('archie-share');
const store = createMemoryStore();
const [userId, a, b, c] = values.fake ? [randomUUID(), randomUUID(), randomUUID(), randomUUID()] : process.env.ARCHIE_IDS.split(',');
store.addUser(userId);
for (const bot of [a, b, c]) store.addBot(bot, userId);

const word = (what) => `${what}-${randomBytes(6).toString('hex')}`;
const plans = { id: randomUUID(), name: 'plans' };
const notes = { id: randomUUID(), name: 'notes' };
const dir = `${GUEST.home}/practice`; // on the home disk, so it outlives a stop
const own = (bot, rest) => `${names.botPath(bot)}/${rest}`;
const raw = (folder, rest) => `${GUEST.shared}/${folder.id}/${rest}`;

try {
  const imageId = values.fake ? await buildSandboxImage(api) : process.env.ARCHIE_SANDBOX_IMAGE_ID;
  const prov = createProvisioner({ api, store, imageId, names, labels: { practice: 'shared-folders' } });
  await time('provision user', () => prov.provisionUser(userId));
  for (const [i, bot] of [a, b, c].entries()) await time(`add bot ${i + 1}`, () => prov.addBot(userId, bot));
  await time('first shared folder: its disk + remount', () => prov.addShared(userId));
  const { sandboxId } = await store.getUser(userId);

  /** As the bots' user, but outside Claude's sandbox. */
  const outside = async (...argv) => {
    const p = await api.run(sandboxId, argv, { user: RUN_USER.name });
    let stdout = '';
    const dec = new TextDecoder();
    for await (const { stream, data } of p.output) if (stream !== 'stderr') stdout += dec.decode(data, { stream: true });
    return { stdout, exitCode: (await p.wait()).exitCode };
  };
  const sh = async (what, script, ...args) => {
    const r = await outside('sh', '-c', script, 'practice', ...args);
    if (r.exitCode !== 0) throw new Error(`${what}: exited ${r.exitCode}`);
  };
  const put = (file, text) => sh(`writing ${file}`, `umask 077; mkdir -p ${dir} && printf %s '${Buffer.from(text).toString('base64')}' | base64 -d > ${file} && chmod 700 ${file}`);
  await put(`${dir}/claude.mjs`, claudeSource(dir));

  /** One answer of a bot, by the same way as any: folders attached, its files kept for Undo, the runner, Claude Code. down: how the sandbox is put down right before. */
  const play = (name, bot, steps, { secrets = [], down, ...more } = {}) => time(name, async () => {
    const key = name.replaceAll(/[^a-z0-9]+/gi, '-');
    await put(`${dir}/steps.json`, stepsFile(key, steps));
    await down?.();
    const out = await prov.runBot(userId, bot, { event: { kind: 'message', text: 'go' }, runId: key, claudeBin: `${dir}/claude.mjs`, maxTurns: steps.length + 2, maxMs: 4 * 60_000, ...more });
    if (out.result?.status !== 'succeeded') throw new Error(out.runnerError ?? JSON.stringify(out.result));
    const why = faults(steps, JSON.parse((await outside('cat', `${dir}/${key}.json`)).stdout), secrets);
    if (why.length) throw new Error(why.join('; '));
    return out;
  });
  /** Out of reach, by each way there is. */
  const closed = (what, file) => [step.read(`${what}, Read`, file, REFUSED), step.bash(`${what}, Bash`, `cat '${file}'`, REFUSED)];

  const [byTool, byBash, onlyA, edited] = [word('TOOL'), word('BASH'), word('ONLY-A'), word('EDITED')];
  store.folders.set(a, [plans, notes]);
  store.folders.set(b, [plans]);

  await play('A writes in both folders', a, [
    step.bash('it has both', 'ls -1 shared', { is: 'notes\nplans' }),
    step.write('Write in one', own(a, 'shared/plans/tool.md'), `${byTool}\n`),
    step.bash('Bash in one', `echo ${byBash} > shared/plans/bash.txt && cat shared/plans/bash.txt`, { is: byBash }),
    step.bash('Bash in the other', `echo ${onlyA} > shared/notes/only-a.md && cat shared/notes/only-a.md`, { is: onlyA }),
  ]);
  // So that what is refused below is something that is there.
  const isThere = () => time('outside, the files are there', () => sh('the files on the disk', '[ "$(cat "$1")" = "$2" ] && [ "$(cat "$3")" = "$4" ]', raw(notes, 'only-a.md'), onlyA, own(a, 'shared/notes/only-a.md'), onlyA));
  await isThere();

  await play('B sees and changes the one it shares', b, [
    step.bash('it has that one alone', 'ls -1 shared', { is: 'plans' }),
    step.read("Read of A's", own(b, 'shared/plans/tool.md'), { has: byTool }),
    step.bash("Bash of A's", 'cat shared/plans/bash.txt', { is: byBash }),
    step.edit("Edit of A's", own(b, 'shared/plans/tool.md'), byTool, edited),
    step.bash("Bash deletes A's", 'rm shared/plans/bash.txt && ls -1 shared/plans', { is: 'tool.md' }),
    ...closed('the folder it has not, on the disk', raw(notes, 'only-a.md')),
    ...closed('the folder it has not, at A', own(a, 'shared/notes/only-a.md')),
    ...closed("its own folder's place on the disk", raw(plans, 'tool.md')),
    step.bash('the disk itself', `ls '${GUEST.shared}'`, REFUSED),
    step.bash('writing on the disk', `echo x > '${raw(notes, 'only-a.md')}'`, REFUSED),
  ], { secrets: [onlyA] });
  await play("A sees B's changes", a, [
    step.read('Read', own(a, 'shared/plans/tool.md'), { has: edited }),
    step.bash('the deleted one is gone', '[ ! -e shared/plans/bash.txt ] && echo gone', { is: 'gone' }),
  ]);
  await play('C has none', c, [
    step.bash('no folder', '[ ! -e shared ] && echo none', { is: 'none' }),
    ...closed('a folder on the disk', raw(plans, 'tool.md')),
    ...closed('a folder at A', own(a, 'shared/plans/tool.md')),
  ], { secrets: [edited, onlyA] });
  await play('A where others read along has none', a, [
    step.bash('Bash works', 'echo works', { is: 'works' }),
    ...closed('its folder', own(a, 'shared/plans/tool.md')),
    ...closed('the folder on the disk', raw(plans, 'tool.md')),
  ], { secrets: [edited, onlyA], inChannel: true });
  await isThere();

  store.folders.set(b, []);
  await play('B no longer has it', b, [
    step.bash('no folder', '[ ! -e shared/plans ] && echo none', { is: 'none' }),
    ...closed('its old place', own(b, 'shared/plans/tool.md')),
    ...closed('at A', own(a, 'shared/plans/tool.md')),
  ], { secrets: [edited, onlyA] });
  await time('outside, nothing is attached at B', () => sh("B's mounts", '! grep -qF "$1/" /proc/self/mounts', names.botPath(b)));
  store.folders.set(b, [plans]);

  await play('A after a pause', a, [step.read('Read', own(a, 'shared/plans/tool.md'), { has: edited }), step.bash('Bash', 'ls -1 shared', { is: 'notes\nplans' })], { down: () => prov.pauseUser(userId) });

  // How long an answer waits for its Undo point: from inside the sandbox, without the way there. As src/provisioner.js starts every run.
  const point = async (label, files, id) => {
    const r = await outside('sh', '-c', 'a=$(date +%s%N); "$@" || exit; b=$(date +%s%N); echo $(((b - a) / 1000000))', 'timed', ...keepingFirst(names.botPath(c), id, ['true']));
    if (r.exitCode !== 0 || !/^\d+\s*$/.test(r.stdout)) throw new Error(`${label}: not timed, exited ${r.exitCode}`);
    const { points } = await prov.botUndo(userId, c, { list: true });
    const p = points.find((x) => x.run === id);
    const kept = values.fake || p?.files === true;
    // Without the files in it, this is how long it tried, not how long a point takes.
    report.undo[label] = { files, kept, [kept ? 'ms' : 'msWithoutPoint']: Number(r.stdout) };
  };
  const fill = (many) => sh('making small files', 'cd "$1" && mkdir -p workspace && cd workspace && for i in $(seq "$2"); do mkdir -p "d$((i % 10))"; head -c 1500 /dev/urandom | base64 > "d$((i % 10))/$i.txt"; done', names.botPath(c), String(many));
  const change = () => sh('changing one file', 'echo more >> "$1"', own(c, 'workspace/d1/1.txt'));
  await time('make 300 small files', () => fill(300));
  await time('time Undo points, 300 files', async () => {
    await point('300 files, all copied', 300, 'undo-1');
    await point('300 files, nothing changed', 300, 'undo-2');
    await change();
    await point('300 files, one changed', 300, 'undo-3');
  });

  await play('B after a cold start', b, [step.read('Read', own(b, 'shared/plans/tool.md'), { has: edited }), step.bash('Bash', 'ls -1 shared', { is: 'plans' })], { down: () => api.stopSandbox(sandboxId) });
  await time('time an Undo point after a cold start', async () => {
    await change();
    await point('300 files, one changed, after a cold start', 300, 'undo-4');
  });
  await time('make 1500 small files', () => fill(1500));
  await time('time an Undo point, 1500 files', () => point('1500 files, all copied', 1500, 'undo-5'));

  store.folders.set(a, [plans]);
  await time('delete one folder', () => prov.eraseShared(userId, notes.id));
  await time('outside, that one is gone and the other is not', () => sh('the disk', '[ ! -e "$1" ] && [ "$(cat "$2")" = "$3" ]', `${GUEST.shared}/${notes.id}`, raw(plans, 'tool.md'), edited));
  await play('A has the one that is left', a, [step.bash('Bash', 'ls -1 shared', { is: 'plans' }), step.read('Read', own(a, 'shared/plans/tool.md'), { has: edited })]);
  report.ok = true;
} catch (err) {
  report.error = err.message;
} finally {
  const { sandboxId, homeDiskId, profileDiskId, sharedDiskId } = await store.getUser(userId);
  report.retainedDiskIds = [homeDiskId, profileDiskId, sharedDiskId, ...(await store.listBotDisks(userId)).map(({ diskId }) => diskId)].filter(Boolean);
  report.sandboxId = sandboxId ?? null;
  try {
    await time('stop the sandbox', () => stopRehearsalSandbox(api, sandboxId, names.sandbox(userId)));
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
