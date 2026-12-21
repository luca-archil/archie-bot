import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';
import { PNG } from 'pngjs';
import jpeg from 'jpeg-js';
import { prepareIcon } from '../src/managed/icon.js';

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function makePng(w, h, paint = (x, y) => [x % 256, y % 256, 128, 255]) {
  const p = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) p.data.set(paint(x, y), (y * w + x) * 4);
  return PNG.sync.write(p);
}
const makeJpeg = (w, h) => {
  const data = Buffer.alloc(w * h * 4, 255);
  for (let i = 0; i < w * h; i++) { data[i * 4] = (i % w) % 256; data[i * 4 + 1] = 40; data[i * 4 + 2] = 200; }
  return Buffer.from(jpeg.encode({ width: w, height: h, data }, 80).data);
};
const chunk = (type, body) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])));
  return Buffer.concat([head, body, crc]);
};
const chunks = (png) => {
  const out = [];
  for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at)) out.push(png.toString('latin1', at + 4, at + 8));
  return out;
};
/** Insert a chunk right after IHDR. */
const withChunk = (png, type, body) => Buffer.concat([png.subarray(0, 33), chunk(type, body), png.subarray(33)]);
const refuses = (bytes, code) => assert.rejects(prepareIcon(bytes), (e) => e.code === code && e instanceof Error);

test('icon: PNG in, 512x512 PNG with only IHDR, IDAT, IEND out', async () => {
  const r = await prepareIcon(makePng(300, 300));
  assert.equal(r.width, 512);
  assert.equal(r.height, 512);
  const back = PNG.sync.read(r.png);
  assert.equal(back.width, 512);
  assert.equal(back.height, 512);
  assert.deepEqual([...new Set(chunks(r.png))].sort(), ['IDAT', 'IEND', 'IHDR']);
  assert.match(r.digest, /^[0-9a-f]{64}$/);
});

test('icon: JPEG in, same shape out; non-square is cropped to the center', async () => {
  const j = await prepareIcon(makeJpeg(640, 480));
  assert.equal(PNG.sync.read(j.png).width, 512);
  // Left half red, right half blue, wide: the centered square keeps the middle 400 columns, so the left edge is red-ish and the right edge is blue-ish.
  const wide = makePng(800, 400, (x) => (x < 400 ? [255, 0, 0, 255] : [0, 0, 255, 255]));
  const out = PNG.sync.read((await prepareIcon(wide)).png);
  assert.deepEqual([...out.data.subarray(0, 4)], [255, 0, 0, 255]);
  assert.deepEqual([...out.data.subarray((511) * 4, 512 * 4)], [0, 0, 255, 255]);
  const tall = PNG.sync.read((await prepareIcon(makePng(100, 300, (x, y) => (y < 150 ? [0, 255, 0, 255] : [0, 0, 0, 255])))).png);
  assert.equal(tall.data[1], 255);
  assert.equal(tall.data[(511 * 512) * 4 + 1], 0);
});

test('icon: alpha is kept; the same input gives the same digest, a different one a different digest', async () => {
  const a = makePng(64, 64, (x) => [10, 20, 30, x < 32 ? 0 : 255]);
  const r1 = await prepareIcon(a);
  const r2 = await prepareIcon(Uint8Array.from(a));
  assert.equal(r1.digest, r2.digest);
  assert.deepEqual(r1.png, r2.png);
  assert.equal(PNG.sync.read(r1.png).data[3], 0);
  assert.equal(PNG.sync.read(r1.png).data[511 * 4 + 3], 255);
  const other = await prepareIcon(makePng(64, 64, () => [200, 0, 0, 255]));
  assert.notEqual(other.digest, r1.digest);
});

test('icon: metadata in the input does not reach the output', async () => {
  const text = chunk('tEXt', Buffer.from('Author\0secret-person'));
  const exif = chunk('eXIf', Buffer.from('MM\0*SECRETEXIF'));
  const src = Buffer.concat([withChunk(makePng(40, 40), 'tEXt', text.subarray(8, -4)), Buffer.alloc(0)]);
  const dirty = withChunk(withChunk(src, 'eXIf', exif.subarray(8, -4)), 'iTXt', Buffer.from('k\0\0\0\0\0v'));
  assert.ok(chunks(dirty).includes('tEXt') && chunks(dirty).includes('eXIf'));
  const r = await prepareIcon(dirty);
  assert.equal(r.png.includes('secret-person'), false);
  assert.equal(r.png.includes('SECRETEXIF'), false);
  assert.deepEqual([...new Set(chunks(r.png))].sort(), ['IDAT', 'IEND', 'IHDR']);
});

test('icon: refused inputs', async () => {
  await refuses(Buffer.alloc(2 * 1024 * 1024 + 1, 0x89), 'icon_too_large');
  await refuses(Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;'), 'icon_bad_format');
  await refuses(Buffer.from('not an image at all'), 'icon_bad_format');
  await refuses(new Uint8Array(0), 'icon_bad_format');
  await refuses('a string', 'icon_bad_format');
  const good = makePng(50, 50);
  await refuses(good.subarray(0, good.length - 30), 'icon_decode_failed');
  await refuses(good.subarray(0, 20), 'icon_decode_failed');
  const jp = makeJpeg(60, 60);
  await refuses(jp.subarray(0, 40), 'icon_decode_failed');
  await refuses(jp.subarray(0, jp.length - 200), 'icon_decode_failed');
  // Animated: an acTL chunk before the image data.
  await refuses(withChunk(good, 'acTL', Buffer.from([0, 0, 0, 2, 0, 0, 0, 0])), 'icon_bad_format');
});

test('icon: huge declared sizes are refused from the header, before any decode', async () => {
  const head = (w, h) => {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr.set([8, 6, 0, 0, 0], 8);
    return Buffer.concat([SIG, chunk('IHDR', ihdr), chunk('IEND', Buffer.alloc(0))]);
  };
  const before = process.memoryUsage().arrayBuffers;
  await refuses(head(20000, 20000), 'icon_too_many_pixels');
  await refuses(head(8193, 10), 'icon_too_many_pixels');
  await refuses(head(4001, 4000), 'icon_too_many_pixels');
  await refuses(head(0xffffffff, 0xffffffff), 'icon_too_many_pixels');
  assert.ok(process.memoryUsage().arrayBuffers - before < 50 * 1024 * 1024);
  // A JPEG header claiming 20000x20000.
  const sof = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0x4e, 0x20, 0x4e, 0x20, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  await refuses(sof, 'icon_too_many_pixels');
  // The limit itself is fine.
  await prepareIcon(makePng(4000, 4));
});

test('icon: at most two jobs at once, the third is told it is busy; slots free up afterwards', async () => {
  const png = makePng(1500, 1500);
  const jobs = [prepareIcon(png), prepareIcon(png), prepareIcon(png)];
  const results = await Promise.allSettled(jobs);
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].status, 'fulfilled');
  assert.equal(results[2].status, 'rejected');
  assert.equal(results[2].reason.code, 'icon_busy');
  await prepareIcon(makePng(20, 20));
  await refuses(Buffer.from('GIF89a'), 'icon_bad_format'); // refused inputs never hold a slot
});

test('icon: the event loop keeps running during a decode', async () => {
  const png = makePng(3000, 3000, (x, y) => [(x >> 4) % 256, (y >> 4) % 256, 90, 255]);
  assert.ok(png.length < 2 * 1024 * 1024, `fixture ${png.length} bytes`);
  let ticks = 0;
  const timer = setInterval(() => ticks++, 5);
  const started = Date.now();
  await prepareIcon(png);
  clearInterval(timer);
  const took = Date.now() - started;
  assert.ok(took < 8000, `took ${took} ms`);
  assert.ok(ticks >= Math.min(5, Math.floor(took / 20)), `only ${ticks} ticks in ${took} ms`);
});

test('icon: an aborted job is refused and frees its slot', async () => {
  const ac = new AbortController();
  const p = prepareIcon(makePng(1200, 1200), { signal: ac.signal });
  ac.abort();
  await assert.rejects(p, (e) => e.code === 'icon_decode_failed');
  await assert.rejects(prepareIcon(makePng(20, 20), { signal: ac.signal }), (e) => e.code === 'icon_decode_failed');
  await prepareIcon(makePng(20, 20));
});

test('a second PNG header and an interlaced image that inflates past its size are refused', async () => {
  const { deflateSync } = await import('node:zlib');
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length); head.write(type, 4, 'latin1');
    return Buffer.concat([head, data, Buffer.alloc(4)]); // the parsers here do not get as far as the checksum
  };
  const header = (width, height, interlace) => {
    const d = Buffer.alloc(13);
    d.writeUInt32BE(width); d.writeUInt32BE(height, 4); d[8] = 8; d[9] = 6; d[12] = interlace;
    return chunk('IHDR', d);
  };
  const png = (...chunks) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ...chunks, chunk('IEND', Buffer.alloc(0))]);
  await refuses(png(header(8, 8, 0), header(20000, 20000, 1), chunk('IDAT', deflateSync(Buffer.alloc(64)))), 'icon_decode_failed');
  await refuses(png(header(8, 8, 1), chunk('IDAT', deflateSync(Buffer.alloc(8_000_000)))), 'icon_decode_failed');
});

test('a PNG header no decoder supports, or too much pixel data, is refused before decoding', async () => {
  const png = (width, height, depth, color, interlace = 0) => {
    const ihdr = Buffer.alloc(25);
    ihdr.writeUInt32BE(13); ihdr.write('IHDR', 4, 'latin1'); ihdr.writeUInt32BE(width, 8); ihdr.writeUInt32BE(height, 12);
    ihdr[16] = depth; ihdr[17] = color; ihdr[20] = interlace;
    const end = Buffer.alloc(12); end.write('IEND', 4, 'latin1');
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr, end]);
  };
  for (const [depth, color, interlace] of [[255, 6, 0], [3, 0, 0], [4, 2, 0], [16, 3, 0], [8, 5, 0], [8, 6, 2]]) {
    await refuses(png(4000, 4000, depth, color, interlace), 'icon_decode_failed');
  }
  await refuses(png(4000, 4000, 16, 6), 'icon_too_many_pixels');
  await refuses(png(3000, 3000, 16, 2), 'icon_too_many_pixels');
  await refuses(png(3001, 3000, 8, 0), 'icon_too_many_pixels');
});
