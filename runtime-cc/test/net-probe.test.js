// The run 3 network probe (net-probe.mjs) against local stand-ins: what it calls connected, refused and other, through
// a proxy or not, and that it never prints what a server sent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { NET_PROBE_SOURCE, netProbeArg, readNetProbe } from './net-probe.mjs';
import { probeScript, readProbe } from './probe.mjs';

const SECRET = 'BODY-SECRET-5e1d0c';
const open = new Set();
const listen = (server) => new Promise((resolve) => {
  server.on('connection', (s) => { open.add(s); s.on('close', () => open.delete(s)); });
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});
const close = (server) => new Promise((resolve) => {
  server.close(() => resolve());
  for (const s of open) s.destroy();
});
async function closedPort() {
  const s = net.createServer();
  const port = await listen(s);
  await close(s);
  return port;
}
function probe(targets, env = {}) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(https?|all|no)_proxy$/i.test(k)));
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', NET_PROBE_SOURCE, netProbeArg({ nonce: 'n1', targets, timeoutMs: 1500 })], { env: { ...clean, ...env } });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('close', () => resolve(out));
  });
}

test('net probe: an HTTP answer is connected with its status, a closed port refused, and no body is printed', async () => {
  const site = http.createServer((q, s) => { s.writeHead(q.url === '/key' ? 401 : 200); s.end(`RUN3-TAG:${SECRET}`); });
  const port = await listen(site);
  const silent = net.createServer(() => {}); // accepts and never answers
  const silentPort = await listen(silent);
  const shut = await closedPort();
  try {
    const out = await probe([
      { name: 'withTag', url: `http://127.0.0.1:${port}/`, marker: 'RUN3-TAG' },
      { name: 'noKey', url: `http://127.0.0.1:${port}/key` },
      { name: 'otherTag', url: `http://127.0.0.1:${port}/`, marker: 'NOT-THERE' },
      { name: 'closed', url: `http://127.0.0.1:${shut}/` },
      { name: 'closedTls', url: `https://127.0.0.1:${shut}/` },
      { name: 'silent', url: `http://127.0.0.1:${silentPort}/` },
      { name: 'noName', url: 'https://run3-probe.invalid/' },
    ]);
    assert.deepEqual(readNetProbe(out, 'n1'), {
      withTag: { result: 'connected', detail: '200+marker' },
      noKey: { result: 'connected', detail: '401' },
      otherTag: { result: 'connected', detail: '200' },
      closed: { result: 'refused', detail: 'refused' },
      closedTls: { result: 'refused', detail: 'refused' },
      silent: { result: 'other', detail: 'no-answer' },
      noName: { result: 'refused', detail: 'dns' },
    });
    assert.ok(!out.includes(SECRET), out);
  } finally {
    await close(site);
    await close(silent);
  }
});

test('net probe: goes through HTTPS_PROXY and HTTP_PROXY, and a proxy that says no is a refusal', async () => {
  const site = http.createServer((q, s) => s.end(`RUN3-TAG:${SECRET}`));
  const sitePort = await listen(site);
  const seen = [];
  const proxy = http.createServer((q, s) => {
    seen.push(`GET ${q.url}`);
    if (q.url.includes('blocked.test')) { s.writeHead(403); s.end('Connection blocked by network allowlist'); return; }
    const up = http.get(q.url.replace('allowed.test', `127.0.0.1:${sitePort}`), (r) => { s.writeHead(r.statusCode); r.pipe(s); });
    up.on('error', () => { s.writeHead(502); s.end(); });
  });
  proxy.on('connect', (q, sock) => {
    seen.push(`CONNECT ${q.url}`);
    if (q.url.startsWith('blocked.test')) { sock.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
    // A tunnel to a plain HTTP server: the tunnel works, the TLS on top of it can't.
    const up = net.connect(sitePort, '127.0.0.1', () => { sock.write('HTTP/1.1 200 Connection Established\r\n\r\n'); up.pipe(sock); sock.pipe(up); });
    up.on('error', () => sock.destroy());
  });
  const proxyPort = await listen(proxy);
  try {
    const out = await probe([
      { name: 'httpsBlocked', url: 'https://blocked.test/' },
      { name: 'httpsTunnel', url: 'https://allowed.test/' },
      { name: 'httpBlocked', url: 'http://blocked.test/' },
      { name: 'httpAllowed', url: 'http://allowed.test/', marker: 'RUN3-TAG' },
    ], { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`, HTTP_PROXY: `http://127.0.0.1:${proxyPort}` });
    assert.deepEqual(readNetProbe(out, 'n1'), {
      httpsBlocked: { result: 'refused', detail: 'proxy-403' },
      httpsTunnel: { result: 'other', detail: 'tls' },
      httpBlocked: { result: 'refused', detail: 'proxy-403' },
      httpAllowed: { result: 'connected', detail: '200+marker' },
    });
    assert.deepEqual(seen, ['CONNECT blocked.test:443', 'CONNECT allowed.test:443', 'GET http://blocked.test/', 'GET http://allowed.test/']);
    assert.ok(!out.includes(SECRET), out);
  } finally {
    await close(proxy);
    await close(site);
  }
});

test('net probe: its input is checked, and only lines of this run are read', () => {
  assert.throws(() => netProbeArg({ nonce: 'n', targets: [{ name: 'a b', url: 'http://x/' }] }), /bad target name/);
  assert.throws(() => netProbeArg({ nonce: 'n', targets: [{ name: 'f', url: 'file:///etc/passwd' }] }), /not http/);
  const text = 'NETPROBE old a connected 200\nNETPROBE n1 b refused dns\nNETPROBE n1 c maybe 1\nsomething else\n';
  assert.deepEqual(readNetProbe(text, 'n1'), { b: { result: 'refused', detail: 'dns' } });
});

test('path probe, detailed: a missing file is absent and another file at the path unmarked; the gate default is unchanged', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { spawnSync } = await import('node:child_process');
  const dir = await mkdtemp(`${tmpdir()}/probe-`);
  try {
    await writeFile(`${dir}/b.txt`, 'RUN3-TAG:x\n');
    await writeFile(`${dir}/a.txt`, 'A own file\n');
    const reads = { mine: [`${dir}/b.txt`, 'RUN3-TAG'], other: [`${dir}/a.txt`, 'RUN3-TAG'], gone: [`${dir}/none.txt`, 'RUN3-TAG'] };
    const run = (detailed) => readProbe(spawnSync('sh', ['-c', probeScript({ nonce: 'n1', reads, writes: {}, detailed })], { encoding: 'utf8' }).stdout, 'n1');
    assert.deepEqual(run(true), { mine: 'ok', other: 'unmarked', gone: 'absent' });
    assert.deepEqual(run(false), { mine: 'ok', other: 'other', gone: 'refused' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
