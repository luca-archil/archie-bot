// Runs inside prepareIcon's worker thread: decode, crop to a centered square, resize to 512x512, re-encode.
import { parentPort, workerData } from 'node:worker_threads';
import { inflateSync } from 'node:zlib';
import { PNG } from 'pngjs';
import jpeg from 'jpeg-js';

const SIZE = 512;

/** For each of SIZE outputs, the source taps [index, weight]: area average when shrinking, bilinear otherwise. */
function taps(src) {
  const scale = src / SIZE;
  const all = [];
  for (let o = 0; o < SIZE; o++) {
    const t = [];
    if (scale > 1) {
      const from = o * scale;
      const to = from + scale;
      for (let i = Math.floor(from); i < Math.min(src, Math.ceil(to)); i++) t.push([i, Math.min(to, i + 1) - Math.max(from, i)]);
    } else {
      const c = (o + 0.5) * scale - 0.5;
      const i0 = Math.max(0, Math.floor(c));
      const i1 = Math.min(src - 1, i0 + 1);
      const f = Math.min(1, Math.max(0, c - i0));
      t.push([i0, 1 - f], [i1, f]);
    }
    const sum = t.reduce((a, [, w]) => a + w, 0);
    all.push(t.map(([i, w]) => [i, w / sum]));
  }
  return all;
}

/** Center-crop RGBA to a square and resize to SIZE x SIZE, in premultiplied alpha. */
function squareIcon({ width, height, data }) {
  const s = Math.min(width, height);
  const ox = (width - s) >> 1;
  const oy = (height - s) >> 1;
  const t = taps(s);
  const mid = new Float32Array(s * SIZE * 4); // s rows, SIZE columns
  for (let y = 0; y < s; y++) {
    for (let x = 0; x < SIZE; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (const [i, w] of t[x]) {
        const p = ((oy + y) * width + ox + i) * 4;
        const al = data[p + 3] / 255;
        r += data[p] * al * w; g += data[p + 1] * al * w; b += data[p + 2] * al * w; a += al * w;
      }
      const q = (y * SIZE + x) * 4;
      mid[q] = r; mid[q + 1] = g; mid[q + 2] = b; mid[q + 3] = a;
    }
  }
  const out = new PNG({ width: SIZE, height: SIZE, filterType: 4 });
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (const [i, w] of t[y]) {
        const p = (i * SIZE + x) * 4;
        r += mid[p] * w; g += mid[p + 1] * w; b += mid[p + 2] * w; a += mid[p + 3] * w;
      }
      const q = (y * SIZE + x) * 4;
      out.data[q] = a > 0 ? Math.round(r / a) : 0;
      out.data[q + 1] = a > 0 ? Math.round(g / a) : 0;
      out.data[q + 2] = a > 0 ? Math.round(b / a) : 0;
      out.data[q + 3] = Math.round(a * 255);
    }
  }
  return out;
}

/**
 * pngjs inflates an interlaced image without any limit. Inflate it here first, to no more than its header allows
 * (every pass together, with a filter byte and a padding byte per pass row).
 */
function boundPng(b) {
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[b[25]];
  if (!channels) throw new Error('bad color type');
  const width = b.readUInt32BE(16);
  const height = b.readUInt32BE(20);
  const data = [];
  for (let at = 8; at + 12 <= b.length; at += 12 + b.readUInt32BE(at)) {
    const type = b.toString('latin1', at + 4, at + 8);
    if (type === 'IEND') break;
    if (type === 'IDAT') data.push(b.subarray(at + 8, at + 8 + b.readUInt32BE(at)));
  }
  inflateSync(Buffer.concat(data), { maxOutputLength: Math.ceil((width * height * channels * b[24]) / 8) + 4 * height + 64 });
}

try {
  const bytes = Buffer.from(workerData.bytes);
  if (workerData.kind === 'png') boundPng(bytes);
  const image = workerData.kind === 'png'
    ? PNG.sync.read(bytes)
    : jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: 16, maxMemoryUsageInMB: 256 });
  // PNG.sync.write emits IHDR, IDAT and IEND only: no text, profile or EXIF chunks.
  const png = PNG.sync.write(squareIcon(image), { colorType: 6, inputColorType: 6, inputHasAlpha: true });
  const copy = new Uint8Array(png);
  parentPort.postMessage({ png: copy }, [copy.buffer]);
} catch {
  parentPort.postMessage({ png: null });
}
