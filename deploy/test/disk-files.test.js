// Runs disk-files.js's real shell text in a temporary folder standing in for /mnt/archil, as this user, and checks
// the control-host calls (files API, exec) against a stand-in fetch. No Archil calls.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDiskControl } from '../archil-disk-control.js';
import { CHUNK_BYTES, CLOCK_SLACK_S, MAX_SKEW_S, RUN_LIMIT_S, START_WITHIN_S, chunkCommand, dropBackups, dropBackupsCommand, writeDiskFile } from '../disk-files.js';
import { asideName } from '../release-backups.js';
import { createExecFence } from '../exec-fence.js';

const noFence = async () => {};
const PROBE = 'echo "archie-clock $(date +%s)"';

const me = { uid: process.getuid(), gid: process.getgid() };
const NAME = '2026-12-18T05-00-00-000Z';

function disk(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'archie-hosting-'));
  const outside = mkdtempSync(path.join(tmpdir(), 'archie-outside-'));
  writeFileSync(path.join(outside, 'secret'), 'keep');
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });
  const commands = [];
  const exec = async (command) => {
    if (command === PROBE) return { exitCode: 0, stdout: `archie-clock ${Math.floor(Date.now() / 1000)}\n`, stderr: '' };
    commands.push(command);
    assert.ok(command.includes('\ncd -P /mnt/archil\n'));
    const r = spawnSync('sh', ['-c', command.replace('\ncd -P /mnt/archil\n', `\ncd -P '${root}'\n`)], { encoding: 'utf8' });
    return { exitCode: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const leftovers = () => readdirSync(root).filter((n) => n.startsWith('.archie-'));
  return { root, outside, exec, commands, leftovers };
}

test('a file bigger than one piece arrives whole, in its folder, with mode 600 and nothing left over', async (t) => {
  const d = disk(t);
  const dump = randomBytes(CHUNK_BYTES * 2 + 17);
  await writeDiskFile(d.exec, `${NAME}/database.dump`, dump, { owner: me, fence: noFence });
  assert.equal(d.commands.length, 3, 'one exec per piece');
  assert.ok(d.commands.every((c) => Buffer.byteLength(c) < 100 * 1024), 'each command under Archil\'s 100 KiB cap');
  assert.deepEqual(readFileSync(path.join(d.root, NAME, 'database.dump')), dump);
  assert.equal(statSync(path.join(d.root, NAME)).mode & 0o777, 0o700);
  assert.equal(statSync(path.join(d.root, NAME, 'database.dump')).mode & 0o777, 0o600);
  assert.deepEqual(d.leftovers(), []);
  // An empty file and a top-level key, replaced.
  await writeDiskFile(d.exec, 'keys.json', Buffer.from('{"a":1}'), { owner: me, fence: noFence });
  await writeDiskFile(d.exec, 'keys.json', Buffer.alloc(0), { owner: me, fence: noFence });
  assert.equal(readFileSync(path.join(d.root, 'keys.json'), 'utf8'), '');
  assert.deepEqual(d.leftovers(), []);
});

test('old backups are deleted whole, each only while it is the one that was listed; a link and what it leads to stay', async (t) => {
  const d = disk(t);
  const [old, kept] = [`pre-${'1'.repeat(16)}`, `pre-${'2'.repeat(16)}`];
  const AT = Date.parse('2026-12-01T10:00:00.000Z');
  const all = path.join(d.root, 'backups');
  const make = (name, seconds = 0) => {
    mkdirSync(path.join(all, name, 'retry'), { recursive: true });
    for (const file of ['complete.json', 'database.dump', 'retry/database.dump']) { writeFileSync(path.join(all, name, file), 'x'); utimesSync(path.join(all, name, file), AT / 1000 - 60, AT / 1000 - 60); }
    utimesSync(path.join(all, name, 'retry/database.dump'), AT / 1000 + seconds, AT / 1000 + seconds);
  };
  make(old); make(kept);
  symlinkSync(d.outside, path.join(all, old, 'vault.json')); // inside a backup: the link goes, not what it names
  const until = [];
  const drop = (names, more) => dropBackups(d.exec, { owner: me, fence: async (at) => { until.push(at); }, inside: 'backups', backups: names.map((name) => ({ name, at: AT })), ...more });
  await drop([old]);
  assert.deepEqual(readdirSync(all), [kept]);
  assert.ok(until[0] >= Date.now() + (RUN_LIMIT_S + CLOCK_SLACK_S) * 1000, 'the fence outlasts the command');
  await drop([old]); // gone already
  // Another backup is at the same place by now: it is put back whole, and the rest is not touched.
  make(old, 5);
  await assert.rejects(drop([old, kept]), /exited 3: archie: a backup changed/);
  assert.deepEqual(readdirSync(all).sort(), [old, kept]);
  assert.deepEqual(readdirSync(path.join(all, old)).sort(), ['complete.json', 'database.dump', 'retry']);
  // The name to move it to is taken: nothing goes.
  make(old);
  mkdirSync(path.join(all, asideName(old)));
  await assert.rejects(drop([old]), /a leftover is in the way/);
  rmSync(path.join(all, asideName(old)), { recursive: true });
  rmSync(path.join(all, old), { recursive: true });
  symlinkSync(d.outside, path.join(all, old));
  await assert.rejects(drop([old, kept]), /exited 3: archie: a backup is a link/);
  assert.deepEqual(readdirSync(d.outside), ['secret']);
  assert.ok(readdirSync(all).includes(kept));
  // The folder of all backups swapped for a link.
  const e = disk(t);
  mkdirSync(path.join(e.outside, old));
  symlinkSync(e.outside, path.join(e.root, 'backups'));
  const backups = [{ name: old, at: AT }];
  await assert.rejects(dropBackups(e.exec, { owner: me, fence: noFence, inside: 'backups', backups }), /not a folder/);
  assert.deepEqual(readdirSync(e.outside).sort(), [old, 'secret'].sort());
  // On the backups disk they are at its root, and only the operator writes there.
  mkdirSync(path.join(e.root, NAME));
  await dropBackups(e.exec, { owner: me, fence: noFence, backups: [{ name: NAME, at: AT }] });
  assert.deepEqual(readdirSync(e.root), ['backups']);
  for (const name of ['..', '.', 'keys.json', `${old}/..`, `${old}'`, `${old}\n`, '.pending-aB3dE6', '.replaced-aB3dE6', undefined]) {
    assert.throws(() => dropBackupsCommand({ owner: me, startBy: 1, inside: 'backups', backups: [{ name, at: AT }] }), /bad backup/, String(name));
  }
  for (const wrong of [[], [{ name: old }], [{ name: old, at: '1' }]]) assert.throws(() => dropBackupsCommand({ owner: me, startBy: 1, backups: wrong }), /bad backup/);
  // No fence, or a clock that is off: nothing is sent that deletes.
  const sent = d.commands.length;
  await assert.rejects(drop([kept], { fence: undefined }), /needs a fence/);
  await assert.rejects(drop([kept], { now: () => Date.now() + 60_000 }), /clock is more than/);
  assert.equal(d.commands.length, sent);
});

test('a write follows no link, writes into no folder, and leaves the old file when a piece goes wrong', async (t) => {
  for (const [what, plant] of Object.entries({
    'folder is a link': (d) => symlinkSync(d.outside, path.join(d.root, NAME)),
    'folder is a file': (d) => writeFileSync(path.join(d.root, NAME), 'x'),
    'file is a link': (d) => { mkdirSync(path.join(d.root, NAME)); symlinkSync(path.join(d.outside, 'secret'), path.join(d.root, NAME, 'vault.json')); },
    'file is a folder': (d) => mkdirSync(path.join(d.root, NAME, 'vault.json'), { recursive: true }),
  })) {
    const d = disk(t);
    plant(d);
    await assert.rejects(writeDiskFile(d.exec, `${NAME}/vault.json`, Buffer.from('sealed'), { owner: me, fence: noFence }), /exited 3: archie: /, what);
    assert.deepEqual(readdirSync(d.outside), ['secret'], what);
    assert.equal(readFileSync(path.join(d.outside, 'secret'), 'utf8'), 'keep', what);
    assert.deepEqual(d.leftovers(), [], `${what}: staging removed`);
    if (lstatSync(path.join(d.root, NAME)).isDirectory() && what === 'file is a folder') assert.deepEqual(readdirSync(path.join(d.root, NAME, 'vault.json')), []);
  }
  // A piece lost on the way: the size check stops it, and the file that was there stays.
  const d = disk(t);
  writeFileSync(path.join(d.root, 'keys.json'), 'old');
  let n = 0;
  const lossy = (command) => d.exec(command !== PROBE && n++ === 0 ? command.replace(/printf %s '[^']*'/, "printf %s ''") : command);
  await assert.rejects(writeDiskFile(lossy, 'keys.json', randomBytes(CHUNK_BYTES + 1), { owner: me, fence: noFence }), /wrong size/);
  assert.equal(readFileSync(path.join(d.root, 'keys.json'), 'utf8'), 'old');
  assert.deepEqual(d.leftovers(), []);
});

test('only plain keys, owners and staging names make a command', async () => {
  for (const key of ['../x', 'a/b/c', '/abs', 'a/..', '.hidden', 'x y', '']) {
    await assert.rejects(writeDiskFile(assert.fail, key, Buffer.from('x'), { owner: me, fence: noFence }), /bad file key/, key);
  }
  await assert.rejects(writeDiskFile(assert.fail, 'keys.json', Buffer.from('x'), { owner: { uid: -1, gid: 0 } }), /bad uid/);
  assert.throws(() => chunkCommand({ owner: me, fence: noFence, startBy: 1, stage: '../x', chunk: Buffer.from('x'), first: true }), /staging/);
  assert.throws(() => chunkCommand({ owner: me, fence: noFence, stage: '.archie-up-0123456789abcdef', chunk: Buffer.from('x'), first: true }), /start-by/);
  const c = chunkCommand({ owner: { uid: 1000, gid: 1000 }, startBy: 1766000000, stage: '.archie-up-0123456789abcdef', chunk: Buffer.from('x'), first: true });
  assert.match(c, /^now=\$\(date \+%s\); echo "archie-clock \$now"\nif ! \[ "\$now" -le 1766000000 \] 2>\/dev\/null; then echo 'archie: too late to start, or no clock' >&2; exit 4; fi\nif \[ "\$\(id -u\):\$\(id -g\)" = '1000:1000' \]; then as=; else as='setpriv --reuid=1000 --regid=1000 --clear-groups --'; fi\nexec timeout -s KILL \d+ \$as sh -s <<'ARCHIE'\n/);
});

test('the control host: exec waits through a 202, and files are read without S3', async () => {
  const asked = [];
  const answers = [];
  const fetchDisk = async (url, init) => {
    asked.push(`${init.method} ${url.replace('https://control.green.us-west-2.aws.prod.archil.com', '')}`);
    assert.equal(init.redirect, 'error');
    const [status, body] = answers.shift();
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  };
  const control = createDiskControl({ apiKey: 'k', region: 'aws-us-west-2', fetchDisk });
  const id = 'dsk-0123456789abcdef';
  answers.push([200, { success: true, data: { exitCode: 0, stdout: 'ok', stderr: '' } }]);
  assert.deepEqual(await control.exec(id, 'true'), { exitCode: 0, stdout: 'ok', stderr: '' });
  answers.push([202, { success: true, data: { execId: 'ex-1', status: 'running' } }],
    [200, { success: true, data: { status: 'running' } }], [200, { success: true, data: { status: 'completed', exitCode: 3, stderr: 'archie: no' } }]);
  assert.equal((await control.exec(id, 'true')).exitCode, 3);
  answers.push([202, { success: true, data: { execId: 'ex-2', status: 'running' } }], [200, { success: true, data: { status: 'failed', error: 'lost' } }]);
  await assert.rejects(control.exec(id, 'true'), /exec failed/);
  answers.push([200, 'sealed bytes']);
  assert.equal((await control.readFile(id, `${NAME}/vault.json`)).toString(), 'sealed bytes');
  answers.push([404, '{}']);
  await assert.rejects(control.readFile(id, 'keys.json'), (error) => error.status === 404);
  answers.push([501, '{}']);
  await assert.rejects(control.readFile(id, 'keys.json'), (error) => error.status === 501);
  assert.deepEqual(asked, [
    `POST /api/disks/${id}/exec`, `POST /api/disks/${id}/exec`, 'GET /api/exec/ex-1?wait=60', 'GET /api/exec/ex-1?wait=60',
    `POST /api/disks/${id}/exec`, 'GET /api/exec/ex-2?wait=60',
    `GET /api/disks/${id}/files/${NAME}/vault.json`, `GET /api/disks/${id}/files/keys.json`, `GET /api/disks/${id}/files/keys.json`,
  ]);
  await assert.rejects(control.exec('../x', 'true'), /Invalid recorded disk ID/);
  await assert.rejects(control.readFile(id, '../keys.json'), /Invalid file key/);
});

test('a piece that starts too late does nothing', async (t) => {
  const d = disk(t);
  const late = chunkCommand({ owner: me, fence: noFence, startBy: Math.floor(Date.now() / 1000) - 1, stage: '.archie-up-0123456789abcdef', chunk: Buffer.from('x'), first: true });
  const r = await d.exec(late);
  assert.equal(r.exitCode, 4);
  assert.match(r.stderr, /too late to start/);
  assert.deepEqual(d.leftovers(), []);
});

test('a piece does nothing when the clock cannot be read or is not a number', async (t) => {
  for (const clock of ['exit 1', 'echo', 'echo soon', 'echo " "']) {
    const d = disk(t);
    const bin = mkdtempSync(path.join(tmpdir(), 'archie-bin-'));
    t.after(() => rmSync(bin, { recursive: true, force: true }));
    writeFileSync(path.join(bin, 'date'), `#!/bin/sh\n${clock}\n`, { mode: 0o755 });
    const command = chunkCommand({ owner: me, fence: noFence, startBy: Math.floor(Date.now() / 1000) + 30, stage: '.archie-up-0123456789abcdef', chunk: Buffer.from('x'), first: true })
      .replace('\ncd -P /mnt/archil\n', `\ncd -P '${d.root}'\n`);
    const r = spawnSync('sh', ['-c', command], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    assert.equal(r.status, 4, `${clock}: ${r.stderr}`);
    assert.match(r.stderr, /too late to start, or no clock/);
    assert.deepEqual(d.leftovers(), [], clock);
  }
});

test('a piece with no clear answer: the write waits until it can no longer run, then cleans up and says the file may be replaced', async (t) => {
  const d = disk(t);
  writeFileSync(path.join(d.root, 'keys.json'), 'old');
  let clock = Math.ceil(Date.now() / 1000) * 1000; // real time, since the shell checks start-by times; whole seconds
  const slept = [];
  const order = [];
  let n = 0;
  const unclear = async (command) => {
    if (command === PROBE) return d.exec(command);
    order.push(command.includes("rm -rf -- '") ? 'drop' : 'piece');
    if (n++ === 1) { await d.exec(command); throw new Error('the poll went away'); } // it ran, but we never heard
    return d.exec(command);
  };
  const sleep = async (ms) => { slept.push(ms); clock += ms; };
  const error = await writeDiskFile(unclear, 'keys.json', randomBytes(CHUNK_BYTES * 2 + 1), { owner: me, fence: noFence, now: () => clock, sleep }).catch((e) => e);
  assert.match(error.message, /no clear answer.*keys\.json may or may not have been replaced/);
  assert.equal(error.cause.message, 'the poll went away');
  const waited = slept.reduce((a, b) => a + b, 0);
  assert.equal(waited, (START_WITHIN_S + RUN_LIMIT_S + CLOCK_SLACK_S) * 1000, 'until the unclear piece is past its start-by time and its run limit');
  assert.deepEqual(order, ['piece', 'piece', 'drop'], 'no further piece; the clean-up only after the wait');
  assert.equal(readFileSync(path.join(d.root, 'keys.json'), 'utf8'), 'old');
  assert.deepEqual(d.leftovers(), []);
  // A clear refusal is not waited for.
  slept.length = 0;
  clock = Math.ceil(Date.now() / 1000) * 1000;
  writeFileSync(path.join(d.root, 'x'), 'x');
  await assert.rejects(writeDiskFile(d.exec, 'x/keys.json', Buffer.from('y'), { owner: me, fence: noFence, now: () => clock, sleep }), /exited 3/);
  assert.deepEqual(slept, []);
});

test('a read bigger than any file we write is refused, not buffered', async () => {
  const id = 'dsk-0123456789abcdef';
  const big = 33 * 1024 * 1024 + 1;
  const sized = createDiskControl({ apiKey: 'k', region: 'aws-us-west-2', fetchDisk: async () => new Response('x', { status: 200, headers: { 'content-length': String(big) } }) });
  await assert.rejects(sized.readFile(id, 'keys.json'), /too big/);
  let sent = 0;
  const stream = new ReadableStream({ pull(c) { if (sent >= big) c.close(); else { sent += 1024 * 1024; c.enqueue(new Uint8Array(1024 * 1024)); } } });
  const unsized = createDiskControl({ apiKey: 'k', region: 'aws-us-west-2', fetchDisk: async () => new Response(stream, { status: 200 }) });
  await assert.rejects(unsized.readFile(id, 'keys.json'), /too big/);
  assert.ok(sent < 40 * 1024 * 1024);
});

test('each piece raises the fence to when it will surely have ended, before it leaves', async () => {
  const events = [];
  const clock = Math.ceil(Date.now() / 1000) * 1000;
  const exec = async (command) => {
    if (command !== PROBE) events.push('exec');
    return { exitCode: 0, stdout: `archie-clock ${clock / 1000}\n`, stderr: '' };
  };
  const fence = async (untilMs) => { events.push(untilMs); };
  await writeDiskFile(exec, 'keys.json', randomBytes(CHUNK_BYTES + 1), { owner: { uid: 1000, gid: 1000 }, fence, now: () => clock });
  const until = clock + (START_WITHIN_S + RUN_LIMIT_S + CLOCK_SLACK_S) * 1000;
  assert.deepEqual(events, [until, 'exec', until, 'exec']);
  await assert.rejects(writeDiskFile(assert.fail, 'keys.json', Buffer.from('x'), { owner: { uid: 1000, gid: 1000 } }), /needs a fence/);
  const broken = async () => { throw new Error('disk full'); };
  const probeOnly = async (command) => (command === PROBE ? exec(command) : assert.fail('a piece left without its fence'));
  await assert.rejects(writeDiskFile(probeOnly, 'keys.json', Buffer.from('x'), { owner: { uid: 1000, gid: 1000 }, fence: broken, now: () => clock }), /disk full/);
});

test('the fence outlives the operator: the next one waits it out, and it never moves back', async (t) => {
  const folder = mkdtempSync(path.join(tmpdir(), 'archie-fence-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'record.json.fence');
  let clock = 1_000_000;
  const waits = [];
  const sleep = async (ms) => { waits.push(ms); clock += ms; };
  await createExecFence(file, { now: () => clock, sleep }).waitOut();
  assert.deepEqual(waits, []);
  const first = createExecFence(file, { now: () => clock, sleep });
  await first.hold(clock + 120_000);
  await first.hold(clock + 5_000);
  assert.equal(readFileSync(file, 'utf8'), `${1_000_000 + 120_000}\n`);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  // The first operator is gone; a second one, on the same record, waits until no piece can still run.
  await createExecFence(file, { now: () => clock, sleep }).waitOut();
  assert.equal(clock, 1_000_000 + 120_000);
  assert.ok(waits.every((ms) => ms <= 10_000));
  writeFileSync(file, `${clock + 11 * 60_000}\n`);
  await assert.rejects(createExecFence(file, { now: () => clock, sleep }).waitOut(), /too far ahead/);
  writeFileSync(file, 'soon\n');
  await assert.rejects(createExecFence(file, { now: () => clock, sleep }).waitOut(), /unreadable/);
  rmSync(file);
  symlinkSync(path.join(folder, 'elsewhere'), file);
  await assert.rejects(createExecFence(file, { now: () => clock, sleep }).waitOut(), { code: 'ELOOP' });
});

test('a write stops when the exec VM\'s clock is more than MAX_SKEW_S from ours', async (t) => {
  const d = disk(t);
  writeFileSync(path.join(d.root, 'keys.json'), 'old');
  for (const off of [-(MAX_SKEW_S + 5), MAX_SKEW_S + 5]) {
    const skewed = (command) => (command === PROBE
      ? { exitCode: 0, stdout: `archie-clock ${Math.floor(Date.now() / 1000) + off}\n`, stderr: '' } : d.exec(command));
    await assert.rejects(writeDiskFile(skewed, 'keys.json', Buffer.from('new'), { owner: me, fence: noFence }), /clock is more than/, String(off));
    assert.equal(d.commands.length, 0, 'nothing is sent after a bad probe');
  }
  // A piece whose answer says a bad time stops the write too, and a silent answer is refused.
  let n = 0;
  const lateClock = async (command) => {
    const r = await d.exec(command);
    return command === PROBE || n++ > 0 ? r : { ...r, stdout: r.stdout.replace(/archie-clock (\d+)/, (_, x) => `archie-clock ${Number(x) - 60}`) };
  };
  await assert.rejects(writeDiskFile(lateClock, 'keys.json', randomBytes(CHUNK_BYTES + 1), { owner: me, fence: noFence }), /clock is more than/);
  assert.deepEqual(d.leftovers(), []);
  const silent = async (command) => ({ ...(await d.exec(command)), stdout: '' });
  await assert.rejects(writeDiskFile(silent, 'keys.json', Buffer.from('new'), { owner: me, fence: noFence }), /did not say its clock/);
  assert.equal(readFileSync(path.join(d.root, 'keys.json'), 'utf8'), 'old');
});
