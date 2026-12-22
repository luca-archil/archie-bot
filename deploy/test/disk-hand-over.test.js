import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { earlyLine } from '../disk-log.js';
import { DATA_ROOT, USERS, dropToImageUser, openOnDataDisk } from '../isolate.js';

const me = { uid: process.getuid(), gid: process.getgid(), groups: [] };
// The tests' data disk is the fixture's data folder.
const within = (dir) => (path) => openOnDataDisk(path, { root: join(dir, 'data') });
const pause = () => new Promise((resolve) => setTimeout(resolve, 20));
const changed = (path) => lstatSync(path).ctimeMs;
function disk(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hand-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'data/backups/pre-a'), { recursive: true, mode: 0o700 });
  mkdirSync(join(dir, 'data/logs'), { mode: 0o700 });
  mkdirSync(join(dir, 'outside'));
  mkdirSync(join(dir, 'data-2'));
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
  utimesSync(dump, new Date('2026-12-01'), new Date('2026-12-01')); // an old file: on an Archil disk a new one's time still settles after the write
  const [before, written, outside] = [changed(vault), statSync(dump).mtimeMs, changed(join(dir, 'outside'))];
  const link = changed(join(dir, 'data/link'));
  await pause();
  const dropped = [];
  await dropToImageUser({ env, to: me, openFolder: within(dir), giveUp: async (to) => { dropped.push(to, changed(vault) > before, changed(dump) > before); } });
  assert.deepEqual(dropped, [me, true, true], 'the files change hands first, then root is given up');
  assert.equal(statSync(vault).mode & 0o777, 0o600, 'modes stay');
  assert.deepEqual([statSync(dump).mtimeMs, readFileSync(dump, 'utf8')], [written, 'old'], 'an old backup is not rewritten');
  assert.equal(changed(join(dir, 'outside')), outside, 'a link is not followed');
  assert.equal(changed(join(dir, 'data/link')), link, 'nor changed itself');
  if (process.getuid() !== 0) { // a file it may not hand over stops the start: root is not given up on a disk the service cannot use
    await assert.rejects(dropToImageUser({ env, to: { uid: 0, gid: 0, groups: [] }, openFolder: within(dir), giveUp: () => assert.fail('must not go on') }), { code: 'EPERM' });
  }
});

test('nothing off the data disk is handed over: a relative path, the whole file system, another mounted disk, a folder next to it', async (t) => {
  const { dir, env } = disk(t);
  const before = changed(env.ARCHIE_VAULT_FILE);
  await pause();
  const given = [];
  const run = (vars, openFolder) => dropToImageUser({ env: vars, openFolder, giveUp: async (to) => given.push(to) });
  await run({ ARCHIE_VAULT_FILE: 'keys.json', ARCHIE_LOG_DIR: 'logs' }, within(dir));
  await run({ ARCHIE_VAULT_FILE: '/keys.json' });
  await run(env); // a real folder, but not under /mnt/archil
  assert.equal(changed(env.ARCHIE_VAULT_FILE), before);
  assert.deepEqual(given, [USERS.node, USERS.node, USERS.node], 'the start goes on as the image\'s user');
  const refused = [dir, join(dir, 'outside'), join(dir, 'data-2'), join(dir, 'data/../outside'), join(dir, 'data/missing/logs'), '/', '/proc', '/dev/shm'];
  for (const path of refused) assert.equal(await within(dir)(path), null, path);
  for (const path of ['/dev/shm', '/dev', '/proc', '/app', '/mnt', `${DATA_ROOT}-other`]) assert.equal(await openOnDataDisk(path), null, path);
  for (const path of ['/proc', '/dev']) assert.equal(await openOnDataDisk(path, { root: '/' }), null, `${path}: below the root, but another mount`);
  const found = await within(dir)(join(dir, 'data/logs'));
  assert.equal((await found.handle.stat()).ino, statSync(join(dir, 'data/logs')).ino);
  await found.handle.close();
});

test('a link on the way to any configured folder, or a file with a second name, stops the hand-over', async (t) => {
  const { dir, env } = disk(t);
  symlinkSync(join(dir, 'outside'), join(dir, 'data/way'));
  mkdirSync(join(dir, 'outside/logs'));
  const before = changed(env.ARCHIE_VAULT_FILE);
  await pause();
  const giveUp = () => assert.fail('must not go on');
  for (const ARCHIE_LOG_DIR of [join(dir, 'data/way'), join(dir, 'data/way/logs')]) {
    await assert.rejects(dropToImageUser({ env: { ...env, ARCHIE_LOG_DIR }, to: me, openFolder: within(dir), giveUp }), (e) => ['ELOOP', 'ENOTDIR'].includes(e.code));
  }
  assert.equal(changed(env.ARCHIE_VAULT_FILE), before, 'every folder is checked before the first one changes');
  linkSync(join(dir, 'outside/file'), join(dir, 'data/backups/second-name'));
  const outside = changed(join(dir, 'outside/file'));
  await pause();
  await assert.rejects(dropToImageUser({ env, to: me, openFolder: within(dir), giveUp }), { code: 'EMLINK' });
  assert.equal(changed(join(dir, 'outside/file')), outside);
});

test('the line of a start that stops early goes only into a plain file in a log folder on the data disk, and removes nothing', async (t) => {
  const { dir, env } = disk(t);
  const logs = env.ARCHIE_LOG_DIR;
  const today = `${new Date().toISOString().slice(0, 10)}.log`;
  const say = (folder, openFolder = within(dir)) => earlyLine(folder, 'start: stopped', { openFolder });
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
  assert.equal(await say(logs, (path) => openOnDataDisk(path)), false, 'a real folder off the data disk');
  assert.deepEqual(readdirSync(join(dir, 'outside')).sort(), ['2020-01-01.log', 'file']);
  assert.equal(readFileSync(join(dir, 'outside/file'), 'utf8'), 'theirs');
});

// Real mounts, in a namespace of this test's own (nothing outside sees them): another disk, and a folder of the same disk bound in.
const unshare = ['-rm', '--propagation', 'private'];
const mounts = spawnSync('unshare', [...unshare, 'true']).status === 0;
test('a mount inside the data disk is not the data disk: nothing in it is created or handed over, even with the same device number', { skip: !mounts && 'needs unshare' }, (t) => {
  const { dir } = disk(t);
  mkdirSync(join(dir, 'data/bound'));
  const script = `
    import assert from 'node:assert/strict';
    import { lstatSync, readdirSync, statSync, writeFileSync } from 'node:fs';
    import { earlyLine } from ${JSON.stringify(new URL('../disk-log.js', import.meta.url).href)};
    import { dropToImageUser, openOnDataDisk } from ${JSON.stringify(new URL('../isolate.js', import.meta.url).href)};
    const [data, outside] = process.argv.slice(1);
    const openFolder = (path) => openOnDataDisk(path, { root: data });
    assert.equal(statSync(data + '/bound').dev, statSync(data).dev, 'the bound folder has the same device number');
    for (const folder of ['/logs', '/bound']) {
      assert.equal(await earlyLine(data + folder, 'start: stopped', { openFolder }), false, folder);
      assert.equal(await openFolder(data + folder), null, folder);
    }
    assert.deepEqual([readdirSync(data + '/logs'), readdirSync(outside)], [[], ['file']], 'not even an empty file is left');
    writeFileSync(data + '/logs/theirs', '');
    const times = () => [outside, outside + '/file', data + '/logs', data + '/logs/theirs', data + '/keys.json'].map((p) => lstatSync(p).ctimeMs);
    const before = times();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await dropToImageUser({ env: { ARCHIE_VAULT_FILE: data + '/keys.json', ARCHIE_LOG_DIR: data + '/logs' }, to: { uid: 0, gid: 0, groups: [] }, openFolder, giveUp: async () => {} });
    const after = times();
    assert.deepEqual(after.slice(0, 4), before.slice(0, 4), 'what is mounted inside keeps its owner');
    assert.notEqual(after[4], before[4], 'the vault on the disk itself changed hands');`;
  const run = spawnSync('unshare', [...unshare, 'sh', '-ec', 'mount -t tmpfs none "$1/logs"; mount --bind "$2" "$1/bound"; exec "$0" --input-type=module -e "$3" "$1" "$2"',
    process.execPath, join(dir, 'data'), join(dir, 'outside'), script], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
});
