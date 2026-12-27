// Runs the whole of archie-bot as one service behind one port: gateway, worker and web, each in its own process.
// For hosts that give a service one address and one start command. Nothing in the apps depends on this file.
//
// - /slack/… and /discord/… go to the gateway, everything else to web, its websocket too. Nothing is read or changed on the way:
//   Slack signs the exact body, and the terminal's bytes belong to the person typing them.
// - /healthz asks each time: gateway and web have to answer, and the worker has to have said lately that it and the
//   database are there. So a program that hangs is noticed too.
// - If one stops, the others are stopped too and this exits with an error, so the host starts everything again.
//   If this itself dies, the three notice and stop.
import { adminNames } from './admin-login.js';
import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { diskLogs } from './disk-log.js';
import { fileURLToPath } from 'node:url';
import { startBackups } from './backup.js';
import { GROUPS, USERS, drop, dropToImageUser, isolated, prepare } from './isolate.js';
import { loginsDigest, notApart, vaultNames } from './isolation-pass.js';
import { startPeerChecks } from './keeper.js';

const app = (name) => fileURLToPath(new URL(`../apps/${name}/src/main.js`, import.meta.url));
const DROP = fileURLToPath(new URL('./drop.js', import.meta.url));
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
 * The gateway faces the internet, so it gets an allowlist: only the names it reads, nothing else, and nothing added to the
 * environment later reaches it unless it is listed here. It reads: the base the system needs, what config.js reads, the
 * two Slack and one Discord secret it uses to check and answer requests, and the Discord vault (key and file, read only).
 * It never gets the connector vault, the backup, the Anthropic key, the Slack or Discord client secrets, or the Archil key:
 * it only needs to know that a key is set (to say "not open yet"), so it is given a stand-in word, not the key.
 * The same for the outside tools: the form with a bot's tools shows what can be offered here, so it is given one word for that
 * (ARCHIE_TOOLS_HERE: clean, on or everyday), not the relay's setting and not the contact.
 * The worker and the web process use most of the environment and keep all of it.
 */
export const GATEWAY_ENV = [
  'PATH', 'HOME', 'TZ', 'LANG', 'LC_ALL', 'NODE_ENV', 'NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
  'DATABASE_URL', 'ARCHIE_DB_POOL_MAX', 'ARCHIE_HOST', 'ARCHIE_WEB_URL', 'ARCHIE_WEB_PORT', 'PORT',
  'ARCHIE_ALLOWED_PEOPLE', 'ARCHIE_TOOLS_PEOPLE', 'ARCHIE_WATCH_PEOPLE', 'ARCHIE_PEOPLE_LIST', 'ARCHIE_PAGE_CHAT', 'ARCHIE_EFFORT', 'ARCHIE_MODEL', 'ARCHIE_MAX_MACHINES',
  'ARCHIE_PROFILE_WRITES', 'ARCHIE_SANDBOX_IMAGE_ID', 'ARCHIE_GATE_PASSED_IMAGE_ID', 'ARCHIL_REGION',
  'SLACK_APP_ID', 'SLACK_TEAM_ID', 'SLACK_CLIENT_ID', 'SLACK_SIGNING_SECRET', 'SLACK_BOT_TOKEN',
  'DISCORD_APP_ID', 'DISCORD_PUBLIC_KEY', 'DISCORD_BOT_TOKEN', 'ARCHIE_DISCORD_KEY', 'ARCHIE_DISCORD_FILE', 'ARCHIE_GATEWAY_DIR', 'ARCHIE_GATEWAY_KEY', 'ARCHIE_OWN_APPS',
];
// What only own Discord apps need: the place and key of web's copy of their tokens. While they are off no program is given either.
const COPY = ['ARCHIE_GATEWAY_DIR', 'ARCHIE_GATEWAY_KEY'];
// With separate users every program gets a list; web and worker use most of the system, so theirs is by family of names.
const FAMILY = /^(ARCHIE_|ARCHIL_|SLACK_|DISCORD_|ANTHROPIC_|CLAUDE_)/;
// The Slack per-bot programs' own file paths and database logins (deploy/slack-coloc.js): never for gateway, web or worker.
const SLACK_PROGRAM = /^ARCHIE_SLACK_(RECEIVER|SENDER|MANAGER)_/;
// Said by the launcher or drop.js only: never taken from outside.
const PROOF = ['ARCHIE_ISOLATED', 'ARCHIE_STARTUP_ID'];
export const forApp = (name, all, more = [], separate = false) => {
  const env = !separate || all.ARCHIE_OWN_APPS === 'on' ? all : Object.fromEntries(Object.entries(all).filter(([k]) => !COPY.includes(k)));
  if (name !== 'gateway') {
    if (!separate) return Object.fromEntries(Object.entries(env).filter(([k]) => !PROOF.includes(k) && !SLACK_PROGRAM.test(k)));
    return Object.fromEntries(Object.entries(env).filter(([k, v]) => (k !== 'ARCHIE_GATEWAY_KEY' || name === 'web') && !SLACK_PROGRAM.test(k) && (GATEWAY_ENV.includes(k) || FAMILY.test(k) || more.includes(k)) && !k.startsWith('ARCHIE_SEPARATE') && !PROOF.includes(k) && v !== undefined));
  }
  // With separate users the gateway does not get the Discord vault's key or place: it reads web's copy.
  const own = Object.fromEntries(Object.entries(env).filter(([k, v]) => (GATEWAY_ENV.includes(k) || more.includes(k)) && !SLACK_PROGRAM.test(k) && v !== undefined && !(separate && (k === 'ARCHIE_DISCORD_KEY' || k === 'ARCHIE_DISCORD_FILE'))));
  if (env.ARCHIL_API_KEY) own.ARCHIL_API_KEY = 'set-in-the-launcher'; // only its being set is looked at
  if (env.ARCHIE_RELAY === 'clean') own.ARCHIE_TOOLS_HERE = 'clean';
  if (env.ARCHIE_RELAY === 'on') own.ARCHIE_TOOLS_HERE = env.ARCHIE_CONTACT ? 'everyday' : 'on';
  return own;
};

/**
 * A program's environment once each has its own database login (deploy/runtime-logins.js): its own address and nothing of the
 * admin's or the others'. Throws when there is no login for it, so none starts on another one.
 */
export function childEnv(service, env, urls) {
  const url = ['gateway', 'web', 'worker'].includes(service) && urls?.[service];
  if (!url) throw new Error('A program has no database login of its own: refusing to start');
  const admin = new Set(adminNames(env, env.DATABASE_URL));
  const own = Object.fromEntries(Object.entries(env).filter(([k]) => !admin.has(k)));
  return { ...own, DATABASE_URL: url, ARCHIE_RUNTIME_LOGINS: 'on', ARCHIE_RUNTIME_LOGIN: decodeURIComponent(new URL(url).username) };
}

/**
 * logins: each program's own database address, from the release step; without it all use env.DATABASE_URL (a start without a release).
 * @param {{ env?: Record<string, string|undefined>, logins?: Record<'gateway'|'worker'|'web', string>, gatewayEnv?: string[],  apps?: Record<'gateway'|'worker'|'web', string>, stopMs?: number, answerMs?: number, beatMs?: number, startupMs?: number, unhealthyMs?: number, firstHealthMs?: number, watchdogMs?: number, log?: (line: string) => void }} [o]
 * @returns {{ server: http.Server, stop(): void, done: Promise<number>, isolation(): { startup: string, logins: string, discordKey: boolean }|undefined }}   done: the exit code; isolation: looked at anew each time (isolation-pass.js)
 */
export function start({ env = process.env, logins, gatewayEnv = [], apps = APPS, stopMs = STOP_MS, answerMs = ANSWER_MS, beatMs = BEAT_MS, startupMs = STARTUP_MS, getuid = () => process.getuid?.(), launch = fork, dropTo = drop, apart = notApart, unhealthyMs = UNHEALTHY_MS, firstHealthMs = FIRST_HEALTH_MS, watchdogMs = 5000, log = console.log } = {}) {
  // Users kept apart: only from root, and root is given up once the programs are started (below). Otherwise it does not start.
  const separate = isolated(env);
  if (separate && getuid() !== 0) throw new Error('ARCHIE_SEPARATE_USERS is on and the launcher did not start as root: refusing to start');
  // Backups run in this process and need the admin login, which it must not hold.
  if (logins && env.ARCHIE_BACKUP_DIR) throw new Error('ARCHIE_BACKUP_DIR does not work with a database login per program');
  const port = Number(env.PORT || 8080);
  const origin = env.ARCHIE_WEB_URL || `http://localhost:${port}`;
  // Live, the key is typed in the Archil console after create: until then the service starts and answers, with bots
  // off (the gateway and worker stay closed without the key; packages/core config archil.ready).
  if (env.ARCHIE_SANDBOX_IMAGE_ID?.trim() && env.ARCHIE_SANDBOX_IMAGE_ID.trim() === env.ARCHIE_GATE_PASSED_IMAGE_ID?.trim() && !env.ARCHIL_API_KEY?.trim()) {
    log('bots off: no ARCHIL_API_KEY');
  }
  const stopPeer = env.ARCHIE_KEEPER_URL && startPeerChecks({ url: env.ARCHIE_KEEPER_URL, log });
  const writeLog = diskLogs(env.ARCHIE_LOG_DIR, log);
  // As the supervisor user the log files are its own: nothing is written until root is given up.
  let rootless = !separate;
  const held = [];
  const saveLog = writeLog && ((...a) => { if (rootless) writeLog(...a); else if (a.length) held.push(a); });
  const ports = {}; // of the programs that are up; the worker has none
  let beatAt = -Infinity; // when the worker last spoke up
  const sockets = new Set(); // browsers' websockets, which the server no longer counts as its own
  const running = new Map();
  // With separate users: a name for this one start of the three programs, new every time (a restart by the hosting too). Each program gives
  // up root, says so with this name, and loads its code only after this process has looked at all three (drop.js): before that nothing of
  // archie's runs, so no own app can be attached, published, connected or written through by a start that was not looked at.
  const startup = separate ? randomBytes(16).toString('hex') : undefined;
  const given = {}; // the names of vault keys and places each program was started with
  const names = {}; // each program's database login
  const dropped = new Set();
  let proven = false;
  const look = () => apart({ pids: Object.fromEntries([...running].map(([name, child]) => [name, child.pid])), given });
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
    // With separate users this process cannot signal the programs (other users): it asks over the channel, and closing it ends them.
    const ask = (child) => { if (separate) { if (child.connected) child.send('stop'); } else child.kill('SIGTERM'); };
    const force = (child) => { if (separate) { if (child.connected) child.disconnect(); } else child.kill('SIGKILL'); };
    for (const child of running.values()) ask(child);
    const late = setTimeout(() => { for (const child of running.values()) force(child); }, stopMs);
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

  const prove = () => {
    if (proven || stopping || !separate || !rootless || !Object.keys(apps).every((name) => dropped.has(name))) return;
    const wrong = look();
    if (wrong) { failed(`the programs are not kept apart (${wrong})`); return; }
    proven = true;
    report('start: the programs are kept apart');
    for (const child of running.values()) if (child.connected) child.send({ isolated: startup });
  };
  const isolation = () => (proven && !stopping && !look() ? { startup, logins: loginsDigest(startup, names), discordKey: given.web.includes('ARCHIE_DISCORD_KEY') } : undefined);

  for (const [name, file] of Object.entries(apps)) {
    // Each takes a free port, on this machine only, and says which one when it is up.
    const base = forApp(name, env, gatewayEnv, separate);
    const own = logins ? childEnv(name, base, logins) : base;
    given[name] = vaultNames(own);
    names[name] = own.ARCHIE_RUNTIME_LOGIN;
    const child = launch(separate ? DROP : file, separate ? [name, file] : [], {
      execArgv: childFlags(process.execArgv),
      env: { ...own, ...(!separate && env.ARCHIE_E2E_FAKE_ISOLATION === 'yes' && env.NODE_ENV !== 'production' ? { ARCHIE_ISOLATED: 'proven' } : {}), // the end-to-end run only, never hosted (the image sets NODE_ENV=production)
      ...(separate ? { ARCHIE_STARTUP_ID: startup, ARCHIE_VAULT_GROUP: String(GROUPS.app), ARCHIE_DISCORD_GROUP: String(GROUPS.app) } : {}), PORT: '0', ARCHIE_WEB_PORT: '0', ARCHIE_HOST: LOCAL, ARCHIE_WEB_URL: origin },
      ...(saveLog ? { stdio: ['inherit', 'pipe', 'pipe', 'ipc'] } : {}),
    });
    if (saveLog) {
      child.stdout.on('data', (chunk) => { process.stdout.write(chunk); saveLog(chunk); });
      child.stderr.on('data', (chunk) => { process.stderr.write(chunk); saveLog(chunk); });
    }
    running.set(name, child);
    child.on('message', (m) => {
      if (separate && m?.dropped === startup) { dropped.add(name); prove(); return; }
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
  const unprivileged = separate ? dropTo(USERS.supervisor) : Promise.resolve();
  if (env.ARCHIE_BACKUP_DIR) stopBackups = startBackups({
    directory: env.ARCHIE_BACKUP_DIR, databaseUrl: env.DATABASE_URL, vaultPath: env.ARCHIE_VAULT_FILE, log,
  });
  server.on('error', (err) => failed(`can't listen on port ${port} (${err.code})`));
  unprivileged.then(() => {
    rootless = true;
    for (const a of held.splice(0)) writeLog?.(...a);
    prove();
    server.listen(port, env.ARCHIE_HOST || '0.0.0.0', () => report(`start: listening on :${server.address().port} for ${origin}`));
  }, (error) => failed(`could not give up root (${error.message})`));
  return { server, stop, done, isolation };
}

function unavailable(res, status = 503) {
  if (res.destroyed) return;
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { connection: 'close' });
  res.end();
}

/** This process's own flags for the programs, but for --env-file: with it each would read all of .env itself, past what forApp leaves out. */
export const childFlags = (flags) => flags.filter((flag, i) => !/^--env-file(-if-exists)?(=|$)/.test(flag) && !/^--env-file(-if-exists)?$/.test(flags[i - 1] ?? ''));

const target = (url) => (/^\/(slack|discord)\//.test(url) ? 'gateway' : 'web');

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (isolated(process.env)) {
    // prepare() also makes the gateway's folder and the key for its copy of the Discord tokens, fresh for this run (given to web and the gateway only).
    await prepare({ env: process.env });
  }
  else if (process.getuid?.() === 0 && process.env.NODE_ENV === 'production') await dropToImageUser({ env: process.env }); // the image only (it sets NODE_ENV); a root shell running the end-to-end suite stays as it is // the image starts as root: without separate users it runs as it always did
  const service = start();
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, service.stop);
  process.exitCode = await service.done;
}
