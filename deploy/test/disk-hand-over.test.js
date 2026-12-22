import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { earlyLine } from '../disk-log.js';
import { USERS, dropToImageUser, openOnDataDisk } from '../isolate.js';

const me = { uid: process.getuid(), gid: process.getgid(), groups: [] };
// The temporary folder may be on the image's own disk, so the tests say which disk that is: none, or the folder's own.
const onDisk = (path) => openOnDataDisk(path, { imageDisk: -1 });
const pause = () => new Promise((resolve) => setTimeout(resolve, 20));
const changed = (path) => lstatSync(path).ctimeMs;
function disk(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hand-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'data/backups/pre-a'), { recursive: true, mode: 0o700 });
  mkdirSync(join(dir, 'data/logs'), { mode: 0o700 });
  mkdirSync(join(dir, 'outside'));
  writeFileSync(join(dir, 'outside/file'), 'theirs');
  writeFileSync(join(dir, 'data/keys.json'), '{}', { mode: 0o600 });
  writeFileSync(join(dir, 'data/backups/pre-a/database.dump'), 'old', { mode: 0o600 });
  const env = { ARCHIE_VAULT_FILE: join(dir, 'data/keys.json'), ARCHIE_DISCORD_FILE: join(dir, 'data/discord-keys.json'), ARCHIE_LOG_DIR: join(dir, 'data/logs') };
  return { dir, env };
}

test('without separate users, what an image that ran as root left on the disk is handed over before root is given up', async (t) => {
  const { dir, env } = disk(t);
  symlinkSync(join(dir, 'outside'), join(dir, 'data/link'));
  const [vault, dump] = [join(dir, 'data/keys.json'), join(dir, 'data/backups/pre-a/database.dump')];
  const [before, written, outside] = [changed(vault), statSync(dump).mtimeMs, changed(join(dir, 'outside'))];
  await pause();
  const dropped = [];
  await dropToImageUser({ env, to: me, openFolder: onDisk, giveUp: async (to) => { dropped.push(to, changed(vault) > before, changed(dump) > before); } });
  assert.deepEqual(dropped, [me, true, true], 'the files change hands first, then root is given up');
  assert.equal(statSync(vault).mode & 0o777, 0o600, 'modes stay');
  assert.deepEqual([statSync(dump).mtimeMs, readFileSync(dump, 'utf8')], [written, 'old'], 'an old backup is not rewritten');
  assert.equal(changed(join(dir, 'outside')), outside, 'a link is not followed');
  if (process.getuid() !== 0) { // a file it may not hand over stops the start: root is not given up on a disk the service cannot use
    await assert.rejects(dropToImageUser({ env, to: { uid: 0, gid: 0, groups: [] }, openFolder: onDisk, giveUp: () => assert.fail('must not go on') }), { code: 'EPERM' });
  }
});

test('nothing off the data disk is handed over: a relative path, the whole file system, the image\'s own disk', async (t) => {
  const { dir, env } = disk(t);
  const before = changed(env.ARCHIE_VAULT_FILE);
  await pause();
  const own = statSync(dir).dev;
  const given = [];
  const run = (vars, openFolder) => dropToImageUser({ env: vars, openFolder, giveUp: async (to) => given.push(to) });
  await run({ ARCHIE_VAULT_FILE: 'keys.json', ARCHIE_LOG_DIR: 'logs' }, onDisk);
  await run({ ARCHIE_VAULT_FILE: '/keys.json' });
  await run(env, (path) => openOnDataDisk(path, { imageDisk: own }));
  assert.equal(changed(env.ARCHIE_VAULT_FILE), before);
  assert.deepEqual(given, [USERS.node, USERS.node, USERS.node], 'the start goes on as the image\'s user');
  assert.equal(await openOnDataDisk(join(dir, 'missing/logs'), { imageDisk: -1 }), null);
});

test('a link on the way to any configured folder, or a file with a second name, stops the hand-over', async (t) => {
  const { dir, env } = disk(t);
  symlinkSync(join(dir, 'outside'), join(dir, 'way'));
  mkdirSync(join(dir, 'outside/logs'));
  const before = changed(env.ARCHIE_VAULT_FILE);
  await pause();
  const giveUp = () => assert.fail('must not go on');
  for (const ARCHIE_LOG_DIR of [join(dir, 'way'), join(dir, 'way/logs')]) {
    await assert.rejects(dropToImageUser({ env: { ...env, ARCHIE_LOG_DIR }, to: me, openFolder: onDisk, giveUp }), (e) => ['ELOOP', 'ENOTDIR'].includes(e.code));
  }
  assert.equal(changed(env.ARCHIE_VAULT_FILE), before, 'every folder is checked before the first one changes');
  linkSync(join(dir, 'outside/file'), join(dir, 'data/backups/second-name'));
  const outside = changed(join(dir, 'outside/file'));
  await pause();
  await assert.rejects(dropToImageUser({ env, to: me, openFolder: onDisk, giveUp }), { code: 'EMLINK' });
  assert.equal(changed(join(dir, 'outside/file')), outside);
});

test('the line of a start that stops early goes only into a plain file in a log folder on the data disk, and removes nothing', async (t) => {
  const { dir, env } = disk(t);
  const logs = env.ARCHIE_LOG_DIR;
  const today = `${new Date().toISOString().slice(0, 10)}.log`;
  const say = (folder, openFolder = onDisk) => earlyLine(folder, 'start: stopped', { openFolder });
  writeFileSync(join(logs, '2020-01-01.log'), 'old');
  assert.equal(await say(logs), true);
  assert.match(readFileSync(join(logs, today), 'utf8'), /^\S+Z start: stopped\n$/);
  assert.equal(existsSync(join(logs, '2020-01-01.log')), true, 'old logs are not pruned here');
  rmSync(join(logs, today));

  writeFileSync(join(dir, 'outside/2020-01-01.log'), 'theirs');
  symlinkSync(join(dir, 'outside'), join(dir, 'data/linked-logs'));
  assert.equal(await say(join(dir, 'data/linked-logs')), false, 'a log folder that is a link');
  symlinkSync(join(dir, 'outside/file'), join(logs, today));
  assert.equal(await say(logs), false, 'a day log that is a link');
  rmSync(join(logs, today));
  linkSync(join(dir, 'outside/file'), join(logs, today));
  assert.equal(await say(logs), false, 'a day log with a second name');
  assert.equal(await say('logs'), false);
  assert.equal(await say(undefined), false);
  assert.equal(await say(logs, (path) => openOnDataDisk(path, { imageDisk: statSync(dir).dev })), false, 'the image\'s own disk');
  assert.deepEqual(readdirSync(join(dir, 'outside')).sort(), ['2020-01-01.log', 'file']);
  assert.equal(readFileSync(join(dir, 'outside/file'), 'utf8'), 'theirs');
});
