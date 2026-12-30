// End to end without Archil: the fake Archil runs each sandbox process locally, with every mounted disk as a
// local folder, so the provisioner's argv drives the real `archie-cc-run` (and runtime-cc's fake claude).
// This is the "runs the fake-claude runner in the sandbox for each bot" part of step 4's repro, minus Archil.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { CHANNEL_ROOT, createProvisioner, createMemoryStore, GUEST } from '../src/index.js';
import { createFakeArchil } from '../src/fake-archil.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const RUNNER = path.join(REPO, 'runtime-cc/bin/archie-cc-run.js');
const FAKE = path.join(REPO, 'runtime-cc/test/fake-claude.mjs');
const FIXTURE = path.join(REPO, 'runtime-cc/test/fixtures/success.jsonl');

test('two bots of one user run through the provisioner on the real archie-cc-run, each on its own disk', async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'archie-prov-'));
  try {
    const diskDir = (id) => path.join(base, 'disks', id);
    const claude = path.join(base, 'claude.sh');
    const q = (s) => `'${s.replaceAll("'", `'\\''`)}'`;
    await writeFile(claude, `#!/bin/sh\nexec ${q(process.execPath)} ${q(FAKE)} ${q(FIXTURE)} ${q(path.join(base, 'args.json'))} "$@"\n`);
    await chmod(claude, 0o755);

    await mkdir(path.join(base, 'channels'));
    const api = createFakeArchil({
      // Map each guest mount path to its disk's local folder, then run the runner like Archil's exec would.
      onRun: async ({ sandbox, argv, opts }) => {
        const local = (p) => {
          if (p.startsWith(`${CHANNEL_ROOT}/`)) return path.join(base, 'channels', path.basename(p));
          const m = sandbox.mounts.find((x) => p === x.path || p.startsWith(`${x.path}/`));
          assert.ok(m, `path ${p} is on no mounted disk`);
          return diskDir(m.diskId) + p.slice(m.path.length);
        };
        if (argv[1] === 'end') return { exitCode: 0 };
        const at = argv.indexOf('archie-cc-run'); // before it: the copy for undo
        assert.deepEqual([argv[1], ...argv.slice(3, 5)], ['start', 'archie', argv.includes('--channel-dir') ? 'archie-cc-run' : 'sh']);
        const args = argv.slice(at + 1).map((a, i, all) => (['--bot-dir', '--user-dir', '--home-dir', '--channel-dir', '--files-dir'].includes(all[i - 1]) ? local(a) : a));
        assert.equal(opts.user, 'root');
        return new Promise((resolve, reject) => {
          const child = spawn(process.execPath, [RUNNER, ...args, '--claude', claude, '--local-folders'], {
            cwd: opts.cwd, env: { PATH: process.env.PATH }, stdio: ['pipe', 'pipe', 'pipe'],
          });
          child.stdin.on('error', () => {});
          child.stdin.end(opts.input);
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (d) => { stdout += d; });
          child.stderr.on('data', (d) => { stderr += d; });
          child.on('error', reject);
          child.on('close', (exitCode) => resolve({ stdout, stderr, exitCode }));
        });
      },
    });
    const { imageId } = await api.buildImage({ dockerfile: 'FROM node:22-bookworm\n' });
    const store = createMemoryStore();
    const userId = randomUUID();
    const bots = [randomUUID(), randomUUID()];
    store.addUser(userId);
    for (const b of bots) store.addBot(b, userId);
    const prov = createProvisioner({ api, store, imageId });

    await prov.provisionUser(userId);
    for (const b of bots) await prov.addBot(userId, b);
    // A freshly created disk is empty: give each one the folders the onboarding step will create.
    for (const id of api.disks.keys()) await mkdir(diskDir(id), { recursive: true });
    const user = await store.getUser(userId);
    await mkdir(path.join(diskDir(user.profileDiskId), 'profile'), { recursive: true });

    for (const [i, b] of bots.entries()) {
      const texts = [];
      const out = await prov.runBot(userId, b, { event: { kind: 'message', text: `hi ${i}` }, runId: `run-${i}`, onText: (t) => texts.push(t) });
      assert.equal(out.runnerError, null, out.runnerError);
      assert.equal(out.result.status, 'succeeded');
      assert.equal(out.result.reply, 'Morning! Nothing on your calendar until 11.');
      assert.deepEqual(texts, ['Morning! Nothing on your calendar until 11.']);
      const botDisk = diskDir((await store.getBot(b)).diskId);
      const saved = JSON.parse(await readFile(path.join(botDisk, 'runs', `run-${i}`, 'result.json'), 'utf8'));
      assert.equal(saved.status, 'succeeded');
    }
    // For a channel it works in a folder on none of its disks, which is gone afterwards; the log is on its disk as ever.
    const out = await prov.runBot(userId, bots[0], { event: { kind: 'message', text: 'hi' }, runId: 'run-ch', inChannel: true });
    assert.equal(out.result?.status, 'succeeded', out.runnerError);
    assert.equal(JSON.parse(await readFile(path.join(base, 'args.json'), 'utf8')).cwd, path.join(base, 'channels', bots[0], 'work'));
    assert.deepEqual(await readdir(path.join(base, 'channels')), []);
    const disk = diskDir((await store.getBot(bots[0])).diskId);
    assert.equal(JSON.parse(await readFile(path.join(disk, 'runs', 'run-ch', 'result.json'), 'utf8')).status, 'succeeded');
    await rm(path.join(disk, 'runs', 'run-ch'), { recursive: true });
    // Each bot's run log landed on its own disk only.
    for (const [i, b] of bots.entries()) {
      const runs = await readdir(path.join(diskDir((await store.getBot(b)).diskId), 'runs'));
      assert.deepEqual(runs, [`run-${i}`]);
    }
    assert.equal(GUEST.home, '/mnt/archil/home');
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
