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
import { appendFileSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startBackups } from './backup.js';
import { startPeerChecks } from './keeper.js';

const app = (name) => fileURLToPath(new URL(`../apps/${name}/src/main.js`, import.meta.url));
const APPS = { gateway: app('gateway'), worker: app('worker'), web: app('web') };
const LOCAL = '127.0.0.1';
const ANSWER_MS = 2000; // a health check's patience with gateway and web; hosts give the whole check about 5 s
const BEAT_MS = 20_000; // the worker speaks up every 5 s
const STARTUP_MS = 20_000;
const UNHEALTHY_MS = 60_000;
const FIRST_HEALTH_MS = 90_000;
const STARTUP_REQUESTS = 64;
const SLACK_BODY_MAX = 256 * 1024;
const STOP_MS = 27_000; // the worker takes up to 25 s to finish what it is doing; hosts usually allow 30 s

/**
 * @param {{ env?: Record<string, string|undefined>, apps?: Record<'gateway'|'worker'|'web', string>, stopMs?: number, answerMs?: number, beatMs?: number, startupMs?: number, unhealthyMs?: number, firstHealthMs?: number, watchdogMs?: number, log?: (line: string) => void }} [o]
 * @returns {{ server: http.Server, stop(): void, done: Promise<number> }}   done: the exit code
 */
export function start({ env = process.env, apps = APPS, stopMs = STOP_MS, answerMs = ANSWER_MS, beatMs = BEAT_MS, startupMs = STARTUP_MS, unhealthyMs = UNHEALTHY_MS, firstHealthMs = FIRST_HEALTH_MS, watchdogMs = 5000, log = console.log } = {}) {
  const port = Number(env.PORT || 8080);
  const origin = env.ARCHIE_WEB_URL || `http://localhost:${port}`;
  // Live, the key is typed in the Archil console after create: until then the service starts and answers, with bots
  // off (the gateway and worker stay closed without the key; packages/core config archil.ready).
  if (env.ARCHIE_SANDBOX_IMAGE_ID?.trim() && env.ARCHIE_SANDBOX_IMAGE_ID.trim() === env.ARCHIE_GATE_PASSED_IMAGE_ID?.trim() && !env.ARCHIL_API_KEY?.trim()) {
    log('bots off: no ARCHIL_API_KEY');
  }
  const stopPeer = env.ARCHIE_KEEPER_URL && startPeerChecks({ url: env.ARCHIE_KEEPER_URL, log });
  const saveLog = diskLogs(env.ARCHIE_LOG_DIR, log);
  const ports = {}; // of the programs that are up; the worker has none
  let beatAt = -Infinity; // when the worker last spoke up
  const sockets = new Set(); // browsers' websockets, which the server no longer counts as its own
  const running = new Map();
  const waiting = new Set();
  let stopping = false;
  let code = 0;
  let finish;
  const done = new Promise((r) => { finish = r; });

  const answers = (port) => new Promise((resolve) => {
    if (!port) { resolve(false); return; }
    const req = http.get({ host: LOCAL, port, path: '/healthz', agent: false, signal: AbortSignal.timeout(answerMs) }, (res) => { res.resume(); resolve(res.statusCode === 200); });
    req.on('error', () => resolve(false));
  });
  const healthy = async () => {
    const ok = (await Promise.all([answers(ports.gateway), answers(ports.web)])).every(Boolean)
      && !stopping && performance.now() - beatAt < beatMs;
    everHealthy ||= ok;
    return ok;
  };

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      healthy().then((ok) => {
        res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok }));
      });
      return;
    }
    const name = target(req.url);
    if (stopping) return unavailable(res);
    const to = ports[name];
    if (!to) return waitForProgram(name, req, res);
    forward(req, res, to);
  });

  function forward(req, res, to, buffered) {
    const fail = () => unavailable(res);
    let out;
    try {
      out = http.request({ host: LOCAL, port: to, method: req.method, path: req.url, headers: req.rawHeaders });
    } catch {
      // Headers that Node takes in but won't send on, like Trailer without a chunked body.
      unavailable(res, 400);
      return;
    }
    out.on('response', (answer) => {
      answer.on('error', fail);
      if (res.destroyed) { answer.resume(); return; }
      try { res.writeHead(answer.statusCode, answer.rawHeaders); } catch { out.destroy(); fail(); return; }
      answer.pipe(res);
    });
    out.on('error', fail);
    if (buffered) out.end(buffered);
    else {
      res.on('close', () => out.destroy());
      req.on('error', () => out.destroy());
      req.pipe(out);
    }
  }

  function waitForProgram(name, req, res) {
    if (waiting.size >= STARTUP_REQUESTS) return unavailable(res);
    // Slack retries Events API deliveries. Retain a complete event if
    // Slack leaves so the gateway can still verify and deduplicate it.
    const retain = req.method === 'POST' && /^\/slack\/events(?:\?|$)/.test(req.url);
    const chunks = [];
    let bytes = 0;
    let complete = false;
    function clear() {
      waiting.delete(pending);
      clearTimeout(timer);
      res.off('close', gone);
      req.off('error', cancel);
      req.off('aborted', gone);
      req.off('data', read);
      req.off('end', end);
    }
    function cancel() { clear(); unavailable(res); }
    function gone() { if (!retain || !complete) clear(); }
    function flush() {
      if (!waiting.has(pending) || !ports[name] || (retain && !complete)) return;
      clear();
      forward(req, res, ports[name], retain ? Buffer.concat(chunks, bytes) : null);
    }
    function read(chunk) {
      bytes += chunk.length;
      if (bytes <= SLACK_BODY_MAX) { chunks.push(chunk); return; }
      clear();
      req.resume();
      unavailable(res, 413);
    }
    function end() { complete = true; flush(); }
    const pending = { flush, cancel };
    const timer = setTimeout(cancel, startupMs);
    waiting.add(pending);
    res.once('close', gone);
    req.once('error', cancel);
    req.once('aborted', gone);
    if (retain) {
      req.on('data', read);
      req.once('end', end);
    }
  }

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
    clearInterval(watchdog);
    if (stopPeer) stopPeer();
    clearTimeout(firstHealth);
    clearInterval(logPrune);
    for (const request of waiting) request.cancel();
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
  const report = (line) => { log(line); saveLog?.(`${line}\n`); };
  const failed = (why) => { if (!stopping) { report(`start: ${why}, stopping everything`); code = 1; stop(); } };
  let everHealthy = false;
  const firstHealth = setTimeout(() => {
    if (!everHealthy) failed('startup did not become healthy');
  }, firstHealthMs);
  firstHealth.unref();
  const logPrune = saveLog && setInterval(() => saveLog(), 60_000);
  logPrune?.unref();
  let unhealthySince;
  let checking = false;
  const watchdog = setInterval(async () => {
    if (checking || stopping) return;
    checking = true;
    const ok = await healthy();
    checking = false;
    if (ok) {
      everHealthy = true;
      unhealthySince = undefined;
    } else if (everHealthy) {
      unhealthySince ??= performance.now();
      if (performance.now() - unhealthySince >= unhealthyMs) failed('unhealthy for too long');
    }
  }, watchdogMs);
  watchdog.unref();

  for (const [name, file] of Object.entries(apps)) {
    // Each takes a free port, on this machine only, and says which one when it is up.
    const child = fork(file, {
      env: { ...env, PORT: '0', ARCHIE_WEB_PORT: '0', ARCHIE_HOST: LOCAL, ARCHIE_WEB_URL: origin },
      ...(saveLog ? { stdio: ['inherit', 'pipe', 'pipe', 'ipc'] } : {}),
    });
    if (saveLog) {
      child.stdout.on('data', (chunk) => { process.stdout.write(chunk); saveLog(chunk); });
      child.stderr.on('data', (chunk) => { process.stderr.write(chunk); saveLog(chunk); });
    }
    running.set(name, child);
    child.on('message', (m) => {
      if (!m?.up) return;
      if (name === 'worker') { beatAt = performance.now(); return; }
      ports[name] = m.port;
      for (const request of waiting) request.flush();
    });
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
    directory: env.ARCHIE_BACKUP_DIR, databaseUrl: env.DATABASE_URL, vaultPath: env.ARCHIE_VAULT_FILE, log,
  });
  server.on('error', (err) => failed(`can't listen on port ${port} (${err.code})`));
  server.listen(port, '0.0.0.0', () => report(`start: listening on :${server.address().port} for ${origin}`));
  return { server, stop, done };
}

function unavailable(res, status = 503) {
  if (res.destroyed) return;
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { connection: 'close' });
  res.end();
}

function diskLogs(folder, log) {
  if (!folder) return null;
  let day;
  let reported = false;
  return (chunk) => {
    try {
      const today = new Date().toISOString().slice(0, 10);
      if (day !== today) {
        mkdirSync(folder, { recursive: true, mode: 0o700 });
        const oldest = new Date(Date.now() - 6 * 86_400_000).toISOString().slice(0, 10);
        for (const file of readdirSync(folder)) {
          if (/^\d{4}-\d{2}-\d{2}\.log$/.test(file) && file.slice(0, 10) < oldest) unlinkSync(join(folder, file));
        }
        day = today;
      }
      if (chunk !== undefined) appendFileSync(join(folder, `${day}.log`), chunk, { mode: 0o600 });
      reported = false;
    } catch {
      if (!reported) log('start: could not save service logs');
      reported = true;
    }
  };
}

const target = (url) => (/^\/(slack|discord)\//.test(url) ? 'gateway' : 'web');

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const service = start();
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, service.stop);
  process.exitCode = await service.done;
}
