// Review 2: the filesystem boundary (whole mounts, no nested mounts, no hard links), bounded and
// deadline-aware enumeration, and run logs that stay together.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, readdir, link, rename, stat } from 'node:fs/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createScope, runTool, runBot, createScriptedProvider, buildSystemPrompt, LIMITS } from '@archie/runtime';
import { parseMountInfo, assertWholeMount } from '../src/scope.js';
import { say } from '../src/providers/scripted.js';
import { makeDisks } from './helpers.js';

test('by default each disk must be a whole mounted filesystem', async () => {
  const { botDir, userDir } = await makeDisks();
  await assert.rejects(createScope({ botDir }), /not a mounted disk/);
  await assert.rejects(createScope({ botDir, userDir }), /not a mounted disk/);
  await assert.rejects(runBot({ botDir, provider: createScriptedProvider([say('x')]), event: { kind: 'message', text: 'x' } }), /not a mounted disk/);
  await assert.rejects(createScope({ botDir: '/', allowSharedFilesystem: true }), /cannot be \//);
});

test('mountinfo: the root is checked by its mount ID; binds of subfolders and non-mount-points are refused', () => {
  const mounts = parseMountInfo([
    '22 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw',
    '40 22 0:50 / /mnt/archil/bot rw - fuse archil rw',
    '41 22 8:1 /home/x/folder /mnt/archil/user rw - ext4 /dev/sda1 rw',
    '42 22 0:51 / /mnt/with\\040space rw - fuse archil rw',
    '43 40 8:1 /sub /mnt/archil/bot rw - x y rw',
  ].join('\n'));
  assert.doesNotThrow(() => assertWholeMount(mounts, 40, '/mnt/archil/bot'));
  assert.throws(() => assertWholeMount(mounts, 41, '/mnt/archil/user'), /only the subfolder \/home\/x\/folder/);
  assert.doesNotThrow(() => assertWholeMount(mounts, 42, '/mnt/with space'));
  // A folder inside a mount: its handle reports the parent mount, whose mount point differs.
  assert.throws(() => assertWholeMount(mounts, 40, '/mnt/archil/bot/sub'), /not a mounted disk/);
  // Stacked on the same point: the handle's own mount ID decides, not the path.
  assert.throws(() => assertWholeMount(mounts, 43, '/mnt/archil/bot'), /only the subfolder \/sub/);
  assert.throws(() => assertWholeMount(mounts, 99, '/x'), /not in \/proc\/self\/mountinfo/);
});

test('scope setup: a nested root whose name starts with ".." is still nested', async () => {
  const { botDir } = await makeDisks();
  await mkdir(path.join(botDir, '..profile'));
  await assert.rejects(createScope({ allowSharedFilesystem: true, botDir, userDir: path.join(botDir, '..profile') }), /separate/);
});

test('a real whole mount is accepted in strict mode', async (t) => {
  const mounts = parseMountInfo(await readFile('/proc/self/mountinfo', 'utf8'));
  const shm = mounts.findLast((m) => m.mountPoint === '/dev/shm');
  if (!shm || shm.root !== '/') return t.skip('no whole /dev/shm mount here');
  const scope = await createScope({ botDir: '/dev/shm' });
  await scope.close();
});

test('folders on another filesystem inside a disk are refused (nested mounts)', async (t) => {
  let devDev, shmDev;
  try {
    [devDev, shmDev] = [(await stat('/dev')).dev, (await stat('/dev/shm')).dev];
  } catch {
    return t.skip('no /dev/shm');
  }
  if (devDev === shmDev) return t.skip('/dev/shm is not a separate mount here');
  const scope = await createScope({ botDir: '/dev', allowSharedFilesystem: true });
  t.after(() => scope.close());
  for (const [name, input] of [
    ['list_dir', { path: '/mnt/archil/bot/shm' }],
    ['read_file', { path: '/mnt/archil/bot/shm/anything' }],
  ]) {
    const r = await runTool(scope, name, input);
    assert.equal(r.isError, true, name);
    assert.match(r.content, /another mount/, name);
  }
});

test('hard-linked files are refused for reads too, including prompt files and search', async () => {
  const { base, botDir } = await makeDisks({ agents: null });
  const outside = path.join(base, 'outside');
  await mkdir(outside);
  await writeFile(path.join(outside, 'secret.md'), 'TOP SECRET job');
  await link(path.join(outside, 'secret.md'), path.join(botDir, 'AGENTS.md'));
  const scope = await createScope({ allowSharedFilesystem: true, botDir });
  try {
    const r = await runTool(scope, 'read_file', { path: '/mnt/archil/bot/AGENTS.md' });
    assert.match(r.content, /hard links/);
    assert.equal((await runTool(scope, 'search', { text: 'secret', path: '/mnt/archil/bot' })).content, 'no matches');
    const system = await buildSystemPrompt(scope);
    assert.doesNotMatch(system, /TOP SECRET/);
    assert.match(system, /not loaded: "AGENTS\.md" has other hard links/);
  } finally {
    await scope.close();
  }
});

test('list_dir stops at its cap instead of loading a huge folder', async (t) => {
  const { botDir } = await makeDisks();
  await mkdir(path.join(botDir, 'big'));
  for (let i = 0; i < LIMITS.listEntries + 20; i++) await writeFile(path.join(botDir, 'big', `f${i}`), '');
  const scope = await createScope({ allowSharedFilesystem: true, botDir });
  t.after(() => scope.close());
  const r = await runTool(scope, 'list_dir', { path: '/mnt/archil/bot/big' });
  const lines = r.content.split('\n');
  assert.equal(lines.length, LIMITS.listEntries + 1);
  assert.match(lines.at(-1), /stopped: more than 500 entries; not all names are shown/);
  assert.match((await runTool(scope, 'list_dir', { path: '/mnt/archil/bot/big' }, { deadline: 0 })).content, /stopped: out of time/);
});

test('search checks the deadline while enumerating and before a single-file scan', async (t) => {
  const { botDir } = await makeDisks();
  for (let i = 0; i < 50; i++) await mkdir(path.join(botDir, `d${i}`));
  await writeFile(path.join(botDir, 'd49', 'needle.md'), 'needle');
  const scope = await createScope({ allowSharedFilesystem: true, botDir });
  t.after(() => scope.close());

  // A clock that moves 1 ms per look: the deadline passes partway through the folder.
  let clock = 0;
  t.mock.method(Date, 'now', () => clock++);
  const r = await runTool(scope, 'search', { text: 'needle', path: '/mnt/archil/bot' }, { deadline: 20 });
  assert.match(r.content, /stopped early: out of time/);
  t.mock.restoreAll();

  const single = await runTool(scope, 'search', { text: 'needle', path: '/mnt/archil/bot/d49/needle.md' }, { deadline: Date.now() - 1 });
  assert.match(single.content, /no matches.*out of time/);
  const ok = await runTool(scope, 'search', { text: 'needle', path: '/mnt/archil/bot/d49/needle.md' });
  assert.equal(ok.content, '/mnt/archil/bot/d49/needle.md:1: needle');
});

test('prompt files are skipped once the deadline has passed', async () => {
  const { botDir } = await makeDisks();
  const scope = await createScope({ allowSharedFilesystem: true, botDir });
  try {
    const system = await buildSystemPrompt(scope, { deadline: Date.now() - 1 });
    assert.match(system, /AGENTS\.md \(your job\)">\n\(not loaded: out of time\)/);
    assert.doesNotMatch(system, /plan meals/);
  } finally {
    await scope.close();
  }
});

test('run logs stay together in the run folder even if it is moved mid-run', async () => {
  const { botDir } = await makeDisks();
  const provider = createScriptedProvider([
    async () => {
      await rename(path.join(botDir, 'runs', 'r1'), path.join(botDir, 'runs', 'moved'));
      return say('done');
    },
  ]);
  const result = await runBot({ allowSharedFilesystem: true, botDir, provider, event: { kind: 'message', text: 'x' }, runId: 'r1' });
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(await readdir(path.join(botDir, 'runs')), ['moved']);
  assert.deepEqual((await readdir(path.join(botDir, 'runs', 'moved'))).sort(), ['event.json', 'result.json', 'transcript.jsonl']);
  assert.match(await readFile(path.join(botDir, 'runs', 'moved', 'transcript.jsonl'), 'utf8'), /"done"/);
});

// Same-filesystem mounts share st_dev, so only the mount ID can tell them apart. These need a private
// mount namespace (`unshare -rm`); CI enables unprivileged user namespaces so they run there.
const CHILD = fileURLToPath(new URL('./fixtures/mount-child.mjs', import.meta.url));
function canUnshare() {
  return spawnSync('unshare', ['-rm', 'true']).status === 0;
}
function inNamespace(setup, mode, botDir, calls) {
  const script = `${setup} && exec "${process.execPath}" "${CHILD}" "$@"`;
  const out = execFileSync('unshare', ['-rm', 'sh', '-c', script, 'sh', mode, botDir, ...calls.map((c) => JSON.stringify(c))], { encoding: 'utf8' });
  return JSON.parse(out);
}
const skipNs = () => (process.env.CI ? false : !canUnshare() && 'needs unprivileged user namespaces (unshare -rm)');

test('a same-filesystem bind mount inside the disk is refused: protected run logs get no second name', { skip: skipNs() }, async () => {
  const { botDir } = await makeDisks();
  await mkdir(path.join(botDir, 'runs', 'r1'), { recursive: true });
  await writeFile(path.join(botDir, 'runs', 'r1', 'result.json'), '{"status":"succeeded"}');
  await mkdir(path.join(botDir, 'alias'));
  assert.equal((await stat(path.join(botDir, 'runs'))).dev, (await stat(path.join(botDir, 'alias'))).dev);

  const res = inNamespace(`mount --bind "${botDir}/runs" "${botDir}/alias"`, 'shared', botDir, [
    { name: 'write_file', input: { path: '/mnt/archil/bot/alias/r1/result.json', content: 'forged' } },
    { name: 'read_file', input: { path: '/mnt/archil/bot/alias/r1/result.json' } },
    { name: 'list_dir', input: { path: '/mnt/archil/bot/alias' } },
    { name: 'search', input: { text: 'succeeded', path: '/mnt/archil/bot' } },
  ]);
  assert.equal(res.error, undefined, res.error);
  for (const key of ['write_file /mnt/archil/bot/alias/r1/result.json', 'read_file /mnt/archil/bot/alias/r1/result.json', 'list_dir /mnt/archil/bot/alias']) {
    assert.equal(res[key].isError, true, key);
    assert.match(res[key].content, /another mount/, key);
  }
  // Search reaches the real runs/ folder but skips the alias.
  assert.equal(res['search /mnt/archil/bot'].content, '/mnt/archil/bot/runs/r1/result.json:1: {"status":"succeeded"}');
  assert.equal(await readFile(path.join(botDir, 'runs', 'r1', 'result.json'), 'utf8'), '{"status":"succeeded"}');
});

test('strict mode: a whole mount is accepted, a same-device bind inside it is refused, a bind of a subfolder is refused as a root', { skip: skipNs() }, async () => {
  const { base } = await makeDisks();
  const disk = path.join(base, 'disk');
  const view = path.join(base, 'view');
  await mkdir(disk);
  await mkdir(view);
  // A fresh tmpfs is a whole filesystem; inside it, bind its own runs/ folder to alias/ (same device).
  const setup = [
    `mount -t tmpfs none "${disk}"`,
    `mkdir -p "${disk}/runs/r1" "${disk}/alias" "${disk}/sub"`,
    `echo log > "${disk}/runs/r1/result.json"`,
    `mount --bind "${disk}/runs" "${disk}/alias"`,
    `mount --bind "${disk}/sub" "${view}"`,
  ].join(' && ');
  const strict = inNamespace(setup, 'strict', disk, [
    { name: 'read_file', input: { path: '/mnt/archil/bot/runs/r1/result.json' } },
    { name: 'write_file', input: { path: '/mnt/archil/bot/alias/r1/result.json', content: 'forged' } },
  ]);
  assert.equal(strict.error, undefined, strict.error);
  assert.equal(strict['read_file /mnt/archil/bot/runs/r1/result.json'].content, 'log\n');
  assert.match(strict['write_file /mnt/archil/bot/alias/r1/result.json'].content, /another mount/);

  const subfolderRoot = inNamespace(setup, 'strict', view, []);
  assert.match(subfolderRoot.error, /only the subfolder/);
});
