// What a bot leaves for archie, from the `archie` command to the run's result.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readdir, readFile, symlink, link, writeFile, rm, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { makeEnv, runFixture, filesContaining } from './helpers.js';

const ARCHIE = fileURLToPath(new URL('../../packages/provision/sandbox/archie', import.meta.url));
async function play(t) {
  const env = await makeEnv();
  t.after(() => env.cleanup());
  const outbox = path.join(env.botDir, 'outbox');
  const archie = (...args) => spawnSync('/bin/sh', [ARCHIE, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, ARCHIE_BOT_DIR: env.botDir } });
  const run = async () => (await runFixture(env, 'memory-1')).result;
  return { env, outbox, archie, run };
}

test('a suggestion goes out with its run\'s result, once, as written, and adds no copy to the run\'s logs', async (t) => {
  const { env, outbox, archie, run } = await play(t);
  assert.equal((await run()).suggestions, undefined);
  const fact = `Likes "$(id)" & 'quotes' %s \\n é`;
  const said = archie('remember-about-user', fact);
  assert.equal(said.status, 0, said.stderr);
  const result = await run();
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(result.suggestions, [fact]);
  assert.deepEqual(await readdir(outbox), []);
  assert.equal((await run()).suggestions, undefined);
  assert.deepEqual(await filesContaining(path.join(env.botDir, 'runs'), 'quotes'), []);
});

test('the command takes one short fact and nothing else', async (t) => {
  const { outbox, archie } = await play(t);
  for (const args of [[], ['remember-about-user'], ['remember-about-user', ''], ['else', 'x'], ['remember-about-user', 'x'.repeat(1201)]]) assert.equal(archie(...args).status, 2);
  assert.ok(!existsSync(outbox) || (await readdir(outbox)).length === 0);
});

test('links, big files, folders, other names and files that aren\'t text are not read; what they point to stays', async (t) => {
  const { env, outbox, run } = await play(t);
  await mkdir(path.join(outbox, 'fact-folder'), { recursive: true });
  const secret = path.join(env.homeDir, 'secret');
  await writeFile(secret, 'SECRET');
  await symlink(secret, path.join(outbox, 'fact-link'));
  await link(secret, path.join(outbox, 'fact-hard'));
  await writeFile(path.join(outbox, 'fact-big'), 'x'.repeat(1201));
  await writeFile(path.join(outbox, 'fact-bytes'), Buffer.from([0xff, 0xfe]));
  await writeFile(path.join(outbox, 'fact-empty'), '');
  await writeFile(path.join(outbox, 'other'), 'no');
  spawnSync('mkfifo', [path.join(outbox, 'fact-pipe')]);
  await writeFile(path.join(outbox, 'fact-ok'), 'yes');
  assert.deepEqual((await run()).suggestions, ['yes']);
  assert.equal(await readFile(secret, 'utf8'), 'SECRET');
  assert.deepEqual((await readdir(outbox)).sort(), ['fact-folder', 'other']);
});

test('an outbox that is a link is left alone; more than five are thrown away', async (t) => {
  const { env, outbox, run } = await play(t);
  const elsewhere = path.join(await realpath(env.homeDir), 'x');
  await mkdir(elsewhere);
  await writeFile(path.join(elsewhere, 'fact-a'), 'not mine');
  await symlink(elsewhere, outbox);
  assert.equal((await run()).suggestions, undefined);
  assert.ok(existsSync(path.join(elsewhere, 'fact-a')));
  await rm(outbox);
  await mkdir(outbox);
  for (let i = 0; i < 9; i++) await writeFile(path.join(outbox, `fact-${i}`), `n${i}`);
  assert.deepEqual((await run()).suggestions, ['n0', 'n1', 'n2', 'n3', 'n4']);
  assert.deepEqual(await readdir(outbox), []);
});
