/**
 * A bot's picture, the part the web process sees. Making it (reading, decoding, resizing, encoding: see avatar-core.js) is the
 * one costly thing a signed-in person can ask for, so it never runs here: each picture gets its own worker thread with a memory
 * limit and a time limit, and is stopped when either runs out. At most RUNNING at once and WAITING behind them; more than that
 * is refused ('no_room') at once, so a flood of uploads can't pile up or keep the web process from answering.
 */
import { Worker } from 'node:worker_threads';
import { AVATAR_BYTES, AVATAR_SIDE, ImageRefused } from './avatar-core.js';

export { AVATAR_BYTES, AVATAR_SIDE, ImageRefused };

export const RUNNING = 2;
export const WAITING = 3;
export const TIME_MS = 5000;
const MEMORY_MB = 256;

let running = 0;
const waiting = [];

function work(bytes, timeMs) {
  return new Promise((resolve, reject) => {
    let done = false;
    const worker = new Worker(new URL('./avatar-worker.js', import.meta.url), {
      workerData: bytes, resourceLimits: { maxOldGenerationSizeMb: MEMORY_MB, maxYoungGenerationSizeMb: 32, stackSizeMb: 2 },
    });
    const finish = (fn, value) => { if (done) return; done = true; clearTimeout(timer); worker.terminate().catch(() => {}); fn(value); };
    const timer = setTimeout(() => finish(reject, new ImageRefused('image_too_big')), timeMs);
    worker.once('message', (m) => (m.png ? finish(resolve, Buffer.from(m.png)) : finish(reject, new ImageRefused(m.code))));
    worker.once('error', () => finish(reject, new ImageRefused('image_too_big'))); // out of memory, or a crash
    worker.once('exit', () => finish(reject, new ImageRefused('bad_image')));
  });
}

/**
 * @param {Buffer} bytes  the uploaded file
 * @returns {Promise<Buffer>} a 512x512 PNG. Rejects with ImageRefused, or with code 'no_room' when too many are being made.
 */
export function processAvatar(bytes, { timeMs = TIME_MS } = {}) {
  if (!Buffer.isBuffer(bytes) || !bytes.length) return Promise.reject(new ImageRefused('bad_image'));
  if (bytes.length > AVATAR_BYTES) return Promise.reject(new ImageRefused('image_too_big'));
  if (running >= RUNNING && waiting.length >= WAITING) return Promise.reject(new ImageRefused('no_room'));
  return new Promise((resolve, reject) => {
    const go = () => {
      running += 1;
      work(bytes, timeMs).then(resolve, reject).finally(() => { running -= 1; waiting.shift()?.(); });
    };
    if (running < RUNNING) go(); else waiting.push(go);
  });
}
