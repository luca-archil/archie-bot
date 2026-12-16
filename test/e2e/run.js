// npm run test:e2e [-- --strict]: plays the story where nothing can reach the network, and ends all of it afterwards.
// Everything (the tests, the app, the stand-ins and whatever a bot runs) is in one Linux namespace that has only
// loopback, and in one process namespace: when its first process goes, the kernel ends the rest. inside.js runs there.
// Known limit: sockets that are files (a local Docker, say) can still be opened, as they aren't the network.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import * as nodeModule from 'node:module';
import net from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const stop = (why) => { console.error(`e2e: ${why}`); process.exit(1); };
if (!nodeModule.registerHooks) stop(`these tests need Node 22.15 or later (this is ${process.version}); the app itself doesn't`);
const minutes = Number(process.env.E2E_MINUTES ?? 20);
if (!(minutes > 0)) stop('E2E_MINUTES must be a number of minutes');
const database = process.env.TEST_DATABASE_URL;
if (database) {
  const url = new URL(database);
  const host = url.searchParams.get('host') ?? decodeURIComponent(url.hostname);
  if (!host.startsWith('/')) stop('TEST_DATABASE_URL must use a socket folder (?host=/var/run/postgresql): no other address can be reached from inside');
}

// Something real to reach, outside: guards.test.js tries it from a bot's command, and here we see whether it got through.
const mine = Object.values(networkInterfaces()).flat().find((a) => a.family === 'IPv4' && !a.internal)?.address ?? '127.0.0.1';
let reached = 0;
const outside = net.createServer((s) => { reached += 1; s.on('error', () => {}); s.end(); });
await new Promise((r) => { outside.listen(0, mine, r); });
const { port } = outside.address();
await new Promise((resolve, reject) => { net.connect(port, mine).on('error', reject).on('close', resolve).resume(); });
if (reached !== 1) stop('the address to try from inside does not answer even from outside');

const temp = await mkdtemp(path.join(tmpdir(), 'archie-e2e-run-'));
const sealed = path.join(temp, 'sealed');
// The shell stays as the first process. `ip` is often not installed; then the same request is made by hand.
const BEGIN = `ip link set lo up 2>/dev/null || python3 -c 'import fcntl,socket,struct
fcntl.ioctl(socket.socket(), 0x8914, struct.pack("16sH14s", b"lo", 0x49, b""))' || exit 1
: > "$1"; shift; "$@"; exit $?`;
const child = spawn('unshare', ['-rn', '--pid', '--fork', '--kill-child', '--mount-proc', 'sh', '-c', BEGIN, 'sh', sealed,
  process.execPath, fileURLToPath(new URL('./inside.js', import.meta.url)), ...process.argv.slice(2)],
{ detached: true, stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, TMPDIR: temp, E2E_OUTSIDE: `${mine}:${port}` } });

let why = null;
const end = (reason) => { why ??= reason; child.kill('SIGKILL'); }; // --kill-child: the first process inside goes with it
const late = setTimeout(() => end(`not done after ${minutes} minutes (E2E_MINUTES), so everything was stopped`), minutes * 60_000);
for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(name, () => end(`stopped by ${name}`));
const code = await new Promise((resolve) => {
  child.on('error', (err) => { why ??= err.message; resolve(1); });
  child.on('close', (c) => resolve(c ?? 1));
});
clearTimeout(late);
if (!existsSync(sealed)) why ??= 'could not make a place without a network, so nothing was run. It needs Linux with user namespaces, unshare, and ip or python3';
if (reached > 1) why ??= 'something inside reached the network outside';
await new Promise((r) => { outside.close(r); });
await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
if (why) stop(why);
process.exitCode = code;
