import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, symlink, readdir, rename, link } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { createScope, runTool, LIMITS, TOOL_DEFS } from '@archie/runtime';
import { makeDisks } from './helpers.js';

async function setup(t) {
  const disks = await makeDisks({ profile: '- name: Ada\n' });
  const outside = path.join(disks.base, 'outside');
  await mkdir(outside);
  await writeFile(path.join(outside, 'secret.txt'), 'TOP SECRET');
  const scope = await createScope({ allowSharedFilesystem: true, botDir: disks.botDir, userDir: disks.userDir });
  t.after(() => scope.close());
  const run = (name, input, ctx) => runTool(scope, name, input, ctx);
  return { ...disks, outside, scope, run };
}

const assertOutsideUntouched = async (outside) => {
  assert.deepEqual(await readdir(outside), ['secret.txt']);
  assert.equal(await readFile(path.join(outside, 'secret.txt'), 'utf8'), 'TOP SECRET');
};

test('paths outside the two disks are refused', async (t) => {
  const { run } = await setup(t);
  for (const p of [
    '/etc/passwd',
    'AGENTS.md', // relative
    '/mnt/archil/bot/../user/../../../etc/passwd',
    '/mnt/archil/botx/AGENTS.md', // prefix trick
    '/mnt/archil',
    '/mnt/archil/bot/\0x',
  ]) {
    const r = await run('read_file', { path: p });
    assert.equal(r.isError, true, p);
    assert.match(r.content, /outside|absolute|NUL/, p);
  }
  // `..` that stays inside is fine.
  assert.equal((await run('read_file', { path: '/mnt/archil/bot/memory/../AGENTS.md' })).isError, false);
});

test('links are never followed: reads, writes, listing and search stay on the disk', async (t) => {
  const { botDir, outside, run } = await setup(t);
  await symlink(path.join(outside, 'secret.txt'), path.join(botDir, 'link.txt'));
  await symlink(outside, path.join(botDir, 'linkdir'));
  await symlink(path.join(outside, 'nope'), path.join(botDir, 'dangling'));
  await mkdir(path.join(botDir, 'inner'));
  await symlink('../AGENTS.md', path.join(botDir, 'inner', 'inside-link.md')); // even links that stay inside

  for (const [name, input] of [
    ['read_file', { path: '/mnt/archil/bot/link.txt' }],
    ['read_file', { path: '/mnt/archil/bot/linkdir/secret.txt' }],
    ['read_file', { path: '/mnt/archil/bot/inner/inside-link.md' }],
    ['write_file', { path: '/mnt/archil/bot/linkdir/new.txt', content: 'x' }],
    ['write_file', { path: '/mnt/archil/bot/link.txt', content: 'overwrite' }],
    ['write_file', { path: '/mnt/archil/bot/dangling', content: 'x' }],
    ['write_file', { path: '/mnt/archil/bot/dangling/deeper.txt', content: 'x' }],
    ['list_dir', { path: '/mnt/archil/bot/linkdir' }],
    ['search', { text: 'secret', path: '/mnt/archil/bot/linkdir' }],
  ]) {
    const r = await run(name, input);
    assert.equal(r.isError, true, `${name} ${input.path}`);
    assert.match(r.content, /link|not a folder/, `${name} ${input.path}`);
    assert.doesNotMatch(r.content, /\/proc|archie-rt-/, 'no host paths in errors');
  }
  await assertOutsideUntouched(outside);
  const listing = await run('list_dir', { path: '/mnt/archil/bot' });
  assert.match(listing.content, /^link\.txt@$/m);
  // Search from the root walks past the links without following them.
  assert.equal((await run('search', { text: 'TOP SECRET', path: '/mnt/archil/bot' })).content, 'no matches');
});

test('a folder swapped for a link after the walk started cannot redirect I/O', async (t) => {
  // Pin a folder handle, then replace the folder with a link to the outside (what a concurrent writer
  // on a shared disk could do between "check" and "use"). Work through the pinned handle stays inside.
  const { botDir, outside, scope } = await setup(t);
  await mkdir(path.join(botDir, 'notes'));
  await writeFile(path.join(botDir, 'notes', 'a.md'), 'inside');
  const pinned = await scope.openDir('/mnt/archil/bot/notes');
  try {
    await rename(path.join(botDir, 'notes'), path.join(botDir, 'notes-moved'));
    await symlink(outside, path.join(botDir, 'notes'));
    const fh = await scope.openFileAt(pinned, 'a.md');
    assert.equal(await fh.readFile('utf8'), 'inside');
    await fh.close();
    await assert.rejects(scope.openFileAt(pinned, 'secret.txt'), /ENOENT/);
    const names = [];
    for await (const e of await scope.entries(pinned)) names.push(e.name);
    assert.deepEqual(names, ['a.md']);
  } finally {
    await pinned.close();
  }
  // A fresh lookup by name now meets the link and refuses it.
  await assert.rejects(scope.openFile('/mnt/archil/bot/notes/secret.txt'), /not a folder/);
  await assertOutsideUntouched(outside);
});

test('hard links can not be used to write the same data under another name', async (t) => {
  const { botDir, run } = await setup(t);
  await writeFile(path.join(botDir, 'orig.md'), 'original');
  await link(path.join(botDir, 'orig.md'), path.join(botDir, 'alias.md'));
  const r = await run('write_file', { path: '/mnt/archil/bot/alias.md', content: 'changed' });
  assert.match(r.content, /hard links/);
  assert.equal(await readFile(path.join(botDir, 'orig.md'), 'utf8'), 'original');
});

test('run logs under runs/ cannot be written by tools, by any spelling', async (t) => {
  const { botDir, run } = await setup(t);
  await mkdir(path.join(botDir, 'runs', 'r1'), { recursive: true });
  await writeFile(path.join(botDir, 'runs', 'r1', 'transcript.jsonl'), '{"ok":true}\n');
  for (const p of [
    '/mnt/archil/bot/runs/r1/transcript.jsonl',
    '/mnt/archil/bot/runs/new.json',
    '/mnt/archil/bot/runs',
    '/mnt/archil/bot/memory/../runs/r1/transcript.jsonl',
    '/mnt/archil/bot//runs/./r1/event.json',
  ]) {
    for (const mode of ['overwrite', 'append']) {
      const r = await run('write_file', { path: p, content: 'tampered', mode });
      assert.equal(r.isError, true, p);
      assert.match(r.content, /written by the system only/, p);
    }
  }
  assert.equal(await readFile(path.join(botDir, 'runs', 'r1', 'transcript.jsonl'), 'utf8'), '{"ok":true}\n');
  assert.equal((await run('read_file', { path: '/mnt/archil/bot/runs/r1/transcript.jsonl' })).content, '{"ok":true}\n');
});

test('special files are refused without blocking', async (t) => {
  const { botDir, run } = await setup(t);
  execFileSync('mkfifo', [path.join(botDir, 'pipe')]);
  for (const [name, input] of [
    ['read_file', { path: '/mnt/archil/bot/pipe' }],
    ['write_file', { path: '/mnt/archil/bot/pipe', content: 'x' }],
    ['search', { text: 'x', path: '/mnt/archil/bot/pipe' }],
  ]) {
    const r = await run(name, input);
    assert.equal(r.isError, true, name);
    assert.match(r.content, /not a regular file/, name);
  }
  // Search over the folder skips it.
  assert.equal((await run('search', { text: 'meals', path: '/mnt/archil/bot' })).content, '/mnt/archil/bot/AGENTS.md:1: You plan meals for the user.');
});

test('the user disk is readable but not writable; the bot disk root cannot be overwritten', async (t) => {
  const { run } = await setup(t);
  assert.equal((await run('read_file', { path: '/mnt/archil/user/profile/index.md' })).content, '- name: Ada\n');
  assert.match((await run('write_file', { path: '/mnt/archil/user/profile/x.md', content: 'x' })).content, /read-only/);
  assert.match((await run('write_file', { path: '/mnt/archil/bot', content: 'x' })).content, /disk root/);
});

test('scope setup refuses overlapping or non-folder roots', async () => {
  const { base, botDir, userDir } = await makeDisks();
  await assert.rejects(createScope({ allowSharedFilesystem: true, botDir, userDir: botDir }), /separate/);
  await mkdir(path.join(botDir, 'nested-user'));
  await assert.rejects(createScope({ allowSharedFilesystem: true, botDir, userDir: path.join(botDir, 'nested-user') }), /separate/);
  await assert.rejects(createScope({ allowSharedFilesystem: true, botDir: path.join(userDir, 'profile'), userDir }), /separate/);
  await writeFile(path.join(base, 'file'), 'x');
  await assert.rejects(createScope({ allowSharedFilesystem: true, botDir: path.join(base, 'file') }), /not a folder/);
});

test('without a user disk, /mnt/archil/user is outside scope', async (t) => {
  const { botDir } = await makeDisks();
  const scope = await createScope({ allowSharedFilesystem: true, botDir });
  t.after(() => scope.close());
  const r = await runTool(scope, 'list_dir', { path: '/mnt/archil/user' });
  assert.match(r.content, /outside/);
});

test('write_file creates folders, appends, and enforces its size limit', async (t) => {
  const { botDir, run } = await setup(t);
  assert.match((await run('write_file', { path: '/mnt/archil/bot/a/b/c.md', content: 'one\n' })).content, /wrote 4 bytes/);
  await run('write_file', { path: '/mnt/archil/bot/a/b/c.md', content: 'two\n', mode: 'append' });
  assert.equal(await readFile(path.join(botDir, 'a', 'b', 'c.md'), 'utf8'), 'one\ntwo\n');
  await run('write_file', { path: '/mnt/archil/bot/a/b/c.md', content: '3' });
  assert.equal(await readFile(path.join(botDir, 'a', 'b', 'c.md'), 'utf8'), '3', 'overwrite truncates');
  const big = 'x'.repeat(LIMITS.writeBytes + 1);
  assert.match((await run('write_file', { path: '/mnt/archil/bot/big', content: big })).content, /over/);
  assert.match((await run('write_file', { path: '/mnt/archil/bot/x', content: 'x', mode: 'replace' })).content, /mode/);
  assert.match((await run('write_file', { path: '/mnt/archil/bot/x' })).content, /"content" must be a string/);
});

test('read_file reads in bounded pages without splitting characters', async (t) => {
  const { botDir, run } = await setup(t);
  // 'é' is 2 bytes: put one across the page boundary.
  const text = 'a'.repeat(LIMITS.readBytes - 1) + 'é' + 'tail';
  await writeFile(path.join(botDir, 'long.txt'), text);
  const first = await run('read_file', { path: '/mnt/archil/bot/long.txt' });
  assert.match(first.content, /\[\.\.\. 6 more bytes; read again with offset 99999\]$/);
  assert.ok(!first.content.includes('�'), 'no broken character');
  const rest = await run('read_file', { path: '/mnt/archil/bot/long.txt', offset: 99_999 });
  assert.equal(rest.content, 'étail');
  assert.match((await run('read_file', { path: '/mnt/archil/bot/long.txt', offset: 10_000_000 })).content, /past the end/);
});

test('expected path errors are tool errors without host paths', async (t) => {
  const { botDir, run } = await setup(t);
  await symlink('loop-b', path.join(botDir, 'loop-a'));
  await symlink('loop-a', path.join(botDir, 'loop-b'));
  const cases = [
    [{ path: '/mnt/archil/bot/nope.md' }, /no such file/],
    [{ path: '/mnt/archil/bot' }, /folder/],
    [{ path: '/mnt/archil/bot/AGENTS.md', offset: -1 }, /offset/],
    [{ path: '/mnt/archil/bot/AGENTS.md/x' }, /not a folder/],
    [{ path: `/mnt/archil/bot/${'n'.repeat(300)}` }, /too long/],
    [{ path: `/mnt/archil/bot/${'d/'.repeat(3000)}x` }, /too long|too deep/],
    [{ path: '/mnt/archil/bot/loop-a' }, /link/],
    [{ path: '/mnt/archil/bot/loop-a/x' }, /link|not a folder/],
  ];
  for (const [input, re] of cases) {
    const r = await run('read_file', input);
    assert.equal(r.isError, true, input.path.slice(0, 60));
    assert.match(r.content, re, input.path.slice(0, 60));
    assert.doesNotMatch(r.content, /\/proc|archie-rt-|\/tmp/);
  }
});

test('search is bounded: file size, total data, matches and the run deadline', async (t) => {
  const { botDir, run } = await setup(t);
  await mkdir(path.join(botDir, 'memory', 'facts'), { recursive: true });
  await writeFile(path.join(botDir, 'memory', 'facts', 'diet.md'), 'The user is Vegetarian.\nlikes (spicy) food\n');
  await writeFile(path.join(botDir, 'memory', 'blob.bin'), Buffer.from([0, 1, 2, 0x76, 0x65, 0x67]));
  await writeFile(path.join(botDir, 'huge.txt'), 'vegetarian\n'.repeat(LIMITS.searchFileBytes / 10));
  assert.equal(
    (await run('search', { text: 'vegetarian', path: '/mnt/archil/bot' })).content,
    '/mnt/archil/bot/memory/facts/diet.md:1: The user is Vegetarian.',
    'oversized and binary files are skipped',
  );
  assert.equal((await run('search', { text: 'vegetarian', path: '/mnt/archil/bot', ignore_case: false })).content, 'no matches');
  assert.match((await run('search', { text: '(spicy)', path: '/mnt/archil/bot/memory' })).content, /:2: likes \(spicy\) food/);
  assert.match((await run('search', { text: '(spicy)', path: '/mnt/archil/bot/memory/facts/diet.md' })).content, /:2:/);
  assert.match((await run('search', { text: '', path: '/mnt/archil/bot' })).content, /must not be empty/);

  await writeFile(path.join(botDir, 'many.txt'), 'hit\n'.repeat(LIMITS.searchMatches + 5));
  assert.match((await run('search', { text: 'hit', path: '/mnt/archil/bot' })).content, /stopped early: too many matches/);
  assert.match((await run('search', { text: 'hit', path: '/mnt/archil/bot' }, { deadline: Date.now() - 1 })).content, /stopped early: out of time/);
});

test('list_dir marks folders and links; unknown tools are reported; tool list is stable', async (t) => {
  const { botDir, run } = await setup(t);
  await mkdir(path.join(botDir, 'memory'));
  assert.equal((await run('list_dir', { path: '/mnt/archil/bot' })).content, 'AGENTS.md\nmemory/');
  assert.deepEqual(await run('rm_rf', {}), { content: 'unknown tool "rm_rf"', isError: true });
  assert.deepEqual(TOOL_DEFS.map((t) => t.name), ['read_file', 'write_file', 'list_dir', 'search']);
});
