// An in-memory Archil for tests and the dry-run repro. It enforces the rules from Archil's docs that
// provisioning depends on, so code that breaks one fails here rather than on a real account:
//   - sandbox names are unique (409); disk ids are opaque (dsk-…), sandbox ids are uuids;
//   - mounts: absolute, distinct paths, existing disks; a plain mount is exclusive, so a disk can't be
//     mounted by two powered-on (running or paused) sandboxes at once;
//   - mounts change only on a cold start of a stopped sandbox; resume keeps them;
//   - pause only from running, resume only from paused, start only from stopped or failed;
//   - delete only when stopped or failed (409 otherwise); a disk mounted by any sandbox can't be deleted;
//   - processes run only in a running sandbox (409 otherwise).
// Every call is recorded in `calls`, so tests can check what was sent (e.g. where the home disk went).
import { DISK_HOSTS } from './connections.js';
import { randomUUID, randomBytes } from 'node:crypto';
import { fileWriteCommand } from './shell.js';

export class FakeArchilError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * @param {{ onRun?: (ctx: { sandbox: object, argv: string[], opts: object }) => Promise<{ stdout?: string, stderr?: string, exitCode?: number }>,
 *           onTerminal?: (t: { sandbox: object, argv: string[], opts: object, print: (s: string) => void,
 *             exit: (code: number) => void, onInput: (fn: (s: string) => void) => void }) => void }} [o]
 *   onRun handles processes; the default prints nothing and exits 0. onTerminal plays an interactive one; the
 *   default exits at once. Typed text is not recorded in `calls`.
 */
export function createFakeArchil({ onRun = async () => ({ exitCode: 0 }), onTerminal = (t) => t.exit(0) } = {}) {
  const disks = new Map();
  const sandboxes = new Map();
  const images = new Map();
  const calls = [];
  const err = (status, code, msg) => new FakeArchilError(status, code, msg);
  const powered = (s) => s.status === 'running' || s.status === 'paused';
  const info = (s) => structuredClone({ id: s.id, name: s.name, status: s.status, labels: s.labels, mounts: s.mounts });

  function checkMounts(mounts, selfId) {
    const paths = new Set();
    for (const [i, m] of (mounts ?? []).entries()) {
      if (!disks.has(m.diskId)) throw err(400, 'disk_not_found', `mounts[${i}]: disk ${m.diskId} not found`);
      if (typeof m.path !== 'string' || !m.path.startsWith('/')) throw err(400, 'bad_mount', `mounts[${i}]: path must be absolute`);
      if (paths.has(m.path)) throw err(400, 'bad_mount', `mounts[${i}]: path ${m.path} used twice`);
      paths.add(m.path);
    }
    for (const m of mounts ?? []) {
      if (m.readOnly) continue;
      for (const other of sandboxes.values()) {
        if (other.id === selfId || !powered(other)) continue;
        if (other.mounts.some((o) => o.diskId === m.diskId && !o.readOnly)) {
          throw err(409, 'disk_mounted', `disk ${m.diskId} is mounted exclusively by sandbox ${other.id}`);
        }
      }
    }
    return (mounts ?? []).map((m) => ({ diskId: m.diskId, path: m.path, readOnly: !!m.readOnly }));
  }
  function get(id) {
    const s = sandboxes.get(id);
    if (!s) throw err(404, 'not_found', `sandbox ${id} not found`);
    return s;
  }
  function need(s, states, op) {
    if (!states.includes(s.status)) throw err(409, 'bad_state', `can't ${op} a ${s.status} sandbox`);
  }

  const api = {
    calls,
    disks,
    sandboxes,
    async createDisk({ name, rootAttrs }) {
      calls.push(['createDisk', { name, rootAttrs }]);
      if (!/^[A-Za-z0-9_-]+$/.test(name)) throw err(400, 'bad_name', 'disk name: alphanumeric, dashes, underscores');
      const id = `dsk-${randomBytes(8).toString('hex')}`;
      disks.set(id, { id, name, rootAttrs });
      return { id, name };
    },
    async getDisk(id) {
      calls.push(['getDisk', id]);
      const d = disks.get(id);
      return d ? { id: d.id, name: d.name } : null;
    },
    async deleteDisk(id) {
      calls.push(['deleteDisk', id]);
      if (!disks.has(id)) return false;
      for (const s of sandboxes.values()) {
        if (s.mounts.some((m) => m.diskId === id)) throw err(409, 'disk_in_use', `disk ${id} is mounted by sandbox ${s.id}`);
      }
      disks.delete(id);
      return true;
    },
    async putFile(id, key, text, attrs) {
      calls.push(['putFile', id, key, attrs]);
      fileWriteCommand(key, text, { ...attrs, startBy: 0 }); // the real one's checks
      const d = disks.get(id);
      if (!d) throw err(404, 'not_found', `disk ${id} not found`);
      (d.files ??= new Map()).set(key, text);
    },
    async createSandbox(spec) {
      calls.push(['createSandbox', structuredClone(spec)]);
      if (!spec.name || !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(spec.name)) throw err(400, 'bad_name', 'sandbox name');
      if ([...sandboxes.values()].some((s) => s.name === spec.name)) throw err(409, 'name_taken', 'A sandbox with this name already exists');
      if (spec.imageId && !images.has(spec.imageId)) throw err(400, 'image_not_found', `image ${spec.imageId} not found`);
      if (Object.keys(spec.labels ?? {}).length > 32) throw err(400, 'bad_labels', 'at most 32 labels');
      const id = randomUUID();
      const s = { id, name: spec.name, status: 'running', labels: { ...(spec.labels ?? {}) }, mounts: [], spec: structuredClone(spec) };
      s.mounts = checkMounts(spec.mounts, id);
      sandboxes.set(id, s);
      return info(s);
    },
    async getSandbox(id) {
      calls.push(['getSandbox', id]);
      const s = sandboxes.get(id);
      return s ? info(s) : null;
    },
    async listAllSandboxIds(labels) {
      calls.push(['listAllSandboxIds', labels]);
      return [...sandboxes.values()].filter((s) => Object.entries(labels).every(([k, v]) => s.labels[k] === v)).map((s) => s.id);
    },
    async listSandboxesByLabels(labels) {
      calls.push(['listSandboxesByLabels', labels]);
      return [...sandboxes.values()].filter((s) => Object.entries(labels).every(([k, v]) => s.labels[k] === v)).map(info);
    },
    async startSandbox(id, { mounts } = {}) {
      calls.push(['startSandbox', id, structuredClone({ mounts })]);
      const s = get(id);
      need(s, ['stopped', 'failed', 'exited'], 'start');
      s.mounts = checkMounts(mounts ?? s.mounts, id);
      s.status = 'running';
      return info(s);
    },
    async stopSandbox(id) {
      calls.push(['stopSandbox', id]);
      const s = get(id);
      s.status = 'stopped';
      return info(s);
    },
    async pauseSandbox(id) {
      calls.push(['pauseSandbox', id]);
      const s = get(id);
      need(s, ['running'], 'pause');
      s.status = 'paused';
      return info(s);
    },
    async resumeSandbox(id) {
      calls.push(['resumeSandbox', id]);
      const s = get(id);
      need(s, ['paused'], 'resume');
      s.status = 'running';
      return info(s);
    },
    async deleteSandbox(id) {
      calls.push(['deleteSandbox', id]);
      const s = sandboxes.get(id);
      if (!s) return false;
      need(s, ['stopped', 'failed', 'exited'], 'delete');
      sandboxes.delete(id);
      return true;
    },
    async run(id, argv, opts = {}) {
      calls.push(['run', id, [...argv], structuredClone(opts)]);
      const s = get(id);
      need(s, ['running'], 'run a process in');
      const done = onRun({ sandbox: info(s), argv: [...argv], opts });
      const enc = new TextEncoder();
      return {
        output: (async function* () {
          const r = await done;
          if (r.stdout) yield { stream: 'stdout', data: enc.encode(r.stdout) };
          if (r.stderr) yield { stream: 'stderr', data: enc.encode(r.stderr) };
        })(),
        wait: async () => {
          const r = await done;
          return { status: (r.exitCode ?? 0) === 0 ? 'completed' : 'failed', exitCode: r.exitCode ?? 0 };
        },
        kill: async () => {},
      };
    },
    async openTerminal(id, argv, opts = {}) {
      calls.push(['openTerminal', id, [...argv], structuredClone(opts)]);
      const s = get(id);
      need(s, ['running'], 'open a terminal in');
      const queue = [];
      let wakeReader = () => {};
      let code = null;
      let input = () => {};
      const enc = new TextEncoder();
      let finished;
      const over = new Promise((r) => { finished = r; });
      const exit = (c) => { if (code === null) { code = c; wakeReader(); finished(); } };
      onTerminal({ sandbox: info(s), argv: [...argv], opts, exit, onInput: (fn) => { input = fn; },
        print: (text) => { if (code === null) { queue.push(enc.encode(text)); wakeReader(); } } });
      return {
        output: (async function* () {
          for (;;) {
            while (queue.length) yield { stream: 'stdout', data: queue.shift() };
            if (code !== null) return;
            await new Promise((r) => { wakeReader = r; });
          }
        })(),
        write: async (text) => { if (code !== null) throw new Error('Process has exited'); input(text); },
        resize: async (size) => { calls.push(['resize', id, size]); },
        wait: async () => { await over; return { status: code === 0 ? 'completed' : 'failed', exitCode: code }; },
        kill: async () => exit(137),
      };
    },
    async updateNetwork(id, network) {
      calls.push(['updateNetwork', id]);
      const s = get(id);
      need(s, ['running'], 'change the network of');
      s.spec.network = structuredClone(network);
    },
    async getNetwork(id) {
      calls.push(['getNetwork', id]);
      const s = get(id);
      need(s, ['running'], 'read the network of');
      const seen = structuredClone(s.spec.network ?? null);
      if (s.spec.mounts?.length && seen?.egress?.allow) seen.egress.allow.push(...DISK_HOSTS); // as Archil does by itself
      return seen;
    },
    async buildImage({ dockerfile, contextDir }) {
      calls.push(['buildImage', { contextDir }]);
      if (!dockerfile?.includes('FROM ')) throw err(400, 'bad_dockerfile', 'Dockerfile has no FROM');
      const imageId = randomBytes(32).toString('hex');
      images.set(imageId, { dockerfile, contextDir });
      return { imageId, status: 'ready', failureReason: null };
    },
    /** Test helper: a sandbox's spec as created (to check network policy, sizes...). */
    specOf: (id) => structuredClone(get(id).spec),
    /** Test helper: what a timeout or maintenance would do. */
    forceStatus: (id, status) => { get(id).status = status; },
  };
  return api;
}
