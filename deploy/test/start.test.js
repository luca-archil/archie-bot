import test from 'node:test';
import { fork, spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { migrateUp } from '@archie/db';
import { createFakeSlack } from '@archie/slack/fake';
import { start } from '../start.js';
import { openTestDb } from '../../packages/db/test/helpers.js';

async function run(t, env = {}, { real = false, ...more } = {}) {
  let apps;
  if (!real) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'archie-start-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    apps = {};
    for (const name of ['gateway', 'worker', 'web']) await copyFile(new URL('app.mjs', import.meta.url), apps[name] = path.join(dir, `${name}.mjs`));
  }
  const lines = [];
  const service = start({ env: { PATH: process.env.PATH, PORT: '0', ...env }, gatewayEnv: Object.keys(env).filter((k) => k.startsWith('TEST_')), apps, ...more, log: (l) => lines.push(l) });
  t.after(async () => { service.stop(); await service.done; });
  await once(service.server, 'listening');
  const { port } = service.server.address();
  const base = `http://127.0.0.1:${port}`;
  const health = async () => (await fetch(`${base}/healthz`)).status;
  const ready = async () => { for (let i = 0; i < 200; i++) { if (await health() === 200) return; await new Promise((r) => { setTimeout(r, 50); }); } assert.fail('never up'); };
  return { ...service, base, port, health, ready, lines };
}

test('/slack/ and /discord/ go to the gateway and the rest to web, with the body and headers as they were sent', async (t) => {
  const s = await run(t, { ARCHIE_WEB_URL: 'https://archie.example.com' });
  await s.ready();
  const body = Buffer.from([0, 255, 13, 10, 123, 34, 226, 130, 172]);
  const sent = ['Host', 'archie.example', 'X-Slack-Signature', 'v0=AbC', 'x-Twice', '1', 'x-Twice', '2', 'Content-Length', String(body.length)];
  const ask = async (url) => {
    const req = http.request({ host: '127.0.0.1', port: s.port, method: 'POST', path: url, headers: sent });
    req.end(body);
    const [res] = await once(req, 'response');
    const parts = [];
    for await (const p of res) parts.push(p);
    return { res, got: JSON.parse(Buffer.concat(parts)) };
  };
  for (const [url, name] of [['/slack/events?a=%2F', 'gateway'], ['/slack/commands', 'gateway'], ['/discord/interactions', 'gateway'], ['/discordant', 'web'], ['/', 'web'], ['/api/state', 'web'], ['/slackish', 'web'], ['//x', 'web']]) {
    const { res, got } = await ask(url);
    assert.equal(got.name, name, url);
    assert.equal(got.url, url);
    assert.deepEqual(got.headers.slice(0, sent.length), sent);
    assert.deepEqual(Buffer.from(got.body, 'base64'), body);
    assert.equal(res.statusCode, 207);
    assert.deepEqual(res.headers['set-cookie'], ['a=1', 'b=2']);
    assert.deepEqual(got.env, { origin: 'https://archie.example.com', host: '127.0.0.1' });
  }
});

test('ARCHIE_WEB_URL sets the public address', async (t) => {
  const s = await run(t, { ARCHIE_WEB_URL: 'https://archie.example.com' });
  await s.ready();
  assert.equal((await (await fetch(s.base)).json()).env.origin, 'https://archie.example.com');
});

test("web's websocket passes through both ways, and ends when the browser goes", async (t) => {
  const s = await run(t);
  await s.ready();
  const socket = net.connect(s.port, '127.0.0.1');
  socket.write('GET /api/terminal HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\nearly');
  let got = '';
  socket.on('data', (d) => { got += d.toString('latin1'); if (got.endsWith('early')) socket.write('later\x00\xff', 'latin1'); if (got.endsWith('later\x00\xff')) socket.end(); });
  await once(socket, 'close');
  assert.match(got, /^HTTP\/1\.1 101 [^]*x-from: web/);
  assert.equal(got.split('\r\n\r\n')[1], 'earlylater\x00\xff');
});

test('/healthz is only ok when all three are up', async (t) => {
  const s = await run(t, { TEST_WORKER: 'slow' });
  for (let i = 0; i < 100 && (await fetch(s.base)).status === 503; i++) await new Promise((r) => { setTimeout(r, 50); });
  assert.equal((await fetch(s.base)).status, 207, 'web is up');
  assert.equal(await s.health(), 503);
});

test('/healthz notices a program that hangs after it was up', async (t) => {
  for (const where of ['/hang', '/slack/hang']) {
    const s = await run(t, {}, { stopMs: 300, answerMs: 200 });
    await s.ready();
    fetch(s.base + where, { method: 'POST' }).catch(() => {});
    await new Promise((r) => { setTimeout(r, 100); });
    assert.equal(await s.health(), 503, where);
    s.stop();
    assert.equal(await s.done, 0);
  }
  const s = await run(t, { TEST_WORKER: 'once' }, { beatMs: 1000 });
  await s.ready();
  await new Promise((r) => { setTimeout(r, 1100); });
  assert.equal(await s.health(), 503, 'the worker went quiet');
});

test('a websocket that the other side keeps open, refused or not, does not hold up stopping', async (t) => {
  for (const env of [{ TEST_WEB: 'slow' }, { TEST_WEB: 'stubborn' }]) {
    const s = await run(t, env, { stopMs: 300 });
    if (env.TEST_WEB === 'stubborn') await s.ready();
    const socket = net.connect({ port: s.port, host: '127.0.0.1', allowHalfOpen: true });
    t.after(() => socket.destroy());
    socket.on('error', () => {});
    socket.write('GET /api/terminal HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\n');
    const [first] = await once(socket, 'data');
    assert.match(String(first), env.TEST_WEB === 'slow' ? /^HTTP\/1\.1 503/ : /^HTTP\/1\.1 101/);
    s.stop();
    const code = await Promise.race([s.done, new Promise((r) => { setTimeout(r, 3000, 'still going'); })]);
    assert.equal(code, 0, JSON.stringify(env));
  }
});

test('a request with headers that cannot be passed on gets a 400, and everything stays up', async (t) => {
  const s = await run(t);
  await s.ready();
  for (const [head, status] of [['GET / HTTP/1.1\r\nTrailer: a', 400], ['POST /slack/events HTTP/1.1\r\nTrailer: a\r\nContent-Length: 2', 400], ['GET / HTTP/1.1', 207]]) {
    const socket = net.connect(s.port, '127.0.0.1');
    socket.write(`${head}\r\nHost: x\r\nConnection: close\r\n\r\n${head.includes('Length') ? '{}' : ''}`);
    const [first] = await once(socket, 'data');
    assert.match(String(first), new RegExp(`^HTTP/1\\.1 ${status} `), head);
    socket.destroy();
    assert.equal(await s.health(), 200);
  }
});

test('the real programs stop when the launcher is killed', { skip: !process.env.TEST_DATABASE_URL && 'needs TEST_DATABASE_URL' }, async (t) => {
  const launcher = spawn(process.execPath, ['deploy/start.js'], { cwd: new URL('../..', import.meta.url), stdio: ['ignore', 'pipe', 'inherit'], env: { PATH: process.env.PATH, PORT: '0', DATABASE_URL: process.env.TEST_DATABASE_URL } });
  t.after(() => launcher.kill('SIGKILL'));
  let out = '';
  // The programs write to the same pipe, so it only closes when all of them are gone.
  const closed = once(launcher.stdout, 'close');
  launcher.stdout.on('data', (d) => { out += d; });
  for (let i = 0; i < 200 && !(/gateway listening/.test(out) && /web listening/.test(out) && /worker: bots are off/.test(out)); i++) await new Promise((r) => { setTimeout(r, 50); });
  await new Promise((r) => { setTimeout(r, 300); });
  launcher.kill('SIGKILL');
  assert.notEqual(await Promise.race([closed, new Promise((r) => { setTimeout(r, 5000, 'still running'); })]), 'still running');
});

test('the real programs stop when the launcher is killed while they still wait for the database', async (t) => {
  const sockets = [];
  const database = net.createServer((c) => { c.on('error', () => {}); sockets.push(c); }); // takes connections and never answers
  database.listen(0, '127.0.0.1');
  await once(database, 'listening');
  t.after(() => { for (const c of sockets) c.destroy(); database.close(); });
  const launcher = spawn(process.execPath, ['deploy/start.js'], { cwd: new URL('../..', import.meta.url), stdio: ['ignore', 'pipe', 'inherit'],
    env: { PATH: process.env.PATH, PORT: '0', DATABASE_URL: `postgres://x:x@127.0.0.1:${database.address().port}/x`, SLACK_APP_ID: 'A1', SLACK_TEAM_ID: 'T1', SLACK_SIGNING_SECRET: 'fake', SLACK_BOT_TOKEN: 'fake' } });
  t.after(() => launcher.kill('SIGKILL'));
  launcher.stdout.resume();
  const closed = once(launcher.stdout, 'close');
  for (let i = 0; i < 200 && sockets.length < 3; i++) await new Promise((r) => { setTimeout(r, 50); });
  assert.equal(sockets.length, 3, 'all three are waiting');
  launcher.kill('SIGKILL');
  assert.notEqual(await Promise.race([closed, new Promise((r) => { setTimeout(r, 5000, 'still running'); })]), 'still running');
});

test('a program that does not stop after its launcher is gone is ended', async (t) => {
  const child = fork(new URL('stuck.mjs', import.meta.url), { stdio: ['ignore', 'pipe', 'inherit', 'ipc'] });
  t.after(() => child.kill('SIGKILL'));
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  await once(child, 'message');
  child.disconnect();
  assert.deepEqual(await Promise.race([once(child, 'exit'), new Promise((r) => { setTimeout(r, 5000, 'still running'); })]), [1, null]);
  assert.match(out, /told to stop/);
});

test('one program that ends, also without an error, stops the others, and the whole exits with an error', async (t) => {
  for (const env of [{ TEST_WORKER: 'fail' }, {}]) {
    const s = await run(t, env);
    if (!env.TEST_WORKER) { await s.ready(); await fetch(`${s.base}/slack/exit`, { method: 'POST' }).catch(() => {}); }
    assert.equal(await s.done, 1);
    await assert.rejects(fetch(s.base));
  }
});

test('told to stop: all three are told, it ends without an error, and one that does not listen is ended', async (t) => {
  const s = await run(t, { TEST_WEB: 'stubborn' }, { stopMs: 300 });
  await s.ready();
  s.stop();
  assert.equal(await s.done, 0);
});

test('the real programs, Slack only: up, Slack is answered, the page opens, bots are off', { skip: !process.env.TEST_DATABASE_URL && 'needs TEST_DATABASE_URL' }, async (t) => {
  const db = await openTestDb();
  await migrateUp(db);
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.searchParams.set('options', `-c search_path=${db.schema}`);
  const slack = createFakeSlack();
  const s = await run(t, {
    DATABASE_URL: url.href, ARCHIE_WEB_URL: 'https://archie.example.com',
    SLACK_APP_ID: slack.appId, SLACK_TEAM_ID: slack.teamId, SLACK_SIGNING_SECRET: slack.signingSecret, SLACK_BOT_TOKEN: slack.botToken,
  }, { real: true });
  await s.ready();
  const hello = await fetch(`${s.base}/slack/events`, slack.sign(JSON.stringify({ type: 'url_verification', challenge: 'abc' }), 'application/json'));
  assert.deepEqual([hello.status, await hello.json()], [200, { challenge: 'abc' }]);
  const command = await fetch(`${s.base}/slack/commands`, slack.command('U1', 'new'));
  assert.match((await command.json()).text, /isn't open yet/);
  const forged = slack.command('U1', 'list');
  assert.equal((await fetch(`${s.base}/slack/commands`, { ...forged, body: `${forged.body}x` })).status, 401);
  const page = await fetch(s.base);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /wss:\/\/archie\.example\.com/);
  s.stop();
  assert.equal(await s.done, 0);
  await db.close();
});


test('a complete Slack event passes through after startup even if Slack hangs up', async (t) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'archie-start-receipt-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'received');
  const s = await run(t, { TEST_GATEWAY: 'delayed', TEST_RECEIPT_FILE: file });
  const body = Buffer.from('{"type":"stand-in"}');
  const req = http.request(`${s.base}/slack/events`, {
    method: 'POST', headers: { 'content-length': body.length },
  });
  req.on('error', () => {});
  req.end(body);
  await once(req, 'finish');
  req.destroy();
  await s.ready();
  for (let i = 0; i < 100; i++) {
    try { assert.deepEqual(await readFile(file), body); return; } catch (err) { if (err.code !== 'ENOENT') throw err; }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.fail('gateway did not receive the buffered Slack event');
});

test('a request waits for startup and receives 503 if the wait expires', async (t) => {
  const ready = await run(t, { TEST_WEB: 'delayed' });
  assert.equal((await fetch(ready.base)).status, 207);
  const slow = await run(t, { TEST_WEB: 'slow' }, { startupMs: 80 });
  assert.equal((await fetch(slow.base)).status, 503);
});

test('a service that goes unhealthy after startup exits for replacement', async (t) => {
  const s = await run(t, { TEST_WORKER: 'once' }, { beatMs: 600, watchdogMs: 25, unhealthyMs: 75 });
  await s.ready();
  assert.equal(await s.done, 1);
  assert.ok(s.lines.some((line) => line.includes('unhealthy for too long')));
});

test('without the Archil key the gate image still starts, healthy, with bots off (the key is typed in the console)', async (t) => {
  const s = await run(t, { ARCHIE_SANDBOX_IMAGE_ID: 'stand-in', ARCHIE_GATE_PASSED_IMAGE_ID: 'stand-in' });
  await s.ready();
  assert.equal(await s.health(), 200);
  assert.ok(s.lines.includes('bots off: no ARCHIL_API_KEY'));
});

test('launcher retains seven days of logs', async (t) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'archie-start-logs-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await writeFile(path.join(folder, '2000-01-01.log'), 'old');
  await writeFile(path.join(folder, 'unrelated.txt'), 'keep');
  const s = await run(t, { ARCHIE_LOG_DIR: folder });
  await s.ready();
  await assert.rejects(readFile(path.join(folder, '2000-01-01.log')), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(folder, 'unrelated.txt'), 'utf8'), 'keep');
  assert.match(await readFile(path.join(folder, `${new Date().toISOString().slice(0, 10)}.log`), 'utf8'), /start: listening/);
});

test('a program stuck before readiness makes the launcher exit after its cold-start grace period', async (t) => {
  const s = await run(t, { TEST_WEB: 'slow' }, { firstHealthMs: 450, startupMs: 25, watchdogMs: 25, stopMs: 250 });
  assert.equal(await s.health(), 503);
  assert.equal(await s.done, 1);
  assert.ok(s.lines.some((line) => line.includes('startup did not become healthy')));
});

test('ARCHIE_HOST keeps the launcher to this computer; without it, it listens on every address', async (t) => {
  for (const [env, address] of [[{ ARCHIE_HOST: '127.0.0.1' }, '127.0.0.1'], [{}, '0.0.0.0']]) {
    const service = start({ env: { PATH: process.env.PATH, PORT: '0', ...env }, apps: {}, log() {} });
    t.after(() => service.stop());
    if (!service.server.listening) await new Promise((resolve) => { service.server.once('listening', resolve); });
    assert.equal(service.server.address().address, address);
  }
});
