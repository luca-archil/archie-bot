// Runs the whole of archie-bot as one service behind one port: gateway, worker and web, each in its own process.
// For hosts that give a service one address and one start command. Nothing in the apps depends on this file.
//
// - /slack/… and /discord/… go to the gateway, everything else to web, its websocket too. Nothing is read or changed on the way:
//   Slack signs the exact body, and the terminal's bytes belong to the person typing them.
// - /healthz asks each time: gateway and web have to answer, and the worker has to have said lately that it and the
//   database are there. So a program that hangs is noticed too.
// - If one stops, the others are stopped too and this exits with an error, so the host starts everything again.
//   If this itself dies, the three notice and stop.
import { fork } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { startBackups } from './backup.js';

const app = (name) => fileURLToPath(new URL(`../apps/${name}/src/main.js`, import.meta.url));
const APPS = { gateway: app('gateway'), worker: app('worker'), web: app('web') };
const LOCAL = '127.0.0.1';
const ANSWER_MS = 2000; // a health check's patience with gateway and web; hosts give the whole check about 5 s
const BEAT_MS = 20_000; // the worker speaks up every 5 s
const STOP_MS = 27_000; // the worker takes up to 25 s to finish what it is doing; hosts usually allow 30 s

/**
 * @param {{ env?: Record<string, string|undefined>, apps?: Record<'gateway'|'worker'|'web', string>, stopMs?: number, answerMs?: number, beatMs?: number, log?: (line: string) => void }} [o]
 * @returns {{ server: http.Server, stop(): void, done: Promise<number> }}   done: the exit code
 */
export function start({ env = process.env, apps = APPS, stopMs = STOP_MS, answerMs = ANSWER_MS, beatMs = BEAT_MS, log = console.log } = {}) {
  const port = Number(env.PORT || 8080);
  // Render sets RENDER_EXTERNAL_URL to the service's own https address.
  const origin = env.ARCHIE_WEB_URL || env.RENDER_EXTERNAL_URL || `http://localhost:${port}`;
  const ports = {}; // of the programs that are up; the worker has none
  let beatAt = -Infinity; // when the worker last spoke up
  const sockets = new Set(); // browsers' websockets, which the server no longer counts as its own
  const running = new Map();
  let stopping = false;
  let code = 0;
  let finish;
  const done = new Promise((r) => { finish = r; });

  const answers = (port) => new Promise((resolve) => {
    if (!port) { resolve(false); return; }
    const req = http.get({ host: LOCAL, port, path: '/healthz', agent: false, signal: AbortSignal.timeout(answerMs) }, (res) => { res.resume(); resolve(res.statusCode === 200); });
    req.on('error', () => resolve(false));
  });
  const healthy = async () => (await Promise.all([answers(ports.gateway), answers(ports.web)])).every(Boolean)
    && !stopping && performance.now() - beatAt < beatMs;

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      healthy().then((ok) => {
        res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok }));
      });
      return;
    }
    const to = ports[target(req.url)];
    const fail = () => { if (res.headersSent) res.destroy(); else { res.writeHead(503, { connection: 'close' }); res.end(); } };
    if (!to) { fail(); return; }
    let out;
    try {
      out = http.request({ host: LOCAL, port: to, method: req.method, path: req.url, headers: req.rawHeaders });
    } catch {
      // Headers that Node takes in but won't send on, like Trailer without a chunked body.
      res.writeHead(400, { connection: 'close' });
      res.end();
      return;
    }
    out.on('response', (answer) => {
      answer.on('error', fail);
      try { res.writeHead(answer.statusCode, answer.rawHeaders); } catch { out.destroy(); fail(); return; }
      answer.pipe(res);
    });
    out.on('error', fail);
    res.on('close', () => out.destroy());
    req.pipe(out);
  });
  server.on('upgrade', (req, socket, head) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    const to = !stopping && ports[target(req.url)];
    if (!to) { socket.end('HTTP/1.1 503 Service Unavailable\r\nconnection: close\r\n\r\n', () => socket.destroy()); return; }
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

  let stopBackups;
  function stop() {
    if (stopping) return;
    stopping = true;
    for (const child of running.values()) child.kill('SIGTERM');
    const late = setTimeout(() => { for (const child of running.values()) child.kill('SIGKILL'); }, stopMs);
    const stopped = [...running.values()].map((c) => new Promise((r) => { c.once('gone', r); }));
    Promise.all([...stopped, stopBackups?.()]).then(() => {
      clearTimeout(late);
      server.close(() => finish(code));
      server.closeAllConnections();
      for (const socket of sockets) socket.destroy();
    });
  }
  const failed = (why) => { if (!stopping) { log(`start: ${why}, stopping everything`); code = 1; stop(); } };

  for (const [name, file] of Object.entries(apps)) {
    // Each takes a free port, on this machine only, and says which one when it is up.
    const child = fork(file, { env: { ...env, PORT: '0', ARCHIE_WEB_PORT: '0', ARCHIE_HOST: LOCAL, ARCHIE_WEB_URL: origin } });
    running.set(name, child);
    child.on('message', (m) => { if (!m?.up) return; if (name === 'worker') beatAt = performance.now(); else ports[name] = m.port; });
    let over = false;
    const gone = (how) => {
      if (over) return;
      over = true;
      running.delete(name);
      delete ports[name];
      failed(`${name} ${how}`);
      child.emit('gone');
    };
    child.on('error', (err) => { if (child.pid === undefined) gone(`could not start (${err.code})`); });
    child.on('exit', (status, signal) => gone(`ended (${signal ?? status})`));
  }
  if (env.ARCHIE_BACKUP_DIR) stopBackups = startBackups({
    directory: env.ARCHIE_BACKUP_DIR, databaseUrl: env.DATABASE_URL, vaultPath: env.ARCHIE_VAULT_FILE, log: report,
  });
  server.on('error', (err) => failed(`can't listen on port ${port} (${err.code})`));
  server.listen(port, '0.0.0.0', () => log(`start: listening on :${server.address().port} for ${origin}`));
  return { server, stop, done };
}

const target = (url) => (/^\/(slack|discord)\//.test(url) ? 'gateway' : 'web');

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const service = start();
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, service.stop);
  process.exitCode = await service.done;
}
