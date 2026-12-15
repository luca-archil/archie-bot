import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, symlink, readdir } from 'node:fs/promises';
import path from 'node:path';
import { createScope, runTool, LIMITS, TOOL_DEFS } from '@archie/runtime';
import { makeDisks } from './helpers.js';

async function setup() {
  const disks = await makeDisks({ profile: '- name: Ada\n' });
  const outside = path.join(disks.base, 'outside');
  await mkdir(outside);
  await writeFile(path.join(outside, 'secret.txt'), 'TOP SECRET');
  const scope = await createScope({ botDir: disks.botDir, userDir: disks.userDir });
  const run = (name, input) => runTool(scope, name, input);
  return { ...disks, outside, scope, run };
}

test('paths outside the two disks are refused', async () => {
  const { run } = await setup();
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

test('symlinks cannot lead out of a disk, for reads, writes, listing or search', async () => {
  const { botDir, outside, run } = await setup();
  await symlink(path.join(outside, 'secret.txt'), path.join(botDir, 'link.txt'));
  await symlink(outside, path.join(botDir, 'linkdir'));
  await symlink(path.join(outside, 'nope'), path.join(botDir, 'dangling'));

  for (const [name, input] of [
    ['read_file', { path: '/mnt/archil/bot/link.txt' }],
    ['read_file', { path: '/mnt/archil/bot/linkdir/secret.txt' }],
    ['write_file', { path: '/mnt/archil/bot/linkdir/new.txt', content: 'x' }],
    ['write_file', { path: '/mnt/archil/bot/link.txt', content: 'overwrite' }],
    ['write_file', { path: '/mnt/archil/bot/dangling', content: 'x' }],
    ['list_dir', { path: '/mnt/archil/bot/linkdir' }],
    ['search', { text: 'secret', path: '/mnt/archil/bot/linkdir' }],
  ]) {
    const r = await run(name, input);
    assert.equal(r.isError, true, `${name} ${input.path}`);
    assert.match(r.content, /outside its disk|broken link/, `${name} ${input.path}`);
  }
  assert.equal(await readFile(path.join(outside, 'secret.txt'), 'utf8'), 'TOP SECRET');
  assert.deepEqual(await readdir(outside), ['secret.txt']);
  // Search from the root walks past the links without following them.
  const r = await run('search', { text: 'TOP SECRET', path: '/mnt/archil/bot' });
  assert.equal(r.content, 'no matches');
});

test('the user disk is readable but not writable; the bot disk root cannot be overwritten', async () => {
  const { run } = await setup();
  assert.equal((await run('read_file', { path: '/mnt/archil/user/profile/index.md' })).content, '- name: Ada\n');
  assert.match((await run('write_file', { path: '/mnt/archil/user/profile/x.md', content: 'x' })).content, /read-only/);
  assert.match((await run('write_file', { path: '/mnt/archil/bot', content: 'x' })).content, /disk root/);
});

test('without a user disk, /mnt/archil/user is outside scope', async () => {
  const { botDir } = await makeDisks();
  const scope = await createScope({ botDir });
  const r = await runTool(scope, 'list_dir', { path: '/mnt/archil/user' });
  assert.match(r.content, /outside/);
});

test('write_file creates folders, appends, and enforces its size limit', async () => {
  const { botDir, run } = await setup();
  assert.match((await run('write_file', { path: '/mnt/archil/bot/a/b/c.md', content: 'one\n' })).content, /wrote 4 bytes/);
  await run('write_file', { path: '/mnt/archil/bot/a/b/c.md', content: 'two\n', mode: 'append' });
  assert.equal(await readFile(path.join(botDir, 'a', 'b', 'c.md'), 'utf8'), 'one\ntwo\n');
  const big = 'x'.repeat(LIMITS.writeBytes + 1);
  assert.match((await run('write_file', { path: '/mnt/archil/bot/big', content: big })).content, /over/);
  assert.match((await run('write_file', { path: '/mnt/archil/bot/x', content: 'x', mode: 'replace' })).content, /mode/);
  assert.match((await run('write_file', { path: '/mnt/archil/bot/x' })).content, /"content" must be a string/);
});

test('read_file pages long files; missing files and folders give clear errors', async () => {
  const { botDir, run } = await setup();
  await writeFile(path.join(botDir, 'long.txt'), 'a'.repeat(LIMITS.readChars + 10));
  const first = await run('read_file', { path: '/mnt/archil/bot/long.txt' });
  assert.match(first.content, /10 more characters; read again with offset 100000/);
  const rest = await run('read_file', { path: '/mnt/archil/bot/long.txt', offset: LIMITS.readChars });
  assert.equal(rest.content, 'a'.repeat(10));
  assert.equal((await run('read_file', { path: '/mnt/archil/bot/nope.md' })).content, 'no such file or folder');
  assert.match((await run('read_file', { path: '/mnt/archil/bot' })).content, /folder/);
  assert.match((await run('read_file', { path: '/mnt/archil/bot/AGENTS.md', offset: -1 })).content, /offset/);
});

test('list_dir marks folders; search is literal, case-insensitive by default, and skips binary files', async () => {
  const { botDir, run } = await setup();
  await mkdir(path.join(botDir, 'memory', 'facts'), { recursive: true });
  await writeFile(path.join(botDir, 'memory', 'facts', 'diet.md'), 'The user is Vegetarian.\nlikes (spicy) food\n');
  await writeFile(path.join(botDir, 'memory', 'blob.bin'), Buffer.from([0, 1, 2, 0x76, 0x65, 0x67]));
  assert.equal((await run('list_dir', { path: '/mnt/archil/bot' })).content, 'AGENTS.md\nmemory/');
  assert.equal(
    (await run('search', { text: 'vegetarian', path: '/mnt/archil/bot' })).content,
    '/mnt/archil/bot/memory/facts/diet.md:1: The user is Vegetarian.',
  );
  assert.equal((await run('search', { text: 'vegetarian', path: '/mnt/archil/bot', ignore_case: false })).content, 'no matches');
  assert.match((await run('search', { text: '(spicy)', path: '/mnt/archil/bot/memory' })).content, /:2: likes \(spicy\) food/);
  assert.match((await run('search', { text: '', path: '/mnt/archil/bot' })).content, /must not be empty/);
});

test('unknown tools are reported, and the tool list is stable', async () => {
  const { run } = await setup();
  assert.deepEqual(await run('rm_rf', {}), { content: 'unknown tool "rm_rf"', isError: true });
  assert.deepEqual(TOOL_DEFS.map((t) => t.name), ['read_file', 'write_file', 'list_dir', 'search']);
});
