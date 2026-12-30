import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { createPageFetcher, watchUrl } from '../src/page.js';

const PUBLIC = { address: '93.184.216.34', family: 4 };
const lookupAll = async () => [PUBLIC];
function response(body, headers = {}, statusCode = 200) {
  return Object.assign(Readable.from(body), { statusCode, headers: { 'content-type': 'text/plain', ...headers } });
}

test('canonicalizes URLs and refuses private names, address literals and alternate schemes or ports', () => {
  assert.equal(watchUrl('https://Pages.Foo.com/status#anchor').href, 'https://pages.foo.com/status');
  for (const bad of [
    'http://foo.com', 'https://foo.com:8443', 'https://user:secret@foo.com', 'https://local',
    'https://files.corp.', 'https://cache.home.arpa', 'https://x.localhost', 'https://a.internal',
    'https://127.0.0.1', 'https://0x7f000001', 'https://2130706433', 'https://0177.0.0.1',
    'https://10.1.2.3', 'https://169.254.169.254', 'https://100.100.100.200',
    'https://168.63.129.16', 'https://192.168.1.1', 'https://224.0.0.1', 'https://[::]', 'https://[::ffff:127.0.0.1]',
    'https://[fc00::1]', 'https://[fe80::1]', 'https://[64:ff9b::7f00:1]', 'https://[2002:7f00:1::1]',
    'https://[2001:db8::1]', 'https://[ff02::1]',
  ]) assert.throws(() => watchUrl(bad), /public HTTPS|must be public/, bad);
});

test('checks every DNS answer before a connection and gives transport only the vetted address', async () => {
  let calls = 0;
  const url = 'https://pages.foo.com/';
  const lookupAll = async (host, options) => {
    assert.equal(host, 'pages.foo.com.');
    assert.deepEqual(options, { all: true });
    calls++;
    return calls === 1 ? [PUBLIC, { address: '2606:4700::1111', family: 6 }]
      : [PUBLIC, { address: '172.16.0.3', family: 4 }];
  };
  const getResponse = async (url, target) => {
    assert.equal(url.hostname, 'pages.foo.com');
    assert.deepEqual(target, PUBLIC);
    return response(['hello']);
  };
  const fetch = createPageFetcher({ lookupAll, getResponse });
  assert.equal((await fetch(url)).text, 'hello');
  await assert.rejects(fetch(url), /public IP addresses/);
  assert.equal(calls, 2);
});

test('rechecks relative redirects, different hosts and DNS answers that change mid-chain', async () => {
  for (const location of ['/again', 'https://cdn.foo.com/', 'https://[::1]/']) {
    let lookups = 0;
    let connections = 0;
    const fetch = createPageFetcher({
      lookupAll: async () => ++lookups === 1 ? [PUBLIC] : [{ address: '127.0.0.1', family: 4 }],
      getResponse: async () => {
        connections++;
        return response([], { location }, 302);
      },
    });
    await assert.rejects(fetch('https://pages.foo.com/'), /public/);
    assert.equal(connections, 1);
  }
  let attempts = 0;
  const fetch = createPageFetcher({
    lookupAll,
    getResponse: async () => {
      attempts++;
      return response([], { location: '/again' }, 302);
    },
  });
  await assert.rejects(fetch('https://pages.foo.com/'), /too many times/);
  assert.equal(attempts, 4);
});

test('caps DNS time, response size and retained text, and refuses compressed or binary bodies', async () => {
  const url = 'https://pages.foo.com/';
  const stalled = createPageFetcher({
    lookupAll: () => new Promise(() => {}),
    getResponse: async () => assert.fail('timed-out DNS must not connect'),
    timeoutMs: 10,
  });
  await Promise.all([assert.rejects(stalled(url), /timed out/), setTimeout(20)]);
  for (const [chunks, headers] of [
    [[], { 'content-length': '262145' }],
    [[Buffer.alloc(131072), Buffer.alloc(131073)], {}],
    [[], { 'content-encoding': 'gzip' }],
    [[], { 'content-type': 'application/octet-stream' }],
  ]) {
    const fetch = createPageFetcher({ lookupAll, getResponse: async () => response(chunks, headers) });
    await assert.rejects(fetch(url), /size limit|plain-text or HTML/);
  }
  const a = 'a'.repeat(60_000);
  const one = createPageFetcher({ lookupAll, getResponse: async () => response([a + 'b']) });
  const two = createPageFetcher({ lookupAll, getResponse: async () => response([a + 'c']) });
  assert.equal((await one(url)).text, `${a}b`, 'all of it, so that a change anywhere can be shown');
  assert.notEqual((await one(url)).hash, (await two(url)).hash);
});

test('the HTTPS transport keeps the checked address and TLS identity through a body timeout', async (t) => {
  const fake = t.mock.method(https, 'request', (url, options, onResponse) => {
    assert.equal(url.hostname, 'pages.foo.com');
    assert.equal(options.rejectUnauthorized, true);
    assert.equal(options.autoSelectFamily, false);
    assert.notEqual(options.agent, https.globalAgent);
    options.lookup(url.hostname, { family: options.family }, (err, address, family) => {
      assert.ifError(err);
      assert.deepEqual({ address, family }, PUBLIC);
    });
    const req = new EventEmitter();
    req.end = () => {
      const res = Object.assign(new Readable({ read() {} }), {
        statusCode: 200, headers: { 'content-type': 'text/plain' },
      });
      options.signal.addEventListener('abort', () => res.destroy(options.signal.reason), { once: true });
      res.once('close', () => req.emit('close'));
      onResponse(res);
    };
    return req;
  });
  syncBuiltinESMExports();
  t.after(() => { fake.mock.restore(); syncBuiltinESMExports(); });

  const fetch = createPageFetcher({ lookupAll, timeoutMs: 50 });
  await Promise.all([assert.rejects(fetch('https://pages.foo.com/'), /timed out/), setTimeout(60)]);
  assert.equal(fake.mock.callCount(), 1);
});

const PAGE = 'https://pages.foo.com/a/';
const html = (body, headers) => response([body], { 'content-type': 'text/html', ...headers });
const reader = (getResponse, o = {}) => createPageFetcher({ reading: true, lookupAll, getResponse, ...o });

test('a page for a bot: its words, where it went, and its links, each once and only to https', async () => {
  const fetch = reader(async (url, _to, _signal, agent) => {
    assert.equal(agent, 'archie-pages/1.0');
    return url.pathname === '/a/' ? response([], { location: '/b/?x=1' }, 302)
      : html(`<title>News</title><script>no()</script><p>Hello <a class="x>y" href="../c?a=1&amp;b=2#top">the <b>rest</b></a></p><a href='http://foo.com/'>old</a>
        <a href="javascript:no()">run</a><a href="/c?a=1&b=2">again</a><a href=https://other.foo.com/>Other</a><a href="https://u:p@foo.com/">login</a><a href="#here">here</a><a name=z>z</a>`);
  });
  const page = await fetch(PAGE);
  assert.deepEqual([page.url, page.cut, page.text.split('\n')[0]], ['https://pages.foo.com/b/?x=1', false, 'News']);
  assert.ok(page.text.includes('Hello the rest') && !page.text.includes('no()'));
  assert.deepEqual(page.links, [{ url: 'https://pages.foo.com/c?a=1&b=2', words: 'the rest' }, { url: 'https://other.foo.com/', words: 'Other' }]);
});

test('a page for a bot: only real links count, not what a comment, a script or another attribute says', async () => {
  const page = await reader(async () => html(`<!-- <a href="/comment">c</a> --><script>x = '<a href="/script">s</a>'</script><style><a href="/style">s</a></style><svg><a href="/svg">s</a></svg>
    <a title=' href="/title" ' href="/real">Real</a><a data-href="/data">d</a><a title="href=/none">n</a><abbr href="/abbr">a</abbr><a\nHREF = /upper href="/second">Upper</a><a/href="/slash">Slash</a>`))(PAGE);
  assert.deepEqual(page.links, [{ url: 'https://pages.foo.com/real', words: 'Real' }, { url: 'https://pages.foo.com/upper', words: 'Upper' }, { url: 'https://pages.foo.com/slash', words: 'Slash' }]);
});

test('a page for a bot: a redirect that may not be followed is not even looked up, and leaving is asked once, after the look-up of the name', async () => {
  const did = [];
  const o = { lookupAll: async (name) => { did.push(`dns ${name}`); return [PUBLIC]; } };
  const fetch = reader(async (url) => { did.push(`get ${url.href}`); return url.pathname === '/a/' ? response([], { location: 'https://other.foo.com/?q=1' }, 302) : html('there'); }, o);
  const leaving = async () => { did.push('leaving'); return true; };
  await assert.rejects(fetch(PAGE, { leaving, onward: () => false }), (err) => err.ofPage && !err.lost && err.message.endsWith('not opened: https://other.foo.com/?q=1'));
  assert.deepEqual(did, ['dns pages.foo.com.', 'leaving', `get ${PAGE}`]);
  did.length = 0;
  assert.equal((await fetch(PAGE, { leaving })).text, 'there');
  assert.equal(did.filter((x) => x === 'leaving').length, 1);
  did.length = 0;
  await assert.rejects(fetch(PAGE, { leaving: async () => false }), /no longer/);
  assert.deepEqual(did, ['dns pages.foo.com.']);
  await assert.rejects(reader(async () => { throw new Error('reset'); })(PAGE), (err) => err.lost === true);
});

test('a page for a bot: an answer to leaving that comes after the deadline sends nothing, and nothing counts as sent', async () => {
  const did = [];
  const late = setTimeout(120, true); // also keeps the test going: the deadline alone doesn't
  const sending = () => did.push('sending');
  const o = { timeoutMs: 40 };
  await assert.rejects(reader(async () => { did.push('get'); return html('x'); }, o)(PAGE, { leaving: () => late, sending }), /timed out/);
  assert.equal(await late, true);
  await new Promise((r) => { setImmediate(r); });
  assert.deepEqual(did, []);
  // Right at the deadline: the answer is in, but the time is up.
  await assert.rejects(reader(async () => { did.push('get'); return html('x'); }, o)(PAGE, { leaving: async () => { const end = Date.now() + 80; while (Date.now() < end); await new Promise((r) => { setImmediate(r); }); return true; }, sending }), /timed out/);
  assert.deepEqual(did, []);
  await reader(async (url) => { did.push(`get ${url.pathname}`); return url.pathname === '/a/' ? response([], { location: '/b' }, 302) : html('x'); })(PAGE, { sending });
  assert.deepEqual(did, ['sending', 'get /a/', 'get /b'], 'told once, as the first request goes out');
});

test('a page for a bot: a long one is cut, its own letters are used, and files, errors and compressed answers say what is wrong', async () => {
  const long = await reader(async () => response(Array(40).fill(Buffer.alloc(64 * 1024, 'a')), { 'content-length': '99999999' }))(PAGE);
  assert.deepEqual([long.text.length, long.cut], [2 * 1024 * 1024, true]);
  for (const [body, type] of [[Buffer.from([0x63, 0x61, 0x66, 0xe9]), 'text/html; charset=iso-8859-1'], [Buffer.concat([Buffer.from('<meta charset="windows-1252">caf'), Buffer.from([0xe9])]), 'text/html'],
    ['caf\u00e9', 'text/html; charset=nonsense'], ['"caf\u00e9"', 'application/ld+json']]) {
    assert.match((await reader(async () => response([Buffer.from(body)], { 'content-type': type }))(PAGE)).text, /^"?caf\u00e9"?$/, type);
  }
  await assert.rejects(reader(async () => response(['x'], { 'content-type': 'application/pdf' }))(PAGE), /PDFs/);
  await assert.rejects(reader(async () => response(['x'], {}, 404))(PAGE), /answered with 404/);
  await assert.rejects(reader(async () => html('x', { 'content-encoding': 'gzip' }))(PAGE), /compressed/);
});

test('a page for a bot can be no private address and none of archie itself, at the start, after a redirect or by its name', async () => {
  const never = async () => assert.fail('nothing may be asked');
  for (const own of ['archie.foo.com', 'archie.foo.com.', 'Archie.foo.com']) for (const bad of ['http://foo.com/', 'https://127.0.0.1/', 'https://169.254.169.254/latest', 'https://[::1]/', 'https://db.internal/', 'https://foo.com:5432/', 'https://archie.foo.com/', 'https://x.archie.foo.com./']) {
    await assert.rejects(reader(never, { notHosts: [own] })(bad), /public/, bad);
    let asked = 0;
    await assert.rejects(reader(async () => { asked += 1; return response([], { location: bad }, 302); }, { notHosts: [own] })(PAGE), /public/, bad);
    assert.equal(asked, 1);
  }
  await assert.rejects(reader(never, { lookupAll: async () => [PUBLIC, { address: '10.0.0.5', family: 4 }] })(PAGE), /public IP/);
});

test('broken pages are gone through in little time', async () => {
  for (const bad of ['<a href="', '<a ', '<a href=x>', '<a href="/x">', '<!--', '<svg>', '<a \'', '<script']) {
    const from = performance.now();
    await reader(async () => html(bad.repeat(Math.ceil(2 ** 21 / bad.length))))(PAGE);
    assert.ok(performance.now() - from < 5000, `${bad}: ${Math.round(performance.now() - from)} ms`);
  }
});

test('a revoked watch makes no further requests after a redirect', async () => {
  let allowed = true;
  let lookups = 0;
  let requests = 0;
  const fetch = createPageFetcher({
    lookupAll: async () => { lookups++; return [PUBLIC]; },
    getResponse: async () => {
      requests++;
      allowed = false;
      return response([], { location: 'https://cdn.foo.com/' }, 302);
    },
  });
  await assert.rejects(fetch('https://pages.foo.com/', { admitted: () => allowed }), /no longer allowed/);
  assert.deepEqual([lookups, requests], [1, 1]);
});
