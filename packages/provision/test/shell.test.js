// Runs fileWriteCommand's real shell text in a temporary folder standing in for /mnt/archil, as this user.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileWriteCommand } from '../src/shell.js';

const me = { uid: process.getuid(), gid: process.getgid() };
function disk(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'archie-disk-'));
  const outside = mkdtempSync(path.join(tmpdir(), 'archie-outside-'));
  writeFileSync(path.join(outside, 'secret'), 'keep');
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });
  const run = (key, text, mode = 0o600, { startBy = Math.floor(Date.now() / 1000) + 30, owner = me } = {}) => {
    const command = fileWriteCommand(key, text, { ...owner, mode, startBy });
    assert.ok(command.includes('\ncd -P /mnt/archil\n'));
    return spawnSync('sh', ['-c', command.replace('\ncd -P /mnt/archil\n', `\ncd -P '${root}'\n`)], { encoding: 'utf8' });
  };
  return { root, outside, run };
}

test('the write command makes the folder and the file with their owner and mode, and replaces the file', (t) => {
  const d = disk(t);
  const text = "- name: Sam's $(id) `x` \\ é\n";
  for (const body of [text, 'second\n']) {
    const r = d.run('profile/index.md', body);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(path.join(d.root, 'profile/index.md'), 'utf8'), body);
  }
  assert.equal(statSync(path.join(d.root, 'profile')).mode & 0o777, 0o700);
  assert.equal(statSync(path.join(d.root, 'profile/index.md')).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(path.join(d.root, 'profile')), ['index.md'], 'no staging folder left');
  const top = d.run('AGENTS.md', 'job\n', 0o640);
  assert.equal(top.status, 0, top.stderr);
  assert.equal(statSync(path.join(d.root, 'AGENTS.md')).mode & 0o777, 0o640);
});

test('the write command follows no link and writes into no folder', (t) => {
  for (const [what, plant] of Object.entries({
    'folder is a link': (d) => symlinkSync(d.outside, path.join(d.root, 'profile')),
    'folder is a dangling link': (d) => symlinkSync(path.join(d.outside, 'gone'), path.join(d.root, 'profile')),
    'folder is a file': (d) => writeFileSync(path.join(d.root, 'profile'), 'x'),
    'file is a link': (d) => { mkdirSync(path.join(d.root, 'profile')); symlinkSync(path.join(d.outside, 'secret'), path.join(d.root, 'profile/index.md')); },
    'file is a folder': (d) => mkdirSync(path.join(d.root, 'profile/index.md'), { recursive: true }),
  })) {
    const d = disk(t);
    plant(d);
    const r = d.run('profile/index.md', 'evil\n');
    assert.equal(r.status, 3, `${what}: ${r.stderr}`);
    assert.match(r.stderr, /^archie: /, what);
    assert.deepEqual(readdirSync(d.outside), ['secret'], what);
    assert.equal(readFileSync(path.join(d.outside, 'secret'), 'utf8'), 'keep', what);
    if (what === 'file is a folder') assert.deepEqual(readdirSync(path.join(d.root, 'profile/index.md')), [], what);
    if (lstatSync(path.join(d.root, 'profile')).isDirectory()) assert.ok(readdirSync(path.join(d.root, 'profile')).every((n) => !n.startsWith('.archie-')), what);
  }
});

test('the write command does nothing once it is too late to start, or as anyone but the owner it cannot become', (t) => {
  const late = disk(t);
  const r = late.run('profile/index.md', 'late\n', 0o600, { startBy: Math.floor(Date.now() / 1000) - 1 });
  assert.equal(r.status, 4, r.stderr);
  assert.match(r.stderr, /^archie: too late/);
  assert.deepEqual(readdirSync(late.root), []);
  if (me.uid === 0) return; // root can become anyone
  const other = disk(t);
  const o = other.run('profile/index.md', 'x\n', 0o600, { owner: { uid: me.uid + 1, gid: me.gid } });
  assert.notEqual(o.status, 0, 'cannot switch user, so it must not write');
  assert.deepEqual(readdirSync(other.root), []);
});

test('the write command does nothing when the clock cannot be read or is not a number', (t) => {
  for (const clock of ['exit 1', 'echo', 'echo soon', 'echo 1e3', 'echo " "']) {
    const d = disk(t);
    const bin = mkdtempSync(path.join(tmpdir(), 'archie-bin-'));
    t.after(() => rmSync(bin, { recursive: true, force: true }));
    writeFileSync(path.join(bin, 'date'), `#!/bin/sh\n${clock}\n`, { mode: 0o755 });
    const command = fileWriteCommand('profile/index.md', 'x\n', { ...me, mode: 0o600, startBy: Math.floor(Date.now() / 1000) + 30 })
      .replace('\ncd -P /mnt/archil\n', `\ncd -P '${d.root}'\n`);
    const r = spawnSync('sh', ['-c', command], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    assert.equal(r.status, 4, `${clock}: ${r.stderr}`);
    assert.match(r.stderr, /too late to start, or no clock/);
    assert.deepEqual(readdirSync(d.root), [], clock);
  }
});
