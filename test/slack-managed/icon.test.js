import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { crc32, deflateSync } from 'node:zlib';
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
/** An 8-bit RGBA PNG, with any extra chunks before the picture data. */
function png(width, height, extra = [], head = { width, height }) {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(head.width, 0); ihdr.writeUInt32BE(head.height, 4); ihdr[8] = 8; ihdr[9] = 6;
  const pixels = Buffer.alloc((width * 4 + 1) * height, 200);
  for (let y = 0; y < height; y++) pixels[y * (width * 4 + 1)] = 0;
  return Buffer.concat([SIGNATURE, chunk('IHDR', ihdr), ...extra, chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}
const chunks = (buf) => { const names = []; for (let at = 8; at < buf.length; at += 12 + buf.readUInt32BE(at)) names.push(buf.toString('latin1', at + 4, at + 8)); return names; };
const code = (bytes, want) => assert.rejects(prepareIcon(bytes), (e) => { assert.equal(e.code, want); return true; });

describe('slack managed: icon re-encode', { skip }, () => {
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
    await prepareIcon(bomb).then(() => {}, (e) => assert.equal(typeof e.code, 'string'));
    assert.ok(process.resourceUsage().maxRSS - before < 250 * 1024, 'memory stayed bounded (KiB)');
  });
  test('a third job at once is turned away, and the next one works', async () => {
    const big = png(2000, 2000);
    const results = await Promise.allSettled([prepareIcon(big), prepareIcon(big), prepareIcon(big)]);
    assert.deepEqual(results.map((r) => r.status === 'fulfilled' || r.reason.code), [true, true, 'icon_busy']);
    assert.ok(await prepareIcon(png(8, 8)));
  });
});
