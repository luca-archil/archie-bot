import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { crc32, deflateSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { load } from './support.js';

const { skip, mod: { prepareIcon } } = await load('icon');
const require = createRequire(import.meta.url);

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}
/** An 8-bit RGBA PNG, with any extra chunks before the picture data; `paint(x, y)` gives a pixel's [r, g, b]. */
function png(width, height, extra = [], head = { width, height }, paint = null) {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(head.width, 0); ihdr.writeUInt32BE(head.height, 4); ihdr[8] = 8; ihdr[9] = 6;
  const pixels = Buffer.alloc((width * 4 + 1) * height, 200);
  for (let y = 0; y < height; y++) {
    pixels[y * (width * 4 + 1)] = 0;
    if (paint) for (let x = 0; x < width; x++) pixels.set([...paint(x, y), 255], y * (width * 4 + 1) + 1 + x * 4);
  }
  return Buffer.concat([SIGNATURE, chunk('IHDR', ihdr), ...extra, chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}
const chunks = (buf) => { const names = []; for (let at = 8; at < buf.length; at += 12 + buf.readUInt32BE(at)) names.push(buf.toString('latin1', at + 4, at + 8)); return names; };
const code = (bytes, want) => assert.rejects(prepareIcon(bytes), (e) => { assert.equal(e.code, want); return true; });

const RED = [220, 20, 20], GREEN = [20, 200, 20], BLUE = [20, 20, 220], WHITE = [240, 240, 240];
const sha = (b) => createHash('sha256').update(b).digest('hex');
/** The colour of the output at x, y is near `want` (JPEG is not exact). */
function near(out, x, y, want) {
  const { data, width, height } = require('pngjs').PNG.sync.read(out.png);
  assert.deepEqual([width, height], [512, 512]);
  assert.ok(x >= 0 && x < width && y >= 0 && y < height, `no pixel at ${x},${y}`); // a sample off the canvas would pass the colour test
  const got = [...data.subarray((y * width + x) * 4, (y * width + x) * 4 + 3)];
  assert.equal(got.length, 3);
  assert.ok(got.every((v, i) => Math.abs(v - want[i]) < 40), `at ${x},${y}: ${got}, not ${want}`);
}

describe('slack managed: icon re-encode', { skip }, () => {
  test('the digest is of the very bytes to be published, the same every time, and another picture has another', async () => {
    const red = png(64, 64, [], undefined, () => RED);
    const [a, again, b] = [await prepareIcon(red), await prepareIcon(red), await prepareIcon(png(64, 64, [], undefined, () => BLUE))];
    assert.equal(a.digest, sha(a.png)); assert.equal(b.digest, sha(b.png));
    assert.deepEqual(again.png, a.png); assert.equal(again.digest, a.digest);
    assert.notEqual(b.digest, a.digest);
  });
  test('the middle square is what is kept, the right way up', async () => {
    const wide = await prepareIcon(png(300, 100, [], undefined, (x) => (x < 100 ? RED : x < 200 ? GREEN : BLUE)));
    const tall = await prepareIcon(png(100, 300, [], undefined, (x, y) => (y < 100 ? RED : y < 200 ? GREEN : BLUE)));
    for (const out of [wide, tall]) for (const [x, y] of [[20, 20], [256, 256], [490, 490]]) near(out, x, y, GREEN);
    const corners = await prepareIcon(png(100, 100, [], undefined, (x, y) => (y < 50 ? (x < 50 ? RED : GREEN) : (x < 50 ? BLUE : WHITE))));
    near(corners, 100, 100, RED); near(corners, 400, 100, GREEN); near(corners, 100, 400, BLUE); near(corners, 400, 400, WHITE);
    const data = Buffer.alloc(160 * 80 * 4, 255);
    for (let y = 0; y < 80; y++) for (let x = 0; x < 160; x++) data.set(x >= 40 && x < 120 ? GREEN : RED, (y * 160 + x) * 4);
    const photo = await prepareIcon(require('jpeg-js').encode({ width: 160, height: 80, data }, 95).data);
    for (const x of [20, 256, 490]) near(photo, x, 256, GREEN);
  });
  test('the event loop keeps running while a picture is decoded', async () => {
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 1);
    try { await prepareIcon(png(2000, 2000)); } finally { clearInterval(timer); }
    assert.ok(ticks >= 3, `the timer ran ${ticks} times`);
  });
  test('any accepted picture comes out 512 by 512 with nothing but the picture in it', async () => {
    const secret = 'SENTINEL-gps-51.5';
    const extra = [chunk('tEXt', Buffer.from(`Comment\0${secret}`)), chunk('eXIf', Buffer.from(secret))];
    for (const bytes of [png(100, 40, extra), png(1, 1), png(700, 900)]) {
      const out = await prepareIcon(bytes);
      assert.equal(out.png.readUInt32BE(16), 512); assert.equal(out.png.readUInt32BE(20), 512);
      for (const name of chunks(out.png)) assert.ok(['IHDR', 'IDAT', 'IEND'].includes(name), name);
      assert.ok(!out.png.includes(secret));
      assert.match(out.digest, /^[0-9a-f]{64}$/);
    }
  });
  test('bytes hidden after the end of the picture do not survive', async () => {
    const out = await prepareIcon(Buffer.concat([png(64, 64), Buffer.from('SENTINEL-trailer')]))
      .catch((e) => { assert.equal(e.code, 'icon_decode_failed'); return null; });
    if (out) assert.ok(!out.png.includes('SENTINEL-trailer'));
  });
  test('a JPEG is taken and its comment dropped', async () => {
    const jpeg = require('jpeg-js').encode({ width: 80, height: 60, data: Buffer.alloc(80 * 60 * 4, 128), comments: ['SENTINEL-jpeg'] }, 90).data;
    const out = await prepareIcon(jpeg);
    assert.deepEqual(out.png.subarray(0, 8), SIGNATURE);
    assert.ok(!out.png.includes('SENTINEL-jpeg'));
  });
  test('the header is checked before anything is decoded', async () => {
    await code(png(1, 1, [], { width: 20000, height: 20000 }), 'icon_too_many_pixels');
    await code(png(1, 1, [], { width: 8193, height: 1 }), 'icon_too_many_pixels');
    await code(png(1, 1, [], { width: 5000, height: 5000 }), 'icon_too_many_pixels');
    await code(Buffer.concat([png(8, 8), Buffer.alloc(2 * 1024 * 1024)]), 'icon_too_large');
  });
  test('only PNG and JPEG, whole and still', async () => {
    await code(Buffer.from('GIF89a\x01\x00\x01\x00'), 'icon_bad_format');
    await code(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'icon_bad_format');
    await code(Buffer.alloc(0), 'icon_bad_format');
    await code(png(8, 8, [chunk('acTL', Buffer.alloc(8))]), 'icon_bad_format');
    await assert.rejects(prepareIcon(png(64, 64).subarray(0, 50)), (e) => typeof e.code === 'string');
  });
  test('a PNG whose data is larger than its header says is not expanded without bound', async () => {
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 6;
    const bomb = Buffer.concat([SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.alloc(300 * 1024 * 1024))), chunk('IEND', Buffer.alloc(0))]);
    const before = process.resourceUsage().maxRSS;
    await assert.rejects(prepareIcon(bomb), (e) => typeof e.code === 'string');
    // A rough guard only: maxRSS is the whole process's high-water mark, so growth under an earlier peak is not seen.
    assert.ok(process.resourceUsage().maxRSS - before < 250 * 1024, 'memory stayed bounded (KiB)');
  });
  test('a third job at once is turned away, and the next one works', async () => {
    const big = png(2000, 2000);
    const results = await Promise.allSettled([prepareIcon(big), prepareIcon(big), prepareIcon(big)]);
    assert.deepEqual(results.map((r) => r.status === 'fulfilled' || r.reason.code), [true, true, 'icon_busy']);
    assert.ok(await prepareIcon(png(8, 8)));
  });
});
