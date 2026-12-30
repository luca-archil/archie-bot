// Runs the real program from shared-folders.js on stand-in folders, as root of a mount namespace of its own where the system allows one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { attachArgv, eraseArgv, foldersNote, readAttached, readErased } from '../src/shared-folders.js';

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const canMount = spawnSync('unshare', ['-rm', 'true']).status === 0;
const skip = canMount ? false : 'no mount namespaces here';

function place(t) {
  const top = mkdtempSync(path.join(os.tmpdir(), 'archie-shared-'));
  t.after(() => rmSync(top, { recursive: true, force: true }));
  const [bot, disk, other] = ['bot', 'disk', 'other'].map((d) => { const p = path.join(top, d); mkdirSync(p); return p; });
  /** Steps in one namespace: a list of folders to attach, or a shell line. Returns what each printed. */
  const run = (...steps) => {
    const quote = (a) => a.map((x) => `'${x.replaceAll("'", `'\\''`)}'`).join(' ');
    const script = steps.map((s) => `${typeof s === 'string' ? s : quote([process.execPath, ...attachArgv(bot, disk, s, { uid: 0, gid: 0 }).slice(1)])}; echo "|$?"; echo ==`).join('\n');
    const r = spawnSync('unshare', ['-rm', 'sh', '-c', script], { encoding: 'utf8', cwd: top });
    return r.stdout.split('==\n').slice(0, -1).map((x) => { const i = x.lastIndexOf('|'); return { stdout: x.slice(0, i).trim(), exitCode: Number(x.slice(i + 1)) }; });
  };
  return { top, bot, disk, other, run };
}

test('two bots see the same live files; one taken away is gone from the next run on, its files are not', { skip }, (t) => {
  const p = place(t);
  const [first, , , again, look] = p.run([{ id: A, name: 'plans' }, { id: B, name: 'notes' }], 'echo one > bot/shared/plans/x', 'echo two > bot/shared/notes/y',
    [{ id: B, name: 'notes' }], 'ls bot/shared; cat bot/shared/notes/y; grep -c "/bot/" /proc/self/mounts');
  assert.deepEqual([readAttached(first), readAttached(again)], [[], []]);
  assert.equal(look.stdout, 'notes\ntwo\n1', 'and attached once, not on top of itself');
  assert.equal(readFileSync(path.join(p.disk, A, 'x'), 'utf8'), 'one\n');
});

test('none: nothing is made in the bot\'s folder', { skip }, (t) => {
  const p = place(t);
  assert.deepEqual(readAttached(p.run([])[0]), []);
  assert.deepEqual([readdirSync(p.bot), readdirSync(p.disk)], [[], []]);
});

test('a link the bot left in the way is not followed', { skip }, (t) => {
  const p = place(t);
  symlinkSync(p.other, path.join(p.bot, 'shared'));
  assert.deepEqual(readAttached(p.run([{ id: A, name: 'plans' }])[0]), ['plans']);
  rmSync(path.join(p.bot, 'shared'));
  mkdirSync(path.join(p.bot, 'shared'));
  symlinkSync(p.other, path.join(p.bot, 'shared', 'plans'));
  const [r, look] = p.run([{ id: A, name: 'plans' }, { id: B, name: 'notes' }], 'grep -c "/other" /proc/self/mounts');
  assert.deepEqual([readAttached(r), look.stdout, readdirSync(p.other)], [['plans'], '0', []]);
});

test('what a bot wrote itself where a folder was stays', { skip }, (t) => {
  const p = place(t);
  mkdirSync(path.join(p.bot, 'shared', 'mine'), { recursive: true });
  writeFileSync(path.join(p.bot, 'shared', 'mine', 'x'), 'x');
  mkdirSync(path.join(p.bot, 'shared', 'drafts'));
  p.run([]);
  assert.ok(existsSync(path.join(p.bot, 'shared', 'mine', 'x')));
  p.run([{ id: A, name: 'plans' }], [{ id: B, name: 'notes' }], []);
  assert.deepEqual(readdirSync(path.join(p.bot, 'shared')).toSorted(), ['drafts', 'mine'], 'an empty directory of its own too; only the places of folders it had go');
});

test('a cold start in between: the place of a folder taken away still goes, and what the bot made stays', { skip }, (t) => {
  const p = place(t);
  const names = () => readdirSync(path.join(p.bot, 'shared')).toSorted();
  const both = [{ id: A, name: 'plans' }, { id: B, name: 'notes' }];
  // Each run() has mounts of its own, so the next one starts with none, like a cold start.
  p.run(both, 'echo two > bot/shared/notes/y');
  mkdirSync(path.join(p.bot, 'shared', 'drafts'));
  assert.deepEqual(names(), ['drafts', 'notes', 'plans']);
  assert.equal(statSync(path.join(p.bot, 'shared', 'plans')).mode & 0o222, 0, 'nobody writes to the place itself');
  const [r, look] = p.run([both[1]], 'cat bot/shared/notes/y');
  assert.deepEqual([readAttached(r), look.stdout, names()], [[], 'two', ['drafts', 'notes']]);
  p.run([]);
  assert.deepEqual([names(), readdirSync(p.disk).toSorted()], [['drafts'], [A, B]]);
});

test('an empty directory of the bot\'s own with the name of a folder it gets stays its own', { skip }, (t) => {
  const p = place(t);
  const own = path.join(p.bot, 'shared', 'plans');
  mkdirSync(own, { recursive: true });
  const { mode } = statSync(own);
  const [r, look] = p.run([{ id: A, name: 'plans' }], 'echo one > bot/shared/plans/x; ls bot/shared/plans', []);
  assert.deepEqual([readAttached(r), look.stdout, readdirSync(own)], [[], 'x', []], 'attached on it, and taken away');
  p.run([{ id: A, name: 'plans' }]);
  p.run([]); // and after a cold start
  assert.equal(statSync(own).mode, mode);
});

test('one that can\'t be taken away stops the run', { skip }, (t) => {
  const p = place(t);
  mkdirSync(path.join(p.top, 'bin'));
  writeFileSync(path.join(p.top, 'bin', 'umount'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const [first, , r] = p.run([{ id: A, name: 'plans' }], 'PATH="$PWD/bin:$PATH"', []);
  assert.deepEqual(readAttached(first), []);
  assert.throws(() => readAttached(r), /exited 1/);
});

test('deleting one deletes its files, and nothing a link in it leads to', (t) => {
  const p = place(t);
  for (const id of [A, B]) { mkdirSync(path.join(p.disk, id)); writeFileSync(path.join(p.disk, id, 'x'), id); }
  writeFileSync(path.join(p.other, 'keep'), 'k');
  symlinkSync(p.other, path.join(p.disk, A, 'link'));
  const erase = () => { const r = spawnSync(process.execPath, eraseArgv(p.disk, A).slice(9), { encoding: 'utf8' }); return { stdout: r.stdout, exitCode: r.status }; };
  readErased(erase());
  readErased(erase()); // again, after one that broke off
  assert.deepEqual([readdirSync(p.disk), readdirSync(p.other)], [[B], ['keep']]);
});

test('only an id and a plain name get into the command', () => {
  for (const bad of [{ id: '../x', name: 'a' }, { id: A, name: '../a' }, { id: A, name: 'a b' }, { id: A, name: '' }]) assert.throws(() => attachArgv('/b', '/d', [bad]), TypeError);
  assert.throws(() => eraseArgv('/d', '..'), TypeError);
  assert.throws(() => readAttached({ stdout: 'no', exitCode: 0 }));
  assert.throws(() => readErased({ stdout: '{"gone":false}', exitCode: 0 }));
});

test('a run is told which it has and which it can\'t open', () => {
  assert.equal(foldersNote([]), '');
  const note = foldersNote([{ id: A, name: 'plans' }, { id: B, name: 'notes' }], ['notes']);
  assert.match(note, /shared\/plans\//);
  assert.match(note, /can't be opened right now: notes/);
  assert.doesNotMatch(note, /shared\/notes\//);
});
