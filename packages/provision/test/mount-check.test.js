// The check in front of every command of the gate and the repro, run for real by sh on sample mountinfo text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createFakeArchil } from '../src/fake-archil.js';
import { checkedArgv, uncheckedArgv, withMountCheck, MOUNTS_REFUSED } from '../scripts/lib/mount-check.mjs';

const OURS = ['dsk-000000000020d43c', 'dsk-000000000020d43d'];
const archil = (src, at = '/mnt/archil/home') => `13:35 27 0:31 / ${at} rw,relatime - fuse.archil ${src} rw,user_id=0,group_id=0`;
const OTHER = ['27 1 254:0 / / rw,relatime shared:1 - ext4 /dev/vda rw', '28 27 0:5 / /proc rw,nosuid - proc proc rw', '29 27 0:6 / /a\\040-\\040b rw master:2 - tmpfs tmpfs rw'];
const A = `${OURS[0]}[aws-us-west-2]`;
const B = `${OURS[1]}[aws-us-west-2]`;

async function dir(t) {
  const d = await mkdtemp(path.join(tmpdir(), 'archie-mounts-'));
  t.after(() => rm(d, { recursive: true, force: true }));
  return d;
}

test('mount check: with only our disks the command runs unchanged', async (t) => {
  const d = await dir(t);
  const file = path.join(d, 'mountinfo');
  const env = { PATH: process.env.PATH, A: "x 'y'\n$z", line: 'kept', n: '7' };
  for (const text of [[...OTHER, archil(A), archil(B, '/mnt/archil/user')].join('\n') + '\n', archil(A)]) { // with and without a last newline
    await writeFile(file, text);
    const script = 'console.log(JSON.stringify([process.argv.slice(1), process.env.A, process.env.line, process.env.n, process.cwd(), require("fs").readFileSync(0, "utf8")])); process.exit(42)';
    const args = ['a b', "it's", '$HOME `x` "q"', '', '*', '-n'];
    const argv = checkedArgv(OURS, [process.execPath, '-e', script, '--', ...args], file);
    const r = spawnSync(argv[0], argv.slice(1), { env, cwd: d, input: 'typed', encoding: 'utf8' });
    assert.equal(r.status, 42, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), [args, env.A, 'kept', '7', d, 'typed']);
    assert.equal(r.stderr, '');
  }
  assert.deepEqual(uncheckedArgv(checkedArgv(OURS, ['x', 'y'])), ['x', 'y']);
});

test('mount check: anything else stops before the command', async (t) => {
  const d = await dir(t);
  const file = path.join(d, 'mountinfo');
  const ran = path.join(d, 'ran');
  for (const [what, lines, ours = OURS] of [
    ['a foreign disk', [...OTHER, archil(A), archil('dsk-00000000000aaaaa[aws-us-west-2]')]],
    ['a foreign disk first', [archil('dsk-00000000000aaaaa[aws-us-west-2]'), archil(A)]],
    ['an id that starts like ours', [archil(`${OURS[0]}0[aws-us-west-2]`)]],
    ['an id ours starts with', [archil(`${OURS[0].slice(0, -1)}[aws-us-west-2]`)]],
    ['no Archil mounts', OTHER],
    ['an empty file', []],
    ['no region part', [archil(A), archil(OURS[0])]],
    ['another format', [archil(`archil:${OURS[0]}`)]],
    ['an empty id', [archil('dsk-[aws-us-west-2]')]],
    ['a pattern for an id', [archil('dsk-*[aws-us-west-2]')]],
    ['a line that ends after the type', [archil(A), '13:35 27 0:31 / /a rw - fuse.archil']],
    ['a missing source', ['13:35 27 0:31 / /a rw - fuse.archil ']],
    ['a line with no separator', [archil(A), '13:35 27 0:31 / /a rw']],
    ['none of ours yet', [archil(A)], []],
    ['a missing file', null],
  ]) {
    await rm(file, { force: true });
    if (lines) await writeFile(file, lines.map((l) => `${l}\n`).join(''));
    const argv = checkedArgv(ours, ['touch', ran], file);
    const r = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8' });
    assert.equal(r.status, MOUNTS_REFUSED, `${what}: ${r.stderr}`);
    assert.match(r.stderr, /the command was not run/, what);
    assert.equal(existsSync(ran), false, what);
  }
});

test('mount check: a refused command is the last one, its sandbox is stopped, and other exit codes pass through', async () => {
  let exitCode = 3;
  const fake = createFakeArchil({ onRun: async () => ({ exitCode }) });
  const api = withMountCheck(fake);
  const disk = await api.createDisk({ name: 'ours' });
  const s = await api.createSandbox({ name: 's', mounts: [{ diskId: disk.id, path: '/a' }] });
  const run = async () => (await api.run(s.id, ['true'], { user: 'root' })).wait();
  assert.equal((await run()).exitCode, 3);
  assert.equal(api.mountProblem(), null);
  const sent = fake.calls.filter(([m]) => m === 'run');
  assert.deepEqual(sent[0].slice(1, 3), [s.id, checkedArgv([disk.id], ['true'])]);
  exitCode = MOUNTS_REFUSED;
  await assert.rejects(run(), /mount check/);
  assert.equal((await fake.getSandbox(s.id)).status, 'stopped');
  await assert.rejects(run(), /mount check/);
  await assert.rejects(api.startSandbox(s.id, { mounts: [{ diskId: disk.id, path: '/a' }] }), /mount check/);
  await assert.rejects(api.resumeSandbox(s.id), /mount check/);
  assert.equal((await fake.getSandbox(s.id)).status, 'stopped');
  assert.equal(fake.calls.filter(([m]) => m === 'run').length, 2, 'not sent');
  assert.equal(await api.deleteSandbox(s.id), true);
  assert.equal(await api.deleteDisk(disk.id), true);
  assert.match(api.mountProblem(), /doesn't show only/);
});

test('mount check: a command whose exit code never came back is a problem too', async () => {
  const proc = (wait) => async () => ({ output: [], kill: async () => {}, wait });
  for (const run of [async () => { throw new Error('connection lost'); }, proc(async () => { throw new Error('connection lost'); }), proc(async () => ({ exitCode: null }))]) {
    const api = withMountCheck({ run });
    await api.run('s', ['true'], {}).then((p) => p.wait()).catch(() => {});
    assert.match(api.mountProblem(), /no exit code seen for 1 command/);
  }
});
