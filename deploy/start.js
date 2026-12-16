// Runs the whole of archie-bot as one service behind one port: gateway, worker and web, each in its own process.
// For hosts that give a service one address and one start command. Nothing in the apps depends on this file.
//
// - /slack/… goes to the gateway, everything else to web, its websocket too. Nothing is read or changed on the way:
//   Slack signs the exact body, and the terminal's bytes belong to the person typing them.
// - /healthz says ok only while all three run and have connected to what they need.
// - If one stops, the others are stopped too and this exits with an error, so the host starts everything again.
import { fork } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const app = (name) => fileURLToPath(new URL(`../apps/${name}/src/main.js`, import.meta.url));
const APPS = { gateway: app('gateway'), worker: app('worker'), web: app('web') };
const LOCAL = '127.0.0.1';
const STOP_MS = 27_000; // the worker takes up to 25 s to finish what it is doing; hosts usually allow 30 s

/**
 * @param {{ env?: Record<string, string|undefined>, apps?: Record<'gateway'|'worker'|'web', string>, stopMs?: number, log?: (line: string) => void }} [o]
 * @returns {{ server: http.Server, stop(): void, done: Promise<number> }}   done: the exit code
 */
export function start({ env = process.env, apps = APPS, stopMs = STOP_MS, log = console.log } = {}) {
  const port = Number(env.PORT || 8080);
  // Render sets RENDER_EXTERNAL_URL to the service's own https address.
  const origin = env.ARCHIE_WEB_URL || env.RENDER_EXTERNAL_URL || `http://localhost:${port}`;
  const ports = {}; // of the programs that are up; the worker has none
  const up = new Set();
  const running = new Map();
  let stopping = false;
  let code = 0;
  let finish;
  const done = new Promise((r) => { finish = r; });

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      const ok = !stopping && Object.keys(apps).every((name) => up.has(name));
      res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok }));
      return;
    }
    const to = ports[target(req.url)];
    const fail = () => { if (res.headersSent) res.destroy(); else { res.writeHead(503, { connection: 'close' }); res.end(); } };
    if (!to) { fail(); return; }
    const out = http.request({ host: LOCAL, port: to, method: req.method, path: req.url, headers: req.rawHeaders }, (answer) => {
      res.writeHead(answer.statusCode, answer.rawHeaders);
      answer.pipe(res);
      answer.on('error', fail);
    });
    out.on('error', fail);
    res.on('close', () => out.destroy());
    req.pipe(out);
  });
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    const to = ports[target(req.url)];
    if (!to) { socket.end('HTTP/1.1 503 Service Unavailable\r\nconnection: close\r\n\r\n'); return; }
    const out = net.connect(to, LOCAL, () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      out.write(`${lines.join('\r\n')}\r\n\r\n`, 'latin1');
      out.write(head);
      socket.pipe(out).pipe(socket);
    });
    out.on('error', () => socket.destroy());
    out.on('close', () => socket.destroy());
    socket.on('close', () => out.destroy());
  });

  function stop() {
    if (stopping) return;
    stopping = true;
    for (const child of running.values()) child.kill('SIGTERM');
    const late = setTimeout(() => { for (const child of running.values()) child.kill('SIGKILL'); }, stopMs);
    Promise.all([...running.values()].map((c) => new Promise((r) => { c.once('gone', r); }))).then(() => {
      clearTimeout(late);
      server.close(() => finish(code));
      server.closeAllConnections();
    });
  }
  const failed = (why) => { if (!stopping) { log(`start: ${why}, stopping everything`); code = 1; stop(); } };

  for (const [name, file] of Object.entries(apps)) {
    // Each takes a free port, on this machine only, and says which one when it is up.
    const child = fork(file, { env: { ...env, PORT: '0', ARCHIE_WEB_PORT: '0', ARCHIE_HOST: LOCAL, ARCHIE_WEB_URL: origin } });
    running.set(name, child);
    child.on('message', (m) => { if (m?.up) { if (m.port) ports[name] = m.port; up.add(name); } });
    let over = false;
    const gone = (how) => {
      if (over) return;
      over = true;
      running.delete(name);
      up.delete(name);
      delete ports[name];
      failed(`${name} ${how}`);
      child.emit('gone');
    };
    child.on('error', (err) => { if (child.pid === undefined) gone(`could not start (${err.code})`); });
    child.on('exit', (status, signal) => gone(`ended (${signal ?? status})`));
  }
  server.on('error', (err) => failed(`can't listen on port ${port} (${err.code})`));
  server.listen(port, '0.0.0.0', () => log(`start: listening on :${server.address().port} for ${origin}`));
  return { server, stop, done };
}

const target = (url) => (url.startsWith('/slack/') ? 'gateway' : 'web');

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const service = start();
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, service.stop);
  process.exitCode = await service.done;
}
