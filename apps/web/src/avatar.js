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
 * The memory this process may use: the container's own limit when it has one (cgroup v2 or v1), else AVATAR_MEMORY_MB, else a
 * cautious 1 GiB. A picture is taken only when the process's memory now plus ONE decode (DECODE_MB) fits inside 70% of that.
 * This is checked for each decode as it starts, so the budget is enforced, not only estimated.
 */
export const DECODE_MB = 300;
export function memoryCapBytes(env = process.env, read = (f) => readFileSync(f, 'utf8')) {
  const found = [];
  for (const f of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
    try { const n = Number(read(f).trim()); if (Number.isFinite(n) && n > 0 && n < 2 ** 50) found.push(n); } catch { /* no such limit */ }
  }
  const set = Number(env.AVATAR_MEMORY_MB);
  if (set > 0) found.push(set * 1048576);
  return found.length ? Math.min(...found) : 1024 * 1048576;
}
const CAP = memoryCapBytes();
export const memoryRoom = (used = process.memoryUsage().rss, cap = CAP) => used + DECODE_MB * 1048576 <= cap * 0.7;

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
export function processAvatar(bytes, { timeMs = TIME_MS, room = memoryRoom } = {}) {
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
