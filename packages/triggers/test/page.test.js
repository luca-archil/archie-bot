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
