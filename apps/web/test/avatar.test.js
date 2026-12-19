import './avatar-env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32, deflateSync } from 'node:zlib';
import { PNG } from 'pngjs';
import jpeg from 'jpeg-js';
import { createServer } from 'node:http';
import { processAvatar, ImageRefused, RUNNING, WAITING, memoryBudget, memoryRoom, DECODE_MB } from '../src/avatar.js';
import { PIXELS_MAX } from '../src/avatar-core.js';

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const head = Buffer.alloc(4); head.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([head, body, crc]);
};
const header = (width, height, { depth = 8, color = 2, interlace = 0 } = {}) => {
  const b = Buffer.alloc(13); b.writeUInt32BE(width, 0); b.writeUInt32BE(height, 4); b[8] = depth; b[9] = color; b[12] = interlace; return chunk('IHDR', b);
};
const build = (parts) => Buffer.concat([SIGNATURE, ...parts]);
const rows = (width, height, bpp = 3) => Buffer.concat(Array.from({ length: height }, () => Buffer.concat([Buffer.from([0]), Buffer.alloc(width * bpp, 150)])));
const good = (width = 40, height = 30) => build([header(width, height), chunk('IDAT', deflateSync(rows(width, height))), chunk('IEND', Buffer.alloc(0))]);
const code = async (bytes) => { try { await processAvatar(bytes); return 'ok'; } catch (error) { assert.ok(error instanceof ImageRefused, String(error)); return error.code; } };

test('avatar: a good picture comes out as a square 512 PNG, whatever went in', async () => {
  for (const bytes of [good(40, 30), good(900, 100), jpeg.encode({ width: 64, height: 48, data: Buffer.alloc(64 * 48 * 4, 200) }, 80).data]) {
    const out = await processAvatar(bytes);
    const png = PNG.sync.read(out);
    assert.deepEqual([png.width, png.height], [512, 512]);
    assert.deepEqual(out.subarray(-12), Buffer.from('0000000049454e44ae426082', 'hex'));
  }
});

test('avatar: what is not one plain picture is refused before anything decodes it', async () => {
  const idat = chunk('IDAT', deflateSync(rows(40, 30)));
  const end = chunk('IEND', Buffer.alloc(0));
  const cases = {
    'second IHDR': build([header(40, 30), header(5000, 5000), idat, end]),
    'IHDR not first': build([chunk('tEXt', Buffer.from('a\0b')), header(40, 30), idat, end]),
    'interlaced': build([header(40, 30, { interlace: 1 }), idat, end]),
    '16-bit': build([header(40, 30, { depth: 16 }), chunk('IDAT', deflateSync(rows(40, 30, 6))), end]),
    'split IDATs': build([header(40, 30), idat, chunk('tEXt', Buffer.from('a\0b')), idat, end]),
    'data after IEND': Buffer.concat([good(), Buffer.from('<script>1</script>')]),
    'second IEND': Buffer.concat([good(), end]),
    'no IEND': build([header(40, 30), idat]),
    'no IDAT': build([header(40, 30), end]),
    'bad checksum': (() => { const b = Buffer.from(good()); b[40] ^= 1; return b; })(),
    'no data': Buffer.from('hello'),
    'gif': Buffer.from('GIF89a' + 'x'.repeat(50)),
    'svg': Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>'),
    'cut short': good().subarray(0, 60),
  };
  for (const [what, bytes] of Object.entries(cases)) assert.equal(await code(bytes), 'bad_image', what);
});

test('avatar: a picture that would be too big when decoded is refused, however small the file', async () => {
  // A header that says 4000x4000 followed by far more than that many rows of zeros: a decompression bomb.
  const bomb = build([header(100, 100), chunk('IDAT', deflateSync(Buffer.alloc(50_000_000))), chunk('IEND', Buffer.alloc(0))]);
  assert.ok(bomb.length < 100_000);
  assert.equal(await code(bomb), 'bad_image');
  const big = build([header(60000, 60000), chunk('IDAT', deflateSync(Buffer.alloc(10))), chunk('IEND', Buffer.alloc(0))]);
  assert.equal(await code(big), 'image_too_big');
  assert.equal(await code(build([header(4000, 4100), chunk('IDAT', deflateSync(Buffer.alloc(10))), chunk('IEND', Buffer.alloc(0))])), 'image_too_big');
  assert.equal(await code(Buffer.alloc(1024 * 1024 + 1, 1)), 'image_too_big');
  // A JPEG that claims 65535x65535, and a progressive one.
  const jpg = Buffer.from(jpeg.encode({ width: 64, height: 48, data: Buffer.alloc(64 * 48 * 4, 200) }, 80).data);
  const sof = jpg.indexOf(Buffer.from([0xff, 0xc0]));
  const huge = Buffer.from(jpg); huge.writeUInt16BE(65535, sof + 5); huge.writeUInt16BE(65535, sof + 7);
  assert.equal(await code(huge), 'image_too_big');
  const progressive = Buffer.from(jpg); progressive[sof + 1] = 0xc2;
  assert.equal(await code(progressive), 'bad_image');
});

test('avatar: a decode that runs too long is stopped, and too many at once are turned away at once', async () => {
  assert.equal(await processAvatar(good(), { timeMs: 1 }).then(() => 'ok', (e) => e.code), 'image_too_big', 'time limit');
  const started = [];
  const many = Array.from({ length: RUNNING + WAITING + 3 }, () => { started.push(Date.now()); return processAvatar(good(200, 200)).then(() => 'ok', (e) => e.code); });
  const results = await Promise.all(many);
  assert.equal(results.filter((r) => r === 'no_room').length, 3, JSON.stringify(results));
  assert.equal(results.filter((r) => r === 'ok').length, RUNNING + WAITING);
});

test('avatar: while pictures are being made, this process still answers at once', async (t) => {
  const server = createServer((req, res) => res.end('ok')).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((r) => server.once('listening', r));
  const url = `http://127.0.0.1:${server.address().port}/health`;
  const busy = Array.from({ length: RUNNING + WAITING }, () => processAvatar(good(2000, 2000)).catch(() => {}));
  let slowest = 0;
  for (let i = 0; i < 10; i++) { const at = Date.now(); assert.equal(await (await fetch(url)).text(), 'ok'); slowest = Math.max(slowest, Date.now() - at); }
  await Promise.all(busy);
  assert.ok(slowest < 500, `slowest answer ${slowest} ms`);
});

test('avatar: the biggest picture allowed, sent as fast as it is let in, stays inside a memory bound', async () => {
  const side = Math.floor(Math.sqrt(PIXELS_MAX));
  const big = build([header(side, side), chunk('IDAT', deflateSync(rows(side, side))), chunk('IEND', Buffer.alloc(0))]);
  assert.ok(big.length < 1024 * 1024, `${big.length} bytes`);
  const before = process.memoryUsage().rss;
  let peak = before;
  const watch = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 10);
  const results = await Promise.all(Array.from({ length: RUNNING + WAITING + 2 }, () => processAvatar(big).then(() => 'ok', (e) => e.code)));
  clearInterval(watch);
  assert.deepEqual(results.filter((r) => r === 'ok').length + results.filter((r) => r === 'no_room').length, results.length, JSON.stringify(results));
  assert.ok(results.includes('no_room'));
  assert.ok(peak - before < 350 * 1024 * 1024, `rose by ${Math.round((peak - before) / 1048576)} MB`);
  console.log(`# peak memory rise with ${RUNNING} running: ${Math.round((peak - before) / 1048576)} MB`);
});

test('avatar: a decode starts only when its memory fits inside the service limit', async () => {
  const mb = 1048576;
  assert.equal(await processAvatar(good(), { room: () => false }).then(() => 'ok', (e) => e.code), 'no_room');
  assert.equal(await processAvatar(good(), { room: () => true }).then(() => 'ok', (e) => e.code), 'ok');
  // The limit and the use both come from the container's own files; the env can only tighten the limit; anything unread is closed.
  const read = (map) => (f) => { if (f in map) return map[f]; throw new Error('none'); };
  const v2 = (limit, current) => ({ '/sys/fs/cgroup/memory.max': String(limit * mb), '/sys/fs/cgroup/memory.current': String(current * mb) });
  assert.deepEqual(memoryBudget({}, read({})), { cap: null, used: null });
  assert.equal(memoryRoom(memoryBudget({}, read({})), 10 * mb), false, 'nothing readable: closed');
  assert.equal(memoryRoom(memoryBudget({ AVATAR_MEMORY_MB: '4096' }, read({})), 10 * mb), false, 'the env alone is not a reading');
  assert.equal(memoryRoom(memoryBudget({}, read({ '/sys/fs/cgroup/memory.max': String(2048 * mb) })), 10 * mb), false, 'a limit without a reading of use: closed');
  assert.equal(memoryRoom(memoryBudget({}, read({ '/sys/fs/cgroup/memory.current': String(100 * mb) })), 10 * mb), false, 'use without a limit: closed');
  assert.deepEqual(memoryBudget({}, read(v2(2048, 900))), { cap: 2048 * mb, used: 900 * mb });
  assert.equal(memoryBudget({ AVATAR_MEMORY_MB: '4096' }, read(v2(2048, 900))).cap, 2048 * mb, 'the env can not raise it');
  assert.equal(memoryBudget({ AVATAR_MEMORY_MB: '1024' }, read(v2(2048, 900))).cap, 1024 * mb, 'but can lower it');
  assert.equal(memoryBudget({}, read({ '/sys/fs/cgroup/memory.max': 'max\n', '/sys/fs/cgroup/memory.current': String(900 * mb) })).cap, null, '"max" means no limit');
  assert.deepEqual(memoryBudget({}, read({ '/sys/fs/cgroup/memory/memory.limit_in_bytes': String(2048 * mb), '/sys/fs/cgroup/memory/memory.usage_in_bytes': String(500 * mb) })), { cap: 2048 * mb, used: 500 * mb }, 'cgroup v1');
  assert.deepEqual(memoryBudget({ AVATAR_CGROUP_DIR: '/x' }, read({ '/x/memory.max': String(1024 * mb), '/x/memory.current': String(10 * mb) })), { cap: 1024 * mb, used: 10 * mb }, 'another place');
  // The container's own count includes the gateway and the worker: 2 GiB with 1200 MB in use has no room (1200 + 300 is over 70%), 600 MB in use has.
  assert.equal(memoryRoom(memoryBudget({}, read(v2(2048, 1200))), 100 * mb), false);
  assert.equal(memoryRoom(memoryBudget({}, read(v2(2048, 600))), 100 * mb), true);
  assert.equal(memoryRoom({ cap: 400 * mb, used: 10 * mb }, 10 * mb), false, `one decode of ${DECODE_MB} MB doesn't fit in 400 MB`);
});
