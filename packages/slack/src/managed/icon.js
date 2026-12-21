// Turns an uploaded avatar into one safe 512x512 PNG. Untrusted bytes: the format comes from the magic
// bytes, sizes are read from the header before anything is decoded, and the decode runs in a worker
// thread with a memory cap, a timeout and at most two jobs at once.
import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';

export const ICON_SIZE = 512;
export const MAX_BYTES = 2 * 1024 * 1024;
/** Also bounds the decoded RGBA (36 MB at 8 bits), however small the file. */
export const MAX_PIXELS = 9_000_000;
/** A PNG's pixel data once inflated, whatever its depth: two jobs at once must fit beside the service. */
export const MAX_INFLATED = 40 * 1024 * 1024;
export const MAX_SIDE = 8192;
export const MAX_JOBS = 2;
export const TIMEOUT_MS = 10_000;

const WORKER = new URL('./icon-worker.js', import.meta.url);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let active = 0;

function fail(code, message = code) {
  return Object.assign(new Error(message), { code });
}

/**
 * Width and height from a PNG, walking every chunk up to IEND: exactly one IHDR, first (a second one would change the
 * size after these limits were checked), and no animation. The worker bounds the inflated size by these.
 */
function pngHeader(b) {
  if (b.length < 33 || b.readUInt32BE(8) !== 13 || b.toString('latin1', 12, 16) !== 'IHDR') throw fail('icon_decode_failed', 'bad PNG header');
  const out = { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  const [depth, color, compression, filter, interlace] = b.subarray(24, 29);
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[color];
  const depths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] }[color];
  if (!depths?.includes(depth) || compression !== 0 || filter !== 0 || interlace > 1) throw fail('icon_decode_failed', 'bad PNG header');
  out.inflated = Math.ceil((out.width * out.height * channels * depth) / 8) + 4 * out.height + 64;
  for (let at = 8; ;) {
    if (at + 12 > b.length) throw fail('icon_decode_failed', 'truncated PNG');
    const len = b.readUInt32BE(at);
    const type = b.toString('latin1', at + 4, at + 8);
    if (at + 12 + len > b.length) throw fail('icon_decode_failed', 'truncated PNG');
    if (type === 'acTL') throw fail('icon_bad_format', 'animated PNG');
    if (type === 'IHDR' && at !== 8) throw fail('icon_decode_failed', 'second PNG header');
    if (type === 'IEND') return out;
    at += 12 + len;
  }
}

/** Width and height from the first start-of-frame marker of a JPEG. */
function jpegHeader(b) {
  for (let at = 2; at + 9 <= b.length;) {
    if (b[at] !== 0xff) throw fail('icon_decode_failed', 'bad JPEG marker');
    const m = b[at + 1];
    if (m === 0xff) { at += 1; continue; }
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { height: b.readUInt16BE(at + 5), width: b.readUInt16BE(at + 7) };
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { at += 2; continue; }
    at += 2 + b.readUInt16BE(at + 2);
  }
  throw fail('icon_decode_failed', 'no JPEG frame header');
}

function inspect(bytes) {
  if (!(bytes instanceof Uint8Array)) throw fail('icon_bad_format', 'not bytes');
  if (bytes.length > MAX_BYTES) throw fail('icon_too_large');
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
  let kind;
  let head;
  if (b.length >= 8 && b.subarray(0, 8).equals(PNG_MAGIC)) { kind = 'png'; head = pngHeader(b); }
  else if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) { kind = 'jpeg'; head = jpegHeader(b); }
  else throw fail('icon_bad_format');
  const { width, height, inflated = 0 } = head;
  if (!width || !height) throw fail('icon_decode_failed', 'empty image');
  if (width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_PIXELS) throw fail('icon_too_many_pixels');
  if (inflated > MAX_INFLATED) throw fail('icon_too_many_pixels');
  return { kind, inflated };
}

function runWorker(kind, bytes, inflated, signal) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER, {
      workerData: { kind, inflated, bytes: Uint8Array.from(bytes) },
      resourceLimits: { maxOldGenerationSizeMb: 192, maxYoungGenerationSizeMb: 32 },
    });
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      // settle only once the thread is gone, so its job slot is not free while its memory is still held
      worker.terminate().finally(() => fn(value));
    };
    const timer = setTimeout(() => finish(reject, fail('icon_decode_failed', 'timed out')), TIMEOUT_MS);
    const onAbort = () => finish(reject, fail('icon_decode_failed', 'aborted'));
    signal?.addEventListener('abort', onAbort, { once: true });
    worker.once('message', (m) => (m.png ? finish(resolve, Buffer.from(m.png)) : finish(reject, fail('icon_decode_failed', 'decode failed'))));
    worker.once('error', () => finish(reject, fail('icon_decode_failed', 'decode failed')));
    worker.once('exit', () => finish(reject, fail('icon_decode_failed', 'decode failed')));
  });
}

/**
 * @param {Uint8Array} bytes PNG or JPEG, at most 2 MiB
 * @returns {Promise<{png: Buffer, digest: string, width: 512, height: 512}>}
 */
export async function prepareIcon(bytes, { signal } = {}) {
  const { kind, inflated } = inspect(bytes); // throws before anything is decoded
  if (signal?.aborted) throw fail('icon_decode_failed', 'aborted');
  if (active >= MAX_JOBS) throw fail('icon_busy');
  active++;
  try {
    const png = await runWorker(kind, bytes, inflated, signal);
    return { png, digest: createHash('sha256').update(png).digest('hex'), width: ICON_SIZE, height: ICON_SIZE };
  } finally {
    active--;
  }
}
