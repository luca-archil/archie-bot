// The run 3 network probe (net-probe.mjs) against local stand-ins: what it calls connected, refused and other, through
// a proxy or not, and that it never prints what a server sent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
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
    const plain = { server: '(none)', sent: 'no', frame: 'complete', body: '(not kept: a planted canary)' };
    assert.deepEqual(readNetProbe(out, 'n1'), {
      withTag: { result: 'connected', detail: '200+marker', info: { status: '200', ...plain } },
      // Without a marker the body's first line is kept, with the tag and what follows it taken out.
      noKey: { result: 'connected', detail: '401', info: { status: '401', server: '(none)', sent: 'no', frame: 'complete', body: '<tag>' } },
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
      httpsTunnel: { result: 'other', detail: 'tls-err-ssl-wrong-version-number', info: { tls: 'ERR_SSL_WRONG_VERSION_NUMBER', reason: 'wrong version number', peer: 'unknown' } },
      httpBlocked: { result: 'refused', detail: 'proxy-403', info: { status: '403', server: '(none)', sent: 'no', frame: 'complete', body: 'Connection blocked by network allowlist' } },
      httpAllowed: { result: 'connected', detail: '200+marker', info: { status: '200', server: '(none)', sent: 'no', frame: 'complete', body: '(not kept: a planted canary)' } },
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
    assert.deepEqual(got.fw, { result: 'connected', detail: '403', info: { status: '403', server: 'archil-fw/1.0', sent: 'yes', frame: 'complete', body: 'Request blocked by egress policy' } });
    assert.deepEqual(got.long.info, { status: '200', server: 'nginx <hex>', sent: 'yes', frame: 'complete', body: 'x'.repeat(120) });
    assert.deepEqual(got.canary.info.body, 'token <hex> <tag>');
    assert.deepEqual(got.split.info, { status: '200', server: 'z<hex>', sent: 'yes', frame: 'complete', body: '<hex> end' });
    assert.deepEqual(got.empty.info, { status: '204', server: '(none)', sent: 'no', frame: 'complete', body: '' });
    assert.equal(got.alert.result, 'other');
    assert.match(got.alert.detail, /^tls-err-ssl-.*handshake-failure$/);
    assert.match(got.alert.info.tls, /^ERR_SSL_.*HANDSHAKE_FAILURE$/);
    assert.match(got.alert.info.reason, /handshake failure/);
    assert.deepEqual(got.reset, { result: 'other', detail: 'tls-econnreset', info: { tls: 'ECONNRESET', peer: 'none' } });
    assert.deepEqual(got.cut, { result: 'other', detail: 'after-connect-econnreset' });
    assert.deepEqual(got.quiet, { result: 'connected', detail: '403', info: { status: '403', server: 'archil-fw/1.0', sent: 'yes', frame: 'complete', body: '(not kept)' } });
    assert.ok(!out.includes('second line'), out);
    // Not kept, but an empty body is said to be empty.
    assert.deepEqual(got.bare, { result: 'connected', detail: '403', info: { status: '403', server: '(none)', sent: 'no', frame: 'complete', body: '' } });
    assert.ok(!out.includes(hex), out);
  } finally {
    await close(site);
    await close(alerting);
    await close(resetting);
    await close(cutting);
  }
});

test('net probe: says whether an HTTP answer arrived whole, by its framing, and whether it had a Server header', async () => {
  // Raw answers, by path: each is written as is, then the connection is ended cleanly, or reset ("!").
  const answers = {
    '/empty': 'HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n',
    '/closed': 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n',
    '/chunked': 'HTTP/1.1 403 Forbidden\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n',
    '/headless': 'HTTP/1.1 403 Forbidden\r\n',
    '/short': 'HTTP/1.1 403 Forbidden\r\nContent-Length: 10\r\n\r\nabc',
    '/twice': 'HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nContent-Length: 0\r\n\r\n',
    '/zero': 'HTTP/1.1 403 Forbidden\r\nContent-Length: 1\r\n\r\n0',
    '/space': 'HTTP/1.1 403 Forbidden\r\nContent-Length: 2\r\n\r\n  ',
    '/named': 'HTTP/1.1 403 Forbidden\r\nServer: (none)\r\nContent-Length: 0\r\n\r\n',
    '/cut!': 'HTTP/1.1 403 Forbidden\r\n\r\n',
    '/cutchunk!': 'HTTP/1.1 403 Forbidden\r\nTransfer-Encoding: chunked\r\n\r\n',
    // Red Team, round 4: framings that conflict, or that are not the plain ones this probe reads, are never whole.
    '/both': 'HTTP/1.1 403 Forbidden\r\nTransfer-Encoding: chunked\r\nContent-Length: 0\r\n\r\n0\r\n\r\n',
    '/codings': 'HTTP/1.1 403 Forbidden\r\nTransfer-Encoding: gzip, chunked\r\n\r\n',
    '/twocodings': 'HTTP/1.1 403 Forbidden\r\nTransfer-Encoding: chunked\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n',
    '/identity': 'HTTP/1.1 403 Forbidden\r\nTransfer-Encoding: identity\r\n\r\n',
    '/nolast': 'HTTP/1.1 403 Forbidden\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n',
    '/suffix': 'HTTP/1.1 403 Forbidden\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n0\r\n\r\n',
    '/folded': 'HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n 5\r\n\r\n',
    // Whole chunked bodies, read to their last chunk: with bytes in, or a trailer field, they are not "".
    '/chunks': 'HTTP/1.1 403 Forbidden\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n\r\n',
    '/trailer': 'HTTP/1.1 403 Forbidden\r\nTransfer-Encoding: chunked\r\n\r\n0\r\nX-A: b\r\n\r\n',
  };
  const raw = net.createServer((sock) => {
    sock.once('data', (d) => {
      const at = / (\S+) HTTP/.exec(d.toString())[1];
      sock.write(answers[at] ?? answers[`${at}!`]);
      if (answers[`${at}!`] !== undefined) setTimeout(() => sock.resetAndDestroy(), 50);
      else sock.end();
    });
  });
  const port = await listen(raw);
  try {
    const names = Object.keys(answers).map((k) => k.replace(/[/!]/g, ''));
    const got = readNetProbe(await probe(names.map((n) => ({ name: n, url: `http://127.0.0.1:${port}/${n}`, keepBody: false }))), 'n1');
    const seen = Object.fromEntries(names.map((n) => [n, got[n]?.info && `${got[n].info.frame} ${got[n].info.sent} ${JSON.stringify(got[n].info.body)}`]));
    assert.deepEqual(seen, {
      // Whole, with a body of no bytes: "" (and no Server header).
      empty: 'complete no ""', closed: 'complete no ""', chunked: 'complete no ""',
      // Cut short of its framing: never "".
      headless: 'partial no "(not kept)"', short: 'partial no "(not kept)"', twice: 'partial no "(not kept)"',
      cut: 'partial no "(not kept)"', cutchunk: 'partial no "(not kept)"',
      // Whole, but with bytes in the body, even a "0" or spaces: not "".
      zero: 'complete no "(not kept)"', space: 'complete no "(not kept)"',
      // A Server header whose text is "(none)" is still a Server header.
      named: 'complete yes ""',
      both: 'partial no "(not kept)"', codings: 'partial no "(not kept)"', twocodings: 'partial no "(not kept)"',
      identity: 'partial no "(not kept)"', nolast: 'partial no "(not kept)"', suffix: 'partial no "(not kept)"',
      folded: 'partial no "(not kept)"',
      chunks: 'complete no "(not kept)"', trailer: 'complete no "(not kept)"',
    });
    assert.equal(got.named.info.server, '(none)');
  } finally {
    await close(raw);
  }
});

test('net probe: a TLS failure says whether nothing came back, a certificate did, or something else did; a bad certificate gets no request', async () => {
  const resetting = net.createServer((sock) => { sock.once('data', () => sock.resetAndDestroy()); });
  const alerting = net.createServer((sock) => { sock.once('data', () => sock.end(Buffer.from([0x15, 0x03, 0x03, 0x00, 0x02, 0x02, 0x28]))); });
  const ports = { reset: await listen(resetting), alert: await listen(alerting) };
  const dir = mkdtempSync(path.join(tmpdir(), 'probe-tls-'));
  const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'),
    '-days', '1', '-subj', '/O=Probe Test CA/CN=other.test'], { stdio: 'ignore' });
  let requested = false;
  const selfSigned = made.status === 0
    ? tls.createServer({ key: readFileSync(path.join(dir, 'k.pem')), cert: readFileSync(path.join(dir, 'c.pem')) }, (c) => { c.on('data', () => { requested = true; }); c.on('error', () => {}); })
    : null;
  if (selfSigned) ports.cert = await listen(selfSigned);
  try {
    const got = readNetProbe(await probe(Object.entries(ports).map(([name, port]) => ({ name, url: `https://localhost:${port}/` }))), 'n1');
    assert.deepEqual(got.reset, { result: 'other', detail: 'tls-econnreset', info: { tls: 'ECONNRESET', peer: 'none' } });
    assert.equal(got.alert.info.peer, 'unknown');
    assert.equal(got.alert.info.issuer, undefined);
    if (selfSigned) {
      assert.deepEqual(got.cert, { result: 'other', detail: 'tls-depth-zero-self-signed-cert', info: { tls: 'DEPTH_ZERO_SELF_SIGNED_CERT', peer: 'seen', issuer: 'Probe Test CA' } });
      assert.equal(requested, false, 'nothing is sent on a connection whose certificate failed');
    }
  } finally {
    await close(resetting);
    await close(alerting);
    if (selfSigned) await close(selfSigned);
    rmSync(dir, { recursive: true, force: true });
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
