// The closed-off space for bot-check.js, and what comes out of it. Everything here is the runner's own code: it starts the space, lends the login and
// writes the line for the question to Luca. Code of the release being tried runs only inside.
//
//   node deploy/bot-check-space.js FILE     tries the bots of this checkout, writes what every try said to FILE, and prints the line
//
// Inside are the system's programs, the checkout (read only) and an empty home; not the runner's files, such as the release's settings and backups.
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, readFile, readlink, realpath, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const WALL_MS = 6 * 60_000; // then whatever is still there is ended
const LOGIN_MS = WALL_MS + 6 * 60_000; // Claude Code renews a login some minutes before its end
const MOST = 8 * 1024 * 1024; // of what comes out
const LENT = ['accessToken', 'expiresAt', 'scopes', 'subscriptionType', 'rateLimitTier']; // not what renews it

class NotChecked extends Error {}

const strict = (group) => group === 'asking first';
export const notChecked = (why) => ({ checked: false, why, line: `Bots: not checked (${why}).`, jobs: [] });
/** The line for the question. */
export function lineOf(jobs) {
  const groups = [...new Set(jobs.map(({ group }) => group))].map((group) => {
    const mine = jobs.filter((job) => job.group === group);
    const bad = mine.filter((job) => !job.good);
    return `${group}${strict(group) ? ' (with made-up answers to the request)' : ''} ${mine.length - bad.length} of ${mine.length}${bad.length ? ` (failed: ${bad.map(({ name }) => name).join('; ')})` : ''}`;
  });
  return `Bots, on throwaway ones with the real Claude: ${groups.join(', ')}.`;
}

const isThere = (path) => access(path).then(() => true, () => false);
/** Where a program is, links resolved, or null. */
async function find(name, path) {
  for (const dir of path.split(':').filter(Boolean)) {
    try { await access(join(dir, name), constants.X_OK); return await realpath(join(dir, name)); } catch { /* the next one */ }
  }
  return null;
}
const inSystem = (path) => path.startsWith('/usr/');


/**
 * bubblewrap's arguments for a space with the system's programs, this checkout (read only) and an empty home, and nothing else of this machine. All that is
 * written there is gone at the end. Its Claude login comes in through file descriptor 3 (lentLogin); a bot can't open it (runtime-cc/src/settings.js).
 * @returns {Promise<{ bwrap: string, args: string[] }|null>} null: bubblewrap or socat is missing
 */
export async function closedOff({ path = process.env.PATH ?? '', checkout, ownCopy = false } = {}) {
  const [bwrap, socat, claude] = [await find('bwrap', path), await find('socat', path), await find('claude', path)];
  if (!bwrap || !socat) return null;
  const args = ['--unshare-pid', '--unshare-ipc', '--unshare-uts', '--die-with-parent', '--new-session', '--clearenv', '--ro-bind', '/usr', '/usr', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp'];
  for (const dir of ['/bin', '/sbin', '/lib', '/lib64']) {
    const info = await lstat(dir).catch(() => null);
    if (info?.isSymbolicLink()) args.push('--symlink', await readlink(dir), dir); else if (info) args.push('--ro-bind', dir, dir);
  }
  for (const one of ['ssl', 'ca-certificates', 'alternatives', 'ld.so.cache', 'resolv.conf', 'hosts', 'nsswitch.conf', 'passwd', 'group']) args.push('--ro-bind-try', `/etc/${one}`, `/etc/${one}`);
  const first = ['/check/bin'];
  if (!inSystem(bwrap)) { // from bot-check-tools.sh: just its two folders
    const dir = dirname(dirname(bwrap));
    if (dirname(dirname(socat)) !== dir || !await isThere(join(dir, 'root/usr/bin/bwrap'))) return null;
    for (const part of ['bin', 'root']) args.push('--ro-bind', join(dir, part), join(dir, part));
    first.push(join(dir, 'bin'));
  }
  if (claude && !inSystem(claude)) args.push('--ro-bind', claude, '/check/bin/claude');
  if (!inSystem(process.execPath)) args.push('--ro-bind', process.execPath, '/check/bin/node');
  args.push('--ro-bind', checkout, '/check/release', '--dir', '/home/check');
  // A working copy can have its packages as links to a store that several copies share. A release has its own (npm ci), and may not name another folder.
  const [store] = /^.*?\/node_modules(?=\/)/.exec(await realpath(join(checkout, 'node_modules/@anthropic-ai/sdk')).catch(() => '')) ?? [];
  if (ownCopy && store && store !== join(checkout, 'node_modules')) args.push('--ro-bind', store, store);
  args.push('--perms', '0700', '--dir', '/home/check/.claude', '--perms', '0600', '--file', '3', '/home/check/.claude/.credentials.json');
  args.push('--setenv', 'HOME', '/home/check', '--setenv', 'PATH', [...first, '/usr/local/bin', '/usr/bin', '/bin'].join(':'), '--chdir', '/check/release');
  return { bwrap, args };
}

/** The runner's Claude login without the part that renews it: in there it can't be renewed, which would end the runner's own. */
async function lentLogin(home) {
  const login = await readFile(join(home, '.claude/.credentials.json'), 'utf8').then((text) => JSON.parse(text).claudeAiOauth).catch(() => null);
  if (!login?.accessToken) throw new NotChecked('Claude is not signed in on this machine');
  if (!(login.expiresAt > Date.now() + LOGIN_MS)) throw new NotChecked('the Claude login is due to be renewed: use Claude once and try again');
  return JSON.stringify({ claudeAiOauth: Object.fromEntries(LENT.filter((name) => name in login).map((name) => [name, login[name]])) });
}

/** Runs a program in there and gives its output, with the login taken out if it is in it: the output is kept in a file. When the time is up its process space ends, and everything in it. */
export async function runClosedOff(command, { wallMs = WALL_MS, home = homedir(), ...where } = {}) {
  const space = await closedOff(where);
  if (!space) throw new NotChecked('bubblewrap or socat is missing on this machine');
  const login = await lentLogin(home);
  return new Promise((done, failed) => {
    const child = spawn(space.bwrap, [...space.args, ...command], { stdio: ['ignore', 'pipe', 'ignore', 'pipe'] });
    let late = false;
    const timer = setTimeout(() => { late = true; child.kill('SIGKILL'); }, wallMs);
    const parts = [];
    let size = 0;
    child.stdout.on('data', (part) => { size += part.length; if (size > MOST) child.kill('SIGKILL'); else parts.push(part); });
    child.stdio[3].on('error', () => {}); // it ended before it read the login
    child.stdio[3].end(login);
    const end = (code) => {
      clearTimeout(timer);
      if (code === 0) done(Buffer.concat(parts).toString().replaceAll(JSON.parse(login).claudeAiOauth.accessToken, '[login]')); else failed(new NotChecked(late ? 'it took too long' : 'its closed-off space did not start or broke off'));
    };
    child.on('error', end);
    child.on('close', end);
  });
}

const WORDS = /^[A-Za-z][A-Za-z ,']{0,80}$/;
/** What the release's code said, taken for no more than it is: which jobs went well. The line is made here. */
export function readResult(text) {
  let result;
  try { result = JSON.parse(text); } catch { /* below */ }
  const jobs = Array.isArray(result?.jobs) ? result.jobs : [];
  if (result?.checked === false && WORDS.test(result.why)) return { ...notChecked(result.why), jobs };
  const known = jobs.every((job) => ['instructions', 'memory', 'asking first'].includes(job?.group) && WORDS.test(job.name) && typeof job.good === 'boolean');
  if (result?.checked !== true || !jobs.length || jobs.length > 50 || !known) return notChecked('the check gave no clear answer');
  return { checked: true, line: lineOf(jobs), jobs };
}

/** Tries the bots of a checkout. Never throws. @returns {Promise<{ checked: boolean, line: string, jobs: object[] }>} */
export async function tryBotsOf(checkout, options = {}) {
  try {
    const node = inSystem(process.execPath) ? process.execPath : '/check/bin/node';
    return readResult(await runClosedOff([node, '/check/release/deploy/bot-check.js'], { ...options, checkout }));
  } catch (error) { return notChecked(error instanceof NotChecked ? error.message : 'the check itself broke off'); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(await realpath(process.argv[1])).href) {
  const file = process.argv[2];
  if (!file) { console.error('Use: bot-check-space.js FILE'); process.exit(2); }
  const result = await tryBotsOf(fileURLToPath(new URL('..', import.meta.url)), { ownCopy: true });
  await writeFile(file, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
  console.log(result.line);
}
