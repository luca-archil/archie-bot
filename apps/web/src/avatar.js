/**
 * A bot's picture, the part the web process sees. Making it (reading, decoding, resizing, encoding: see avatar-core.js) is the
 * one costly thing a signed-in person can ask for, so it never runs here: each picture gets its own worker thread with a memory
 * limit and a time limit, and is stopped when either runs out. A slot is kept until the worker has really exited, not only until it
 * was told to stop, so stopped workers can't pile up. At most RUNNING at once and WAITING behind them; more than that
 * is refused ('no_room') at once, so a flood of uploads can't pile up or keep the web process from answering.
 */
import { readFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { AVATAR_BYTES, AVATAR_SIDE, ImageRefused } from './avatar-core.js';

export { AVATAR_BYTES, AVATAR_SIDE, ImageRefused };

export const RUNNING = 1;
export const WAITING = 4;
export const TIME_MS = 5000;
// Heap only: the pixel buffers live outside it, and are bounded by PIXELS_MAX instead (8 million pixels is 32 MB as RGBA, and a decode holds
// at most about four copies), so one decode needs under about 250 MB (measured at most 237 MiB of process memory at the largest size). Only ONE runs at a time, so the whole picture budget is about 250 MB: on a 2 GiB service that leaves the rest for the web process and the other apps in the container.
const MEMORY_MB = 128;

/**
 * Whether a decode may start. The web process shares its memory with the gateway and the worker, so what all of them use counts,
 * not this process's alone. The limit and the use come from one of two places, never a mix:
 *  1. the container's own files (cgroup v2 memory.max and memory.current, at the root and at every level down to this process's own
 *     cgroup, or v1 limit_in_bytes and usage_in_bytes). Of several limits, the one that leaves the least room counts. A limit
 *     that can't be read, or has no use beside it, is closed, and never falls through to 2;
 *  2. the machine itself (machineBudget), only where no limit exists to be read and the operator has named the machine's size.
 * AVATAR_MEMORY_MB, and a limit Node reports, can only make the limit smaller. A decode (DECODE_MB, budgeted) starts only if the use
 * plus it stays under 70% of the limit. This is asked right before each picture is made, for one that waited too.
 * If the limit or the use can't be read, no picture is taken (fails closed): a guess is never put in place of a reading.
 * AVATAR_CGROUP_DIR points at another place for these files (the tests use it); it is not set in production.
 */
export const DECODE_MB = 300;
const MB = 1048576;
const ROOM = 0.7;
const CLOSED = { cap: null, used: null };
const NO_LIMIT = 2 ** 50; // v1 and Node say "no limit" with a huge number
const number = (text) => { const n = Number(String(text).trim()); return Number.isFinite(n) && n > 0 && n < NO_LIMIT ? n : null; };

/** The cgroup v2 directories from the root down to this process's own; just the root when its place can't be told. */
function levels(own) {
  const at = own?.split('\n').find((l) => l.startsWith('0::'))?.slice(3).trim();
  if (!at || !/^\/[\w./@:-]*$/.test(at)) return [''];
  const parts = at.split('/').filter(Boolean);
  if (parts.includes('..')) return [''];
  return ['', ...parts.map((_, i) => `/${parts.slice(0, i + 1).join('/')}`)];
}

/**
 * The machine's own memory as the limit, for a service that is a machine to itself (an Archil service: no cgroup limit, about 8 GB).
 * MemTotal less MemAvailable is what everything on it uses. All of this must hold, or it stays closed:
 *  - ARCHIE_MACHINE_MB names the machine's size (never defaulted), and MemTotal is 95 to 100% of it (the kernel keeps a little). The
 *    measured total is the limit, never the setting. Set it only for a service known to have a machine of its own: the numbers of a
 *    shared one would look the same;
 *  - this process sits in the machine's real root cgroup: its place is "/" and the memory controller is listed there. Only the real root
 *    has the controller without a memory.max, so no limit is hidden from us;
 *  - Node reports no limit either.
 */
function machineBudget(env, get, own, dir, node) {
  const size = /^[1-9]\d{0,7}$/.test(env.ARCHIE_MACHINE_MB ?? '') ? Number(env.ARCHIE_MACHINE_MB) * MB : null;
  if (!size || own?.trim() !== '0::/' || !(node === 0 || node >= NO_LIMIT)) return CLOSED;
  if (!get(`${dir}/cgroup.controllers`).text?.trim().split(/\s+/).includes('memory')) return CLOSED;
  const info = get('/proc/meminfo').text ?? ''; // read once, so both numbers are of the same moment
  const field = (name) => { const all = [...info.matchAll(new RegExp(`^${name}:\\s+(\\d+) kB$`, 'gm'))]; return all.length === 1 ? Number(all[0][1]) * 1024 : null; };
  const [total, available] = [field('MemTotal'), field('MemAvailable')];
  if (!total || available === null || available >= total || total > size || total < size * 0.95) return CLOSED;
  return { cap: total, used: total - available };
}

export function memoryBudget(env = process.env, read = (f) => readFileSync(f, 'utf8'), nodeLimit = () => process.constrainedMemory?.()) {
  // absent: there is no such file. Any other failure is not the same as "no limit".
  const get = (f) => { try { return { text: String(read(f)) }; } catch (error) { return { absent: error?.code === 'ENOENT' }; } };
  const dir = env.AVATAR_CGROUP_DIR || '/sys/fs/cgroup';
  const own = get('/proc/self/cgroup').text;
  const pairs = [...levels(own).map((at) => [`${dir}${at}/memory.max`, `${dir}${at}/memory.current`]), [`${dir}/memory/memory.limit_in_bytes`, `${dir}/memory/memory.usage_in_bytes`]];
  let node;
  try { node = nodeLimit(); } catch { /* not known */ }
  const set = number(env.AVATAR_MEMORY_MB);
  const lower = Math.min(number(node) ?? Infinity, set ? set * MB : Infinity); // may tighten, never replaces a reading
  let found = null;
  let nothing = true; // not one of the files is there
  for (const [limit, use] of pairs.map((pair) => pair.map(get))) {
    if (!limit.absent || !use.absent) nothing = false;
    if (limit.absent) continue;
    const [bytes, used] = [number(limit.text), number(use.text)];
    if (!bytes && (limit.text?.trim() === 'max' || Number(limit.text) >= NO_LIMIT)) continue; // says it has no limit
    if (!bytes || !used) return CLOSED; // a limit that can't be read, or one without its use, could be the lowest
    const cap = Math.min(bytes, lower);
    if (!found || cap * ROOM - used < found.cap * ROOM - found.used) found = { cap, used };
  }
  if (found) return found;
  const machine = nothing ? machineBudget(env, get, own, dir, node) : CLOSED;
  return machine.cap ? { cap: Math.min(machine.cap, lower), used: machine.used } : CLOSED;
}
export function memoryRoom(budget = memoryBudget(), rss = process.memoryUsage().rss) {
  if (!budget.cap || !budget.used) return false;
  return Math.max(budget.used, rss) + DECODE_MB * MB <= budget.cap * ROOM;
}

let running = 0;
const waiting = [];

function work(bytes, timeMs) {
  return new Promise((resolve, reject) => {
    let done = false;
    const worker = new Worker(new URL('./avatar-worker.js', import.meta.url), {
      workerData: bytes, resourceLimits: { maxOldGenerationSizeMb: MEMORY_MB, maxYoungGenerationSizeMb: 32, stackSizeMb: 2 },
    });
    let answer = new ImageRefused('bad_image'); // what to say when the worker ends: set by a message, an error or the clock
    let ok = null;
    const timer = setTimeout(() => { answer = new ImageRefused('image_too_big'); worker.terminate().catch(() => {}); }, timeMs);
    worker.once('message', (m) => { if (m.png) ok = Buffer.from(m.png); else answer = new ImageRefused(m.code); });
    worker.once('error', () => { answer = new ImageRefused('image_too_big'); }); // out of memory, or a crash
    // The slot is given back only here, when the thread and its memory are gone.
    worker.once('exit', () => { clearTimeout(timer); if (done) return; done = true; if (ok) resolve(ok); else reject(answer); });
  });
}

/**
 * @param {Buffer} bytes  the uploaded file
 * @returns {Promise<Buffer>} a 512x512 PNG. Rejects with ImageRefused, or with code 'no_room' when too many are being made.
 */
export function processAvatar(bytes, { timeMs = TIME_MS, room = () => memoryRoom() } = {}) {
  if (!Buffer.isBuffer(bytes) || !bytes.length) return Promise.reject(new ImageRefused('bad_image'));
  if (bytes.length > AVATAR_BYTES) return Promise.reject(new ImageRefused('image_too_big'));
  if (running >= RUNNING && waiting.length >= WAITING) return Promise.reject(new ImageRefused('no_room'));
  return new Promise((resolve, reject) => {
    const go = () => {
      if (!room()) { reject(new ImageRefused('no_room')); waiting.shift()?.(); return; } // not enough memory left for a decode: turned away, not tried
      running += 1;
      work(bytes, timeMs).then(resolve, reject).finally(() => { running -= 1; waiting.shift()?.(); });
    };
    if (running < RUNNING) go(); else waiting.push(go);
  });
}
