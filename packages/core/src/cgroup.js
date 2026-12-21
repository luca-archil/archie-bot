import { readFileSync } from 'node:fs';
import os from 'node:os';

const num = (text) => (/^\d+$/.test(text.trim()) ? text.trim() : text.trim() === 'max' ? 'max' : 'unknown');

/**
 * What this process's own cgroup (v2) says about itself, as fields for one startup log line: where it sits, how
 * much memory it uses now and may use, and how many processes it holds. Numbers and a path only; read-only, and any
 * file that is missing says "unknown" instead of failing. `root` is for tests.
 */
export function cgroupFields({ root = '', read = (p) => readFileSync(p, 'utf8') } = {}) {
  const get = (p) => { try { return read(root + p); } catch { return null; } };
  const own = get('/proc/self/cgroup');
  const line = own?.split('\n').find((l) => l.startsWith('0::'));
  const path = line ? line.slice(3).trim() : null;
  // Only a plain path is printed; anything else (odd characters) is not echoed.
  const shown = path && /^[\w./@:-]*$/.test(path) ? path || '/' : 'unknown';
  const dir = path && shown !== 'unknown' ? `/sys/fs/cgroup${path === '/' ? '' : path}` : null;
  const field = (name) => { const t = dir && get(`${dir}/${name}`); return t == null || t === false ? 'unknown' : num(t); };
  return {
    cgroup: shown,
    memory_current: field('memory.current'),
    memory_max: field('memory.max'),
    pids_current: field('pids.current'),
    pids_max: field('pids.max'),
  };
}

const yes = (v) => (v == null || v === false ? 'no' : 'yes');
const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? String(v) : 'unknown');

/**
 * What this process can see of its memory limit, for one startup log line, so the limit can be found without a guess:
 * which cgroup layouts show (v2 line, v1 controller names), whether each limit and usage file can be read (yes or no,
 * never the content), the controllers the v2 root lists, and what Node itself and the kernel report. Names, yes/no and
 * numbers only; read-only; anything unreadable says "unknown" or "no". `root`, `read` and `node` are for tests.
 */
export function memoryView({ root = '', read = (p) => readFileSync(p, 'utf8'), node = {
  limit: () => process.constrainedMemory?.(), available: () => process.availableMemory?.(), total: () => os.totalmem(),
} } = {}) {
  const get = (p) => { try { return read(root + p); } catch { return null; } };
  const lines = (get('/proc/self/cgroup') ?? '').split('\n').filter(Boolean);
  const v2 = lines.find((l) => l.startsWith('0::'));
  const v1 = lines.filter((l) => !l.startsWith('0::')).map((l) => l.split(':')[1] ?? '').filter((n) => /^[a-z_,]+$/.test(n)); // a custom hierarchy (name=...) is left out: its label is not ours to print
  const own = v2 ? v2.slice(3).trim() : null;
  const ownDir = own && /^[\w./@:-]*$/.test(own) ? `/sys/fs/cgroup${own === '/' ? '' : own}` : null;
  const ctl = get('/sys/fs/cgroup/cgroup.controllers');
  const words = ctl == null ? null : ctl.trim().split(/\s+/).filter((w) => /^[a-z_]+$/.test(w));
  const safe = (fn) => { try { return count(Number(fn())); } catch { return 'unknown'; } };
  const meminfo = /MemAvailable:\s+(\d+) kB/.exec(get('/proc/meminfo') ?? '');
  return {
    v2_line: yes(v2 ? 1 : null),
    v1_controllers: v1.length ? v1.join('+') : 'none',
    v2_root_controllers: words ? (words.join('+') || 'none') : 'unknown',
    root_memory_max: yes(get('/sys/fs/cgroup/memory.max')),
    root_memory_current: yes(get('/sys/fs/cgroup/memory.current')),
    own_memory_max: yes(ownDir && get(`${ownDir}/memory.max`)),
    own_memory_current: yes(ownDir && get(`${ownDir}/memory.current`)),
    v1_limit: yes(get('/sys/fs/cgroup/memory/memory.limit_in_bytes')),
    v1_usage: yes(get('/sys/fs/cgroup/memory/memory.usage_in_bytes')),
    node_limit: safe(node.limit),
    node_available: safe(node.available),
    total_memory: safe(node.total),
    meminfo_available_kb: meminfo ? meminfo[1] : 'unknown',
  };
}
