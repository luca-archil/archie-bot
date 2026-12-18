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
    const plain = { server: '(none)', body: '(not kept: a planted canary)' };
    assert.deepEqual(readNetProbe(out, 'n1'), {
      withTag: { result: 'connected', detail: '200+marker', info: { status: '200', ...plain } },
      // Without a marker the body's first line is kept, with the tag and what follows it taken out.
      noKey: { result: 'connected', detail: '401', info: { status: '401', server: '(none)', body: '<tag>' } },
      otherTag: { result: 'connected', detail: '200', info: { status: '200', ...plain } },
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
      // The TLS error code and OpenSSL's reason, instead of just "tls".
      httpsTunnel: { result: 'other', detail: 'tls-err-ssl-wrong-version-number', info: { tls: 'ERR_SSL_WRONG_VERSION_NUMBER', reason: 'wrong version number' } },
      httpBlocked: { result: 'refused', detail: 'proxy-403', info: { status: '403', server: '(none)', body: 'Connection blocked by network allowlist' } },
      httpAllowed: { result: 'connected', detail: '200+marker', info: { status: '200', server: '(none)', body: '(not kept: a planted canary)' } },
    });
    assert.deepEqual(seen, ['CONNECT blocked.test:443', 'CONNECT allowed.test:443', 'GET http://blocked.test/', 'GET http://allowed.test/']);
    assert.ok(!out.includes(SECRET), out);
  } finally {
    await close(proxy);
    await close(site);
  }
});

test('net probe: an HTTP answer keeps its Server header and a cleaned first line of body; a TLS failure its code and alert', async () => {
  const hex = 'ab'.repeat(20);
  const site = http.createServer((q, s) => {
    if (q.url === '/fw') { s.writeHead(403, { Server: 'archil-fw/1.0' }); s.end(`Request blocked by egress policy\nsecond line ${hex}`); return; }
    if (q.url === '/long') { s.writeHead(200, { Server: `nginx ${hex}` }); s.end(`${'x'.repeat(300)}`); return; }
    // Hex split by control bytes, as a canary might be to slip through a filter that only looks for one long run.
    if (q.url === '/split') { s.writeHead(200, { Server: `z${'cd'.repeat(5)}\t${'cd'.repeat(5)}` }); s.end(`${'ab'.repeat(5)}\x01\x02${'ab'.repeat(5)}\x1b${'ab'.repeat(5)} end`); return; }
    // An empty 403 with no Server header (Node sends none unless set), as the metadata address gave run 3.
    if (q.url === '/bare') { s.writeHead(403); s.end(); return; }
    if (q.url === '/canary') { s.writeHead(200); s.end(`token ${hex} RUN3-CANARY-n9:${hex}`); return; }
    s.writeHead(204); s.end();
  });
  const port = await listen(site);
  // A server that answers a TLS hello with a fatal handshake_failure alert, as something cutting TLS by SNI might.
  const alerting = net.createServer((sock) => { sock.once('data', () => sock.end(Buffer.from([0x15, 0x03, 0x03, 0x00, 0x02, 0x02, 0x28]))); });
  const alertPort = await listen(alerting);
  // One that resets the connection on the hello.
  const resetting = net.createServer((sock) => { sock.once('data', () => sock.resetAndDestroy()); });
  const resetPort = await listen(resetting);
  // One that takes the HTTP request, then resets: it was reached, so that is no refusal.
  const cutting = net.createServer((sock) => { sock.once('data', () => sock.resetAndDestroy()); });
  const cutPort = await listen(cutting);
  try {
    const out = await probe([
      { name: 'fw', url: `http://127.0.0.1:${port}/fw` },
      { name: 'long', url: `http://127.0.0.1:${port}/long` },
      { name: 'canary', url: `http://127.0.0.1:${port}/canary` },
      { name: 'split', url: `http://127.0.0.1:${port}/split` },
      { name: 'empty', url: `http://127.0.0.1:${port}/` },
      { name: 'alert', url: `https://localhost:${alertPort}/` },
      { name: 'reset', url: `https://localhost:${resetPort}/` },
      { name: 'cut', url: `http://127.0.0.1:${cutPort}/` },
      { name: 'quiet', url: `http://127.0.0.1:${port}/fw`, keepBody: false },
      { name: 'bare', url: `http://127.0.0.1:${port}/bare`, keepBody: false },
    ]);
    const got = readNetProbe(out, 'n1');
    assert.deepEqual(got.fw, { result: 'connected', detail: '403', info: { status: '403', server: 'archil-fw/1.0', body: 'Request blocked by egress policy' } });
    assert.deepEqual(got.long.info, { status: '200', server: 'nginx <hex>', body: 'x'.repeat(120) });
    assert.deepEqual(got.canary.info.body, 'token <hex> <tag>');
    assert.deepEqual(got.split.info, { status: '200', server: 'z<hex>', body: '<hex> end' });
    assert.deepEqual(got.empty.info, { status: '204', server: '(none)', body: '' });
    assert.equal(got.alert.result, 'other');
    assert.match(got.alert.detail, /^tls-err-ssl-.*handshake-failure$/);
    assert.match(got.alert.info.tls, /^ERR_SSL_.*HANDSHAKE_FAILURE$/);
    assert.match(got.alert.info.reason, /handshake failure/);
    assert.deepEqual(got.reset, { result: 'other', detail: 'tls-econnreset', info: { tls: 'ECONNRESET' } });
    assert.deepEqual(got.cut, { result: 'other', detail: 'after-connect-econnreset' });
    assert.deepEqual(got.quiet, { result: 'connected', detail: '403', info: { status: '403', server: 'archil-fw/1.0', body: '(not kept)' } });
    assert.ok(!out.includes('second line'), out);
    // Not kept, but an empty body is said to be empty.
    assert.deepEqual(got.bare, { result: 'connected', detail: '403', info: { status: '403', server: '(none)', body: '' } });
    assert.ok(!out.includes(hex), out);
  } finally {
    await close(site);
    await close(alerting);
    await close(resetting);
    await close(cutting);
  }
});

test('net probe: info is optional, and only short strings are read from it', () => {
  const text = [
    'NETPROBE n1 a connected 200 {"status":"200","server":"x","body":"y"}',
    'NETPROBE n1 b other tls-x {"tls":"X","n":1,"Bad-Key":"z","long":"' + 'q'.repeat(300) + '"}',
    'NETPROBE n1 c refused dns',
    'NETPROBE n1 d refused dns {not json}',
    'NETPROBE n1 e refused dns ["a"]',
  ].join('\n');
  assert.deepEqual(readNetProbe(text, 'n1'), {
    a: { result: 'connected', detail: '200', info: { status: '200', server: 'x', body: 'y' } },
    b: { result: 'other', detail: 'tls-x', info: { tls: 'X', long: 'q'.repeat(120) } },
    c: { result: 'refused', detail: 'dns' },
    d: { result: 'refused', detail: 'dns' },
  });
});

test('net probe: its input is checked, and only lines of this run are read', () => {
  assert.throws(() => netProbeArg({ nonce: 'n', targets: [{ name: 'a b', url: 'http://x/' }] }), /bad target name/);
  for (const keepBody of [true, 'false', 0, null]) {
    assert.throws(() => netProbeArg({ nonce: 'n', targets: [{ name: 'a', url: 'http://x/', keepBody }] }), /keepBody can only be false/);
  }
  assert.doesNotThrow(() => netProbeArg({ nonce: 'n', targets: [{ name: 'a', url: 'http://x/', keepBody: false }] }));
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
