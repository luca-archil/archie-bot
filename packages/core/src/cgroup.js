import { readFileSync } from 'node:fs';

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
