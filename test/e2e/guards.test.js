// What the other tests rely on: a bot's command can't reach the network, and one that is broken or never ends is
// reported and cleaned up instead of holding everything up. Through the same connection the app uses for its commands.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import { ClientFrameSchema, ServerFrameSchema } from '@archildata/api-types/process';
import { WebSocket } from 'ws';
import { until } from './app.js';
import { startArchil } from './archil-server.js';
import { requireSealed } from './sealed.js';

const LIMIT = 4000;
let base;
let archil;
let box;

before(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'archie-e2e-guards-'));
  archil = await startArchil({ base, commandMs: LIMIT });
  const ask = async (method, at, body) => (await (await fetch(archil.url + at, { method, body: typeof body === 'string' ? body : JSON.stringify(body) })).json()).data;
  const { diskId } = await ask('POST', '/api/disks', { name: 'guards-home' });
  // A login on the home disk, written straight to the stand-in's folder: the app's file writes take only profile notes.
  await mkdir(path.join(archil.folder(diskId), '.claude'), { recursive: true });
  await writeFile(path.join(archil.folder(diskId), '.claude', '.credentials.json'), '{}');
  box = await ask('POST', '/api/sandboxes', { name: 'guards', image_id: archil.imageId, labels: {}, mounts: [{ disk_id: diskId, path: '/mnt/archil/home' }] });
  await until(() => archil.fake.sandboxes.get(box.sandbox_id).status === 'running', 'the sandbox');
  box.connect = () => ask('POST', `/api/sandboxes/${box.sandbox_id}/connections`, {});
});
after(async () => { await archil?.close(); await rm(base, { recursive: true, force: true }); });

/** Sends one command as the app does. @returns {Promise<{ code: number, out: string, err: string }>} */
async function command(line) {
  const { endpoint, token } = await box.connect();
  const ws = new WebSocket(endpoint, ['archil.e2e', `archil.token.${token}`]);
  const got = { stdout: '', stderr: '' };
  return new Promise((resolve, reject) => {
    const late = setTimeout(() => { ws.terminate(); reject(new Error('no answer')); }, LIMIT + 10_000);
    ws.on('error', reject);
    ws.on('open', () => ws.send(toBinary(ClientFrameSchema, create(ClientFrameSchema, { channelId: 1, body: { case: 'start', value: { command: line, env: {} } } }))));
    ws.on('message', (data) => {
      const { body } = fromBinary(ServerFrameSchema, new Uint8Array(data));
      if (body.case in got) got[body.case] += Buffer.from(body.value.data);
      if (body.case !== 'exit') return;
      clearTimeout(late);
      ws.close();
      resolve({ code: body.value.exitCode, out: got.stdout, err: got.stderr });
    });
  });
}
const quoted = (words) => words.map((x) => `'${x.replaceAll("'", `'\\''`)}'`).join(' ');
/** What a bot runs when its Claude uses Bash. */
const bash = (line) => command(quoted(['/opt/run-group', 'start', randomUUID(), 'archie', 'env', 'HOME=/mnt/archil/home', 'claude', '-p', `The user wrote:\nrun: ${line}`]));
const newProblems = (from) => archil.problems.slice(from);

test("a bot's command can't reach anything outside, and neither can what it starts", async () => {
  const probe = path.join(base, 'probe.mjs');
  await writeFile(probe, `import net from 'node:net';
const [host, port] = process.argv[2].split(':');
const s = net.connect({ host, port: Number(port), timeout: 3000 });
s.on('connect', () => { console.log('probe: got through'); process.exit(); });
s.on('error', (e) => { console.log('probe: ' + e.code); process.exit(); });
s.on('timeout', () => { console.log('probe: no answer'); process.exit(); });\n`);
  const from = async (line) => /probe: ([\w ]+)/.exec((await bash(line)).out)?.[1];
  const run = (to) => `${process.execPath} ${probe} ${to}`;
  assert.equal(await from(run(new URL(archil.url).host)), 'got through', 'the probe works, and the stand-ins can be reached');
  const { E2E_OUTSIDE: outside } = process.env; // run.js listens there, and counts
  assert.ok(outside, 'started by run.js');
  for (const to of [outside, '192.0.2.1:443']) {
    // A machine with no address of its own listens on loopback. The one in here is another, where nobody is at that port.
    const refused = to.startsWith('127.') ? 'ECONNREFUSED' : 'ENETUNREACH';
    assert.equal(await from(run(to)), refused, to);
    assert.equal(await from(`setsid sh -c '${run(to)}'`), refused, `${to}, from a process of its own`);
  }
});

test('the tests refuse to start where there is a network', () => {
  requireSealed();
  assert.throws(() => requireSealed({ lo: [{ internal: true }], eth0: [{ internal: false }] }), /has eth0: start them with npm run test:e2e/);
});

test('a command that is not finished is an error at once, and the next one works', async () => {
  for (const [line, what] of [["'/opt/run-group' 'start", /never closed/], ["'/opt/run-group' \\", /ends in a backslash/]]) {
    const from = archil.problems.length;
    const r = await command(line);
    assert.equal(r.code, 127);
    assert.match(r.err, what);
    assert.match(newProblems(from).join(), what);
  }
  assert.match((await bash('echo fine')).out, /fine/);
});

test('a command that never ends is stopped at the limit, with everything it started', async () => {
  const left = async () => {
    const found = [];
    for (const pid of (await readdir('/proc')).filter((x) => /^\d+$/.test(x))) {
      const line = (await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '')).split('\0');
      if (line[0] === 'sleep' && /^98765[123]$/.test(line[1])) found.push(line[1]);
    }
    return found.sort();
  };
  const from = archil.problems.length;
  const over = bash('sleep 987651 & setsid sleep 987652 & sleep 987653');
  await until(async () => (await left()).length === 3, 'all three to run', LIMIT - 500);
  const r = await over;
  assert.equal(r.code, 124);
  assert.match(r.err, /ran longer than 4 s and was stopped/);
  assert.match(newProblems(from).join(), /ran longer than 4 s and was stopped/);
  await until(async () => !(await left()).length, async () => `these to be gone: ${await left()}`, 2000);
  assert.equal(archil.processes.size, 0);
});
