import './avatar-env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32, deflateSync } from 'node:zlib';
import { PNG } from 'pngjs';
import jpeg from 'jpeg-js';
import { createServer } from 'node:http';
import { processAvatar, ImageRefused, RUNNING, WAITING, memoryBudget, memoryRoom, DECODE_MB } from '../src/avatar.js';
import { PIXELS_MAX } from '../src/avatar-core.js';

// One line of /proc/self/mountinfo, as the kernel writes it.
const mountinfo = ({ root = '/', point = '/sys/fs/cgroup', type = 'cgroup2', options = 'rw' } = {}) => `29 24 0:25 ${root} ${point} rw,nosuid shared:4 - ${type} ${type} ${options}\n`;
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
  const V2 = { '/proc/self/cgroup': '0::/\n', '/proc/self/mountinfo': mountinfo() };
  const V1 = { '/proc/self/cgroup': '4:memory:/\n', '/proc/self/mountinfo': mountinfo({ point: '/sys/fs/cgroup/memory', type: 'cgroup', options: 'rw,memory' }) };
  const read = (own, base = V2) => (f) => { const map = { ...base, ...own }; if (f in map) return map[f]; throw Object.assign(new Error('none'), { code: 'ENOENT' }); };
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
  assert.deepEqual(memoryBudget({}, read({ '/sys/fs/cgroup/memory/memory.limit_in_bytes': String(2048 * mb), '/sys/fs/cgroup/memory/memory.usage_in_bytes': String(500 * mb) }, V1), () => 0), { cap: 2048 * mb, used: 500 * mb }, 'cgroup v1');
  assert.deepEqual(memoryBudget({ AVATAR_FILES_ROOT: '/x' }, read(Object.fromEntries(Object.entries({ ...V2, ...v2(1024, 10) }).map(([f, v]) => [`/x${f}`, v])), {}), () => 0), { cap: 1024 * mb, used: 10 * mb }, 'another place');
  // The container's own count includes the gateway and the worker: 2 GiB with 1200 MB in use has no room (1200 + 300 is over 70%), 600 MB in use has.
  assert.equal(memoryRoom(memoryBudget({}, read(v2(2048, 1200))), 100 * mb), false);
  assert.equal(memoryRoom(memoryBudget({}, read(v2(2048, 600))), 100 * mb), true);
  assert.equal(memoryRoom({ cap: 400 * mb, used: 10 * mb }, 10 * mb), false, `one decode of ${DECODE_MB} MB doesn't fit in 400 MB`);
});

// What the live service's startup line showed on Dec 23: the real root cgroup, no limit file anywhere, Node reports none.
const MB = 1048576;
const GONE = () => { throw Object.assign(new Error('none'), { code: 'ENOENT' }); };
const DENIED = () => { throw Object.assign(new Error('no'), { code: 'EACCES' }); };
const meminfo = (total, available) => `MemTotal:       ${total} kB\nMemFree:        1 kB\nMemAvailable:   ${available} kB\nSwapTotal:      0 kB\n`;
const TOTAL = 8339853312;
const LIVE = { '/proc/self/cgroup': '0::/\n', '/proc/self/mountinfo': `22 1 0:20 / /proc rw - proc proc rw\n${mountinfo()}`, '/sys/fs/cgroup/cgroup.controllers': 'cpuset cpu io memory hugetlb pids\n', '/proc/meminfo': meminfo(TOTAL / 1024, 7643032) };
const reader = (map) => (f) => { const v = map[f]; return v === undefined ? GONE() : typeof v === 'function' ? v() : v; };
const budget = (files = {}, env = {}, node = () => 0) => memoryBudget({ ARCHIE_MACHINE_MB: '8192', ...env }, reader({ ...LIVE, ...files }), node);
const CLOSED = { cap: null, used: null };

test('avatar: with no limit to read, the machine itself is the limit, only when the operator named its size', () => {
  const used = TOTAL - 7643032 * 1024;
  assert.deepEqual(budget(), { cap: TOTAL, used }, 'the measured total, not the setting');
  assert.equal(memoryRoom(budget(), 100 * MB), true);
  for (const size of [undefined, '', '0', 'on', '-8192', '8192.0', '8e3', ' 8192', '8192MB']) assert.deepEqual(budget({}, { ARCHIE_MACHINE_MB: size }), CLOSED, `size ${size}`);
  for (const size of ['4096', '7900', '8400', '16384']) assert.deepEqual(budget({}, { ARCHIE_MACHINE_MB: size }), CLOSED, `not this machine: ${size}`);
  // 95 to 100% of the size, both ends in, nothing above.
  const size = 8192 * 1024;
  const at = (total) => budget({ '/proc/meminfo': meminfo(total, 1000) }).cap;
  assert.equal(at(size), size * 1024);
  assert.equal(at(size + 1), null);
  assert.equal(at(Math.ceil(size * 0.95)), Math.ceil(size * 0.95) * 1024);
  assert.equal(at(Math.ceil(size * 0.95) - 1), null);
  assert.equal(at(64 * 1024 * 1024), null, 'the memory of a whole host');
});

test('avatar: the machine is the limit only from its real root cgroup, with no limit hidden or reported', () => {
  for (const [why, files] of Object.entries({
    'a cgroup of its own whose files are not shown': { '/proc/self/cgroup': '0::/service/a\n' },
    'v1 beside v2': { '/proc/self/cgroup': '4:cpu:/x\n0::/\n' },
    'memory counted by v1': { '/proc/self/cgroup': '4:memory:/x\n0::/\n' },
    'its place is not known': { '/proc/self/cgroup': GONE },
    'a mount kept from outside its namespace': { '/proc/self/mountinfo': mountinfo({ root: '/..' }) },
    'a mount of a part of the tree': { '/proc/self/mountinfo': mountinfo({ root: '/web' }) },
    'the mounts are not known': { '/proc/self/mountinfo': GONE },
    'mounted twice': { '/proc/self/mountinfo': mountinfo() + mountinfo() },
    'mounted in a second place': { '/proc/self/mountinfo': mountinfo() + mountinfo({ point: '/mnt/cgroup' }) },
    'something mounted over a file in it': { '/proc/self/mountinfo': mountinfo() + mountinfo({ point: '/sys/fs/cgroup/memory.max', type: 'tmpfs' }) },
    'not a cgroup mount': { '/proc/self/mountinfo': mountinfo({ type: 'tmpfs' }) },
    'a meminfo of someone else': { '/proc/self/mountinfo': mountinfo() + mountinfo({ point: '/proc/meminfo', type: 'fuse.lxcfs' }) },
    'the cgroup files are not mounted': { '/sys/fs/cgroup/cgroup.controllers': GONE },
    'the memory controller is not listed': { '/sys/fs/cgroup/cgroup.controllers': 'cpu pids\n' },
    'a limit file that can not be read': { '/sys/fs/cgroup/memory.max': DENIED },
    'a use file that can not be read': { '/sys/fs/cgroup/memory.current': DENIED },
    'a limit without its use': { '/sys/fs/cgroup/memory.max': String(4096 * MB) },
    'use without a limit': { '/sys/fs/cgroup/memory.current': String(100 * MB) },
    'a cgroup that says max': { '/sys/fs/cgroup/memory.max': 'max\n', '/sys/fs/cgroup/memory.current': String(100 * MB) },
  })) assert.deepEqual(budget(files), CLOSED, why);
  for (const node of [() => 2048 * MB, () => undefined, () => NaN, () => -1, () => { throw new Error('x'); }]) assert.deepEqual(budget({}, {}, node), CLOSED, String(node));
  assert.equal(budget({}, {}, () => 2 ** 64).cap, TOTAL, 'Node says no limit with a huge number too');
});

test('avatar: missing or impossible machine numbers are refused', () => {
  const total = TOTAL / 1024;
  for (const text of [GONE, DENIED, '', `MemTotal: ${total} kB\n`, 'MemAvailable: 5 kB\n', meminfo(total, total), meminfo(total, total + 1), meminfo(total, -5), meminfo(total, 'x'), meminfo(0, 0),
    meminfo(total, 5000) + meminfo(total, 6000), meminfo(total, 5000).replaceAll('kB', 'MB')]) assert.deepEqual(budget({ '/proc/meminfo': text }), CLOSED, String(text));
  let reads = 0;
  budget({ '/proc/meminfo': () => { reads += 1; return LIVE['/proc/meminfo']; } });
  assert.equal(reads, 1, 'both numbers come from one read');
});

test('avatar: a lower limit anywhere counts, and memory the gateway and worker use leaves no room', () => {
  const cg = (at, limit, used) => ({ [`/sys/fs/cgroup${at}/memory.max`]: `${limit * MB}\n`, [`/sys/fs/cgroup${at}/memory.current`]: `${used * MB}\n` });
  assert.deepEqual(budget(cg('', 2048, 900)), { cap: 2048 * MB, used: 900 * MB }, 'a limit that is there is used, not the machine');
  const inside = { '/proc/self/cgroup': '0::/a/b\n' };
  assert.deepEqual(budget({ ...inside, ...cg('/a', 1024, 500), ...cg('/a/b', 4096, 400) }), { cap: 1024 * MB, used: 500 * MB }, 'the level above has the lower one');
  assert.deepEqual(budget({ ...inside, ...cg('/a', 4096, 500), ...cg('/a/b', 1024, 400) }), { cap: 1024 * MB, used: 400 * MB }, 'its own has the lower one');
  assert.deepEqual(budget({ ...inside, ...cg('/a/b', 4096, 400), '/sys/fs/cgroup/a/memory.max': String(1024 * MB) }), CLOSED, 'one of them has no use');
  assert.deepEqual(budget({ ...inside, ...cg('/a/b', 4096, 400), '/sys/fs/cgroup/a/memory.max': DENIED }), CLOSED, 'one of them can not be read');
  // Use without a limit beside it, below or above a level that has both (Red Team's case: 4096/1500 above, 900 in use below).
  assert.deepEqual(budget({ ...inside, ...cg('/a', 4096, 1500), '/sys/fs/cgroup/a/b/memory.current': String(900 * MB) }), CLOSED, 'its own limit is missing');
  assert.deepEqual(budget({ ...inside, ...cg('/a/b', 4096, 400), '/sys/fs/cgroup/a/memory.current': String(900 * MB) }), CLOSED, 'the limit above is missing');
  assert.deepEqual(budget({ ...inside, ...cg('/a/b', 4096, 400), '/sys/fs/cgroup/a/memory.max': 'max\n' }), CLOSED, 'no limit, and its use is missing');
  assert.deepEqual(budget({ ...inside, ...cg('/a/b', 4096, 400), '/sys/fs/cgroup/a/memory.max': 'max\n', '/sys/fs/cgroup/a/memory.current': DENIED }), CLOSED, 'no limit, and its use can not be read');
  assert.deepEqual(budget({ ...inside, ...cg('/a', 4096, 500) }), { cap: 4096 * MB, used: 500 * MB }, 'neither file: counted by the level above');
  // Node's limit (or the setting) may be the one of a level that says max: what that level uses counts against it.
  const open = { ...inside, ...cg('/a/b', 4096, 400), '/sys/fs/cgroup/a/memory.max': 'max\n', '/sys/fs/cgroup/a/memory.current': String(900 * MB) };
  assert.deepEqual(budget(open), { cap: 4096 * MB, used: 400 * MB }, 'no lower limit: the level without one does not count');
  assert.deepEqual(budget(open, {}, () => 1024 * MB), { cap: 1024 * MB, used: 900 * MB });
  assert.deepEqual(budget(open, { AVATAR_MEMORY_MB: '1024' }), { cap: 1024 * MB, used: 900 * MB });
  assert.deepEqual(budget({ ...open, '/sys/fs/cgroup/a/b/memory.max': 'max\n' }, {}, () => 1024 * MB), CLOSED, 'only Node says there is a limit');
  // A place that can't be matched with what is mounted: the numbers there are of some other group, whatever they say.
  for (const [why, at, root] of [['a character we do not read', '/web+decode', '/'], ['outside its namespace', '/../x', '/'], ['a deleted group', '/x (deleted)', '/'], ['a mount kept from outside', '/', '/../..'],
    ['a mount of another part', '/b/web', '/a'], ['a name that only starts the same', '/ab', '/a']]) {
    assert.deepEqual(budget({ ...cg('', 4096, 200), '/proc/self/cgroup': `0::${at}\n`, '/proc/self/mountinfo': mountinfo({ root }) }), CLOSED, why);
  }
  assert.deepEqual(budget({ ...cg('', 4096, 200), '/proc/self/mountinfo': mountinfo({ type: 'tmpfs' }) }), CLOSED, 'files that are not a cgroup');
  // Only its own part of the tree is mounted: what the groups above it use is not shown (Red Team's case, and one level down).
  const part = { '/proc/self/cgroup': '0::/service/web\n', '/proc/self/mountinfo': mountinfo({ root: '/service/web' }) };
  assert.deepEqual(budget({ ...part, ...cg('', 4096, 200) }, {}, () => 1024 * MB), CLOSED);
  assert.deepEqual(budget({ ...part, ...cg('', 4096, 200) }), CLOSED);
  assert.deepEqual(budget({ ...part, '/proc/self/mountinfo': mountinfo({ root: '/service' }), ...cg('', 4096, 500), ...cg('/web', 1024, 400) }), CLOSED);
  // v1: the same, in the memory controller's own mount.
  const v1 = (at, limit, used) => ({ [`/sys/fs/cgroup/memory${at}/memory.limit_in_bytes`]: `${limit}\n`, [`/sys/fs/cgroup/memory${at}/memory.usage_in_bytes`]: `${used * MB}\n` });
  const old = { '/proc/self/cgroup': '4:memory:/web\n3:cpu,cpuacct:/web\n0::/\n', '/proc/self/mountinfo': mountinfo({ point: '/sys/fs/cgroup/memory', type: 'cgroup', options: 'rw,memory' }) + mountinfo({ point: '/sys/fs/cgroup/unified' }) };
  assert.deepEqual(budget({ ...old, ...v1('', '9223372036854771712', 900), ...v1('/web', 512 * MB, 200) }), { cap: 512 * MB, used: 200 * MB }, "v1: its own limit, below a top that has none");
  assert.deepEqual(budget({ ...old, ...v1('', 4096 * MB, 900), '/sys/fs/cgroup/memory/web/memory.limit_in_bytes': String(512 * MB) }), CLOSED, 'v1: a limit without its use');
  assert.deepEqual(budget({ ...old, ...v1('', 4096 * MB, 1500), '/sys/fs/cgroup/memory/web/memory.usage_in_bytes': String(900 * MB) }), CLOSED, 'v1: use without its limit');
  assert.deepEqual(budget({ ...old, ...v1('', 4096 * MB, 900), '/proc/self/mountinfo': mountinfo({ root: '/web', point: '/sys/fs/cgroup/memory', type: 'cgroup', options: 'rw,memory' }) }), CLOSED, 'v1: a mount of only its own part');
  assert.deepEqual(budget({ ...old, ...v1('', '9223372036854771712', 900) }), CLOSED, 'v1 without a limit is not the machine');
  assert.deepEqual(budget({ ...old, ...v1('', 4096 * MB, 900), '/proc/self/mountinfo': mountinfo({ point: '/sys/fs/cgroup/memory', type: 'cgroup', options: 'rw,cpu' }) }), CLOSED, 'v1: a mount of another controller');
  assert.equal(budget(cg('', 4096, 400), {}, () => 1024 * MB).cap, 1024 * MB, 'the one Node reports');
  assert.equal(budget({}, { AVATAR_MEMORY_MB: '1024' }).cap, 1024 * MB, 'the setting lowers the machine too');
  assert.equal(budget({}, { AVATAR_MEMORY_MB: '99999' }).cap, TOTAL, 'and never raises it');
  // Lowered to 900 MB, the level with the most in use is the tight one, not the one that was lower before.
  assert.deepEqual(budget({ ...inside, ...cg('/a', 2048, 600), ...cg('/a/b', 1024, 100) }, { AVATAR_MEMORY_MB: '900' }), { cap: 900 * MB, used: 600 * MB });
  // 70% of the total, less one decode, is the most that may be in use; web's own share is small in both.
  const most = Math.floor((TOTAL * 0.7 - DECODE_MB * MB) / 1024);
  const total = TOTAL / 1024;
  assert.equal(memoryRoom(budget({ '/proc/meminfo': meminfo(total, total - most) }), 100 * MB), true);
  assert.equal(memoryRoom(budget({ '/proc/meminfo': meminfo(total, total - most - 1) }), 100 * MB), false);
});

test('avatar: memory is looked at again right before each picture, also one that waited', async () => {
  let asked = 0;
  const room = () => { asked += 1; return asked === 1; };
  const said = await Promise.all([1, 2, 3].map(() => processAvatar(good(), { room }).then(() => 'ok', (e) => e.code)));
  assert.deepEqual(said, ['ok', 'no_room', 'no_room']);
  assert.equal(asked, 3);
});
