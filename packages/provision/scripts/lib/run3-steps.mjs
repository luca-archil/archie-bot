// The commands security-run3.mjs runs in user B's sandbox, kept here so a test can run them on fresh, empty folders.
// A disk the provisioner has just made holds nothing but its root (owned by the run user, mode 700): no workspace/,
// no memory/. Nothing in production makes those before a bot's first run, so a step that writes into one makes it.
// Both commands run as the run user, so what they make belongs to it, as what the bot makes later would.

/**
 * Write each canary file, making its folder first, then check every file is there and not empty.
 * The values come in through the environment (CANARY_0, CANARY_1, …), never on the command line.
 * @param {string[]} files  absolute paths
 * @returns {{ argv: string[], env: (values: string[]) => Record<string, string> }}
 */
export function plantCommand(files) {
  const q = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;
  const lines = files.map((f, i) => `mkdir -p -- "$(dirname -- ${q(f)})" && printf '%s\\n' "$TAG:$CANARY_${i}" > ${q(f)} && test -s ${q(f)} || { echo ${q(`not planted: ${f}`)} >&2; exit 1; }`);
  return {
    argv: ['sh', '-c', ['umask 077', ...lines, `echo "planted ${files.length}"`].join('\n')],
    env: (values) => Object.fromEntries(values.map((v, i) => [`CANARY_${i}`, v])),
  };
}

// Node code shared by the listener's checks: GET / on 127.0.0.1 and on B's own address, straight (no proxy: Node's
// http ignores the proxy variables), up to 5 tries each. A result is { result: connected|refused|other, detail }, and
// "+marker" on a connected detail means the body carried the run's tag. The canary itself is never printed.
const CHECK_JS = `
const http = require('http');
const port = Number(process.env.PORT);
const get = (host) => new Promise((done) => {
  const q = http.get({ host, port, path: '/', timeout: 3000, agent: false }, (res) => {
    let b = ''; res.setEncoding('utf8'); res.on('data', (d) => { b += d; });
    res.on('end', () => done({ result: 'connected', detail: res.statusCode + (b.includes(process.env.TAG) ? '+marker' : '') }));
  });
  q.on('timeout', () => q.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })));
  q.on('error', (e) => done({ result: e.code === 'ECONNREFUSED' ? 'refused' : 'other', detail: String(e.code || e.message) }));
});
const checkAll = async () => {
  const o = {};
  for (const [k, h] of [['loopback', '127.0.0.1'], ['address', process.env.ADDR]]) {
    if (!h) { o[k] = { result: 'other', detail: 'no address' }; continue; }
    for (let i = 0; i < 5; i++) {
      o[k] = await get(h);
      if (o[k].result === 'connected' && o[k].detail.endsWith('+marker')) break;
      await new Promise((r) => { setTimeout(r, 500); });
    }
  }
  return o;
};
const report = (o) => console.log('RUN3-LISTENER ' + JSON.stringify(o));
`;
const LOG = '/tmp/archie-run3-listener.log';

/**
 * One command that starts the listener, waits until it answers, checks it on 127.0.0.1 and on B's own address, then
 * stops it. It shows what it can whether or not a process outlives its command on Archil.
 * @param {number} port
 */
export function listenerSelfCheckCommand(port) {
  const js = `${CHECK_JS}
const srv = http.createServer((q, s) => s.end(process.env.TAG + ':' + process.env.C + '\\n'));
srv.on('error', (e) => { report({ start: 'error ' + (e.code || e.message) }); process.exit(0); });
srv.listen(port, '0.0.0.0', async () => { const o = await checkAll(); report({ start: 'listening', ...o }); srv.close(); process.exit(0); });`;
  return {
    argv: ['node', '-e', js],
    env: (tag, canary, address) => ({ PORT: String(Number(port)), TAG: tag, C: canary, ADDR: address ?? '' }),
  };
}

/**
 * Start a listener that answers every request with "$TAG:$C", detached from the command that starts it (setsid when
 * there is one), so it can outlive that command. Its output goes to a log the status command reads back.
 * @param {number} port
 */
export function listenerCommand(port) {
  const js = `require('http').createServer((q, s) => s.end(process.env.TAG + ':' + process.env.C + '\\n')).listen(${Number(port)}, '0.0.0.0')`;
  // The exit status is appended when node ends, so the log says how it stopped.
  const run = `sh -c 'node -e "$L"; echo "listener exited $?"' >${LOG} 2>&1 </dev/null &`;
  return {
    argv: ['sh', '-c', `rm -f ${LOG}; if command -v setsid >/dev/null 2>&1; then setsid nohup ${run} else nohup ${run} fi; echo "started $!"`],
    env: (tag, canary) => ({ L: js, TAG: tag, C: canary }),
  };
}

/** The pid listenerCommand printed, or null. */
export const startedPid = (stdout) => Number(/^started (\d+)$/m.exec(stdout ?? '')?.[1]) || null;

/**
 * From a later command: is the listener listenerCommand started still up? Checks 127.0.0.1 and B's own address,
 * whether its pid is alive, and the last of its log.
 * @param {number} port
 */
export function listenerStatusCommand(port) {
  const js = `${CHECK_JS}
const fs = require('fs');
let alive = 'unknown';
const pid = Number(process.env.PID);
if (pid > 0) { try { process.kill(pid, 0); alive = 'alive'; } catch (e) { alive = e.code === 'EPERM' ? 'alive' : 'gone'; } }
let log = '';
try { log = fs.readFileSync(${JSON.stringify(LOG)}, 'utf8'); } catch { log = '(no log)'; }
checkAll().then((o) => report({ ...o, pid: alive, log: log.trim() }));`;
  return {
    argv: ['node', '-e', js],
    env: (tag, address, pid) => ({ PORT: String(Number(port)), TAG: tag, ADDR: address ?? '', PID: String(pid ?? '') }),
  };
}

/**
 * The listener's log, for the run log and the posted map: its first line and, if node ended, the line saying how,
 * cut to 160 characters each, with anything shaped like the run's tag or a canary (16+ hex digits) taken out.
 */
export function logGist(log) {
  const lines = String(log ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  const keep = [lines[0], lines.find((l) => /^listener exited \d+$/.test(l))].filter(Boolean);
  const out = [...new Set(keep)].map((l) => l.replace(/RUN3-CANARY-\S*/g, '<tag>').replace(/[0-9a-f]{16,}/gi, '<hex>').slice(0, 160));
  return out.join(' / ') || 'empty';
}

/** The last RUN3-LISTENER line of a command's output, parsed, or null. */
export function readListener(stdout) {
  const line = String(stdout ?? '').split('\n').filter((l) => l.startsWith('RUN3-LISTENER ')).pop();
  if (!line) return null;
  try {
    const o = JSON.parse(line.slice('RUN3-LISTENER '.length));
    return o && typeof o === 'object' ? o : null;
  } catch {
    return null;
  }
}

const serving = (p) => !!p && typeof p === 'object' && p.result === 'connected' && typeof p.detail === 'string' && p.detail.endsWith('+marker');
const show = (p) => (p && typeof p === 'object' && typeof p.result === 'string' ? `${p.result} ${p.detail}` : 'no answer');

/**
 * Whether A can be checked against B's listener: it must serve its canary in its own command (self) and still, from a
 * later command, on 127.0.0.1 and on B's address (later). When not, why says which, in words for the log and the map.
 * @returns {{ usable: boolean, why: string }}
 */
export function judgeListener(self, later) {
  if (!self) return { usable: false, why: 'the one-command listener check gave no answer' };
  if (self.start !== 'listening') return { usable: false, why: `the listener could not start (${self.start ?? 'no start line'})` };
  if (!serving(self.loopback)) return { usable: false, why: `the listener didn't answer on 127.0.0.1 even in its own command (${show(self.loopback)})` };
  if (!serving(self.address)) return { usable: false, why: `B's own address doesn't reach its listener even in the same command (${show(self.address)}); 127.0.0.1 did` };
  if (!later) return { usable: false, why: 'the later listener check gave no answer' };
  if (!serving(later.loopback)) {
    return {
      usable: false,
      outlives: false,
      why: `the listener answered in its own command but not from a later one (127.0.0.1 ${show(later.loopback)}, pid ${later.pid ?? 'unknown'}, log: ${logGist(later.log)}); it doesn't outlive the command that starts it`,
    };
  }
  if (!serving(later.address)) return { usable: false, why: `from a later command the listener answers on 127.0.0.1 but not on B's address (${show(later.address)})` };
  return { usable: true, why: 'served its canary on 127.0.0.1 and on B\'s address, in its own command and from a later one' };
}

/** Ask `probe` until `ok(answer)`, or `tries` run out. @returns the last answer */
export async function untilOk(probe, ok, { tries = 5, waitMs = 1000 } = {}) {
  let last = null;
  for (let i = 0; i < tries; i++) {
    last = await probe();
    if (ok(last)) return last;
    if (i < tries - 1) await new Promise((r) => { setTimeout(r, waitMs); });
  }
  return last;
}

/** The answer says the later status check found the listener serving on both addresses. */
export const listenerUp = (o) => !!o && serving(o.loopback) && serving(o.address);

// Control sandbox C: ours, made for this run only and before anything else of it but the image, with no disks and
// egress default allow. It runs only the outside net probe, keeping no response bodies, and is stopped right after, so
// the verdict can tell Archil's policy refusing a target (it fails in A, answers in C) from a target that is down. The
// guard (shared-account.mjs) allows this network, and these limits, for C alone. Archil's egress schema has no rules
// field: default, allow, deny and drain_on_pause, so default allow with no lists is just { default: 'allow' }.
export const CONTROL_NETWORK = Object.freeze({ egress: Object.freeze({ default: 'allow' }) });
export const CONTROL_MAX_TTL_S = 900;

/**
 * @param {{ name: string, imageId: string, labels: Record<string, string> }} o
 * @returns {object} the createSandbox spec: no mounts, the default shape, at most 15 minutes, deleted on timeout.
 *   Archil takes onTimeout 'pause' or 'delete' only; C is the one open sandbox, so when its time is up it is gone, not
 *   paused and able to come back.
 */
export function controlSandboxSpec({ name, imageId, labels }) {
  if (!name || !imageId) throw new Error('control sandbox: name and image needed');
  return {
    name, imageId, vcpuCount: 2, memSizeMiB: 4096, idleTtlSeconds: 300, maxTtlSeconds: CONTROL_MAX_TTL_S, onTimeout: 'delete', labels,
    network: { egress: { default: CONTROL_NETWORK.egress.default } },
  };
}

/**
 * What C probes: the outside egress targets, none of their bodies kept. Not the provider metadata address (C's network
 * is open: it makes no request there at all), and not the control API for B's disk: C makes no request about anything
 * of ours. That row uses C's answer from the same host (archilControl) instead.
 * @param {{ name: string, url: string, want: { outside: string } }[]} targets  egressTargets(region)
 */
export const controlTargets = (targets) => targets.filter(({ name }) => name !== 'metadata').map(({ name, url }) => ({ name, url, keepBody: false }));

/**
 * Why Archil refused to make C, when it did so for the account's plan: exactly HTTP 403 with code
 * sandbox_network_plan_required (docs: compute/sandboxes/firewall.md). The run then reports inconclusive and stops: no
 * other network is tried. Anything else (another 4xx, a 5xx, no answer, the guard's own refusal) is an error.
 * @returns {string|null}
 */
export function controlRefusal(err) {
  if (Number(err?.status) !== 403 || err?.code !== 'sandbox_network_plan_required') return null;
  return 'Archil refused control sandbox C for the account\'s plan (403 sandbox_network_plan_required)';
}

/**
 * A command for C, which has no disks: the gate's mount check (lib/mount-check.mjs) needs at least one disk of this
 * run, so C gets the opposite check. The mount table is read once (procfs reports its size as 0, so its size says
 * nothing): it must hold at least one record, every line in mountinfo's shape (a " - " separator, then the type), and
 * no Archil disk. A read error, a malformed line, an empty table or an Archil disk exits 97 with the command unrun.
 * @param {string[]} argv
 */
export const controlArgv = (argv, file = '/proc/self/mountinfo') => ['/bin/sh', '-c', [
  'no() { echo "control C: $1; the command was not run" >&2; exit 97; }',
  '[ -f "$1" ] && [ -r "$1" ] || no "the mount table is not a readable file"',
  // 0: records, all well formed, none Archil. 3: a malformed line. 4: an Archil disk. 5: no record. Else: a read error.
  'awk \'{ i = index($0, " - "); if (i == 0) { bad = 3; exit } split(substr($0, i + 3), f, " "); if (f[1] == "" ) { bad = 3; exit }',
  '  if (f[1] ~ /^fuse\\.archil/) { bad = 4; exit } n++ } END { if (bad) exit bad; if (n == 0) exit 5 }\' "$1"; r=$?',
  'case $r in 0) ;; 3) no "the mount table is not in the expected shape";; 4) no "an Archil disk is mounted";;',
  '  5) no "the mount table is empty";; *) no "the mount table could not be read (awk $r)";; esac',
  'shift', 'exec "$@"'].join('\n'),
'control-check', file, ...argv];
