import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import { notInAddress, toolKey, toolName, toolUrl } from '../src/address.js';
import { isPublicIp, publicLookup, safeFetch } from '../src/safe-fetch.js';

const code = (fn) => { try { fn(); return null; } catch (e) { return e.code; } };

test('a tool needs a public https address that is not one of ours', () => {
  assert.equal(toolUrl(' https://MCP.linear.app/mcp#x ').href, 'https://mcp.linear.app/mcp');
  for (const [url, want] of [
    ['http://mcp.linear.app/mcp', 'not_https'], ['ftp://mcp.linear.app', 'not_https'], ['linear', 'bad_address'], ['', 'bad_address'],
    ['https://u:p@mcp.linear.app/', 'key_in_address'], ['https://mcp.linear.app/?api_key=1', 'key_in_address'], ['https://mcp.linear.app/?accessToken=1', 'key_in_address'],
    ['https://mcp.linear.app:8443/', 'bad_address'], ['https://localhost/', 'bad_address'], ['https://intranet/', 'bad_address'], ['https://a.internal/', 'bad_address'],
    ['https://127.0.0.1/', 'bad_address'], ['https://2130706433/', 'bad_address'], ['https://0x7f.1/', 'bad_address'], ['https://[::1]/', 'bad_address'], ['https://*.linear.app/', 'bad_address'],
    ['https://linear.app./', 'bad_address'], [`https://linear.app/${'a'.repeat(500)}`, 'bad_address'],
    ['https://api.anthropic.com/', 'reserved_address'], ['https://anthropic.com/', 'reserved_address'], ['https://claude.ai/', 'reserved_address'], ['https://platform.claude.com/', 'reserved_address'],
    ['https://docs.archil.com/mcp', 'reserved_address'], ['https://API.GitHub.com/', 'reserved_address'], ['https://raw.githubusercontent.com/', 'reserved_address'],
    ['https://app.archie.chat/', 'reserved_address'],
  ]) assert.equal(code(() => toolUrl(url, { reserved: ['archie.chat'] })), want, url);
  assert.equal(code(() => toolUrl('https://notgithub.com/')), null, 'only whole names count');
});

test('GitHub\'s MCP server is a tool, at exactly api.githubcopilot.com and nowhere else of GitHub\'s', () => {
  assert.equal(toolUrl('https://api.githubcopilot.com/mcp/').href, 'https://api.githubcopilot.com/mcp/');
  assert.equal(toolUrl('https://API.GitHubCopilot.com/mcp/').href, 'https://api.githubcopilot.com/mcp/');
  for (const url of ['https://githubcopilot.com/mcp/', 'https://x.api.githubcopilot.com/mcp/', 'https://api.githubcopilot.com.githubcopilot.com/',
    'https://copilot-proxy.githubcopilot.com/', 'https://api.individual.githubcopilot.com/mcp/', 'https://xn--pi-6kc.githubcopilot.com/',
    'https://\u0430pi.githubcopilot.com/mcp/', 'https://api.github.com/', 'https://github.com/login/oauth']) {
    assert.equal(code(() => toolUrl(url)), 'reserved_address', url);
  }
  for (const url of ['https://api.githubcopilot.com./mcp/', 'https://api.githubcopilot.com:443x/', 'https://api.githubcopilot.com:8443/mcp/']) {
    assert.equal(code(() => toolUrl(url)), 'bad_address', url);
  }
  // A name that only looks like it is somebody else's, so it is an ordinary address, with nothing of GitHub's.
  assert.equal(code(() => toolUrl('https://api.githubcopilot.com.evil.dev/mcp')), null);
  assert.equal(code(() => toolUrl('https://api-githubcopilot.com/mcp')), null);
  // archie's own names still win.
  assert.equal(code(() => toolUrl('https://api.githubcopilot.com/mcp/', { reserved: ['githubcopilot.com'] })), 'reserved_address');
});

test('names and keys', () => {
  assert.equal(toolName(' Linear '), 'linear');
  for (const n of ['', '1a', '../x', 'a/b', 'a b', 'a'.repeat(21)]) assert.equal(code(() => toolName(n)), 'bad_name', n);
  assert.equal(toolKey(' abcd-123 '), 'abcd-123');
  for (const k of ['', 'short', 'abcd\nefg: c', 'abcd efgh', 'éabcdefgh', 'x'.repeat(4001)]) assert.equal(code(() => toolKey(k)), 'bad_key');
});

test('a key is refused in the name or address, however it is written', () => {
  const key = 'Sk-a/b+c=12';
  const at = (url, name = 'x') => code(() => notInAddress(key, { name, url: new URL(url) }));
  const twice = encodeURIComponent(encodeURIComponent(key));
  for (const u of [`/u/${key}/mcp`, `/${encodeURIComponent(key)}`, `/?profile=${encodeURIComponent(key)}`, `/${twice}`, `/${key.toUpperCase()}`, '/%53k-a/b+c=12']) {
    assert.equal(at(`https://tool.dev${u}`), 'key_in_address', u);
  }
  assert.equal(code(() => notInAddress('abcd-1234', { name: 'abcd-1234', url: new URL('https://tool.dev/') })), 'key_in_address');
  assert.equal(at('https://tool.dev/mcp?profile=me%'), null);
});

test('our own requests only go to public machines', async () => {
  for (const ip of ['8.8.8.8', '2606:4700::1111']) assert.equal(isPublicIp(ip), true, ip);
  for (const ip of ['10.1.2.3', '127.0.0.1', '169.254.169.254', '172.20.0.1', '192.168.1.1', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1',
    '::ffff:8.8.8.8', '2002:a00:1::', '2001:db8::1', '64:ff9b::a00:1', 'x']) assert.equal(isPublicIp(ip), false, ip);
  const ask = (found, options = {}) => new Promise((done) => {
    publicLookup((h, o, cb) => cb(null, found))('a.dev', options, (err, a) => done(err?.code ?? a));
  });
  const good = { address: '8.8.8.8', family: 4 };
  assert.equal(await ask([good]), '8.8.8.8');
  assert.deepEqual(await ask([good], { all: true }), [good]);
  assert.equal(await ask([good, { address: '10.0.0.1', family: 4 }]), 'ENOTPUBLIC', 'one private answer is enough');
  assert.equal(await ask([]), 'ENOTPUBLIC');
});

test('an answer that is too long is dropped, and a redirect is not followed', async (t) => {
  const asked = [];
  const server = http.createServer((req, res) => {
    asked.push(req.url);
    if (req.url === '/moved') res.writeHead(302, { location: 'https://tool.dev/ok' }).end();
    else res.end('x'.repeat(req.url === '/long' ? 2000 : 1000));
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  // The same request, to a server here instead of the public one.
  const to = t.mock.method(https, 'request', (u, o, done) => http.request({ host: '127.0.0.1', port: server.address().port, path: u.pathname, signal: o.signal }, done));
  syncBuiltinESMExports();
  t.after(() => { to.mock.restore(); syncBuiltinESMExports(); server.close(); });
  const get = (path) => safeFetch(`https://tool.dev${path}`, { maxBytes: 1000 });
  assert.equal((await get('/ok')).text.length, 1000);
  await assert.rejects(get('/long'), /too long/);
  assert.equal((await get('/moved')).status, 302);
  assert.deepEqual(asked, ['/ok', '/long', '/moved']);
});

test('every preset passes the same checks as a typed address, once each, and says how to connect', async () => {
  const { PRESETS } = await import('../src/presets.js');
  assert.ok(PRESETS.length >= 10 && PRESETS.length <= 23);
  const { ownAppOf } = await import('../src/own-app.js');
  const hosts = new Set();
  for (const p of PRESETS) {
    assert.equal(toolName(p.name), p.name, p.name);
    assert.equal(toolUrl(p.url).href, new URL(p.url).href, p.name);
    assert.ok(['sign_in', 'key', 'open', 'app'].includes(p.how), p.name);
    assert.equal(p.how === 'app', !!ownAppOf(new URL(p.url).hostname) && toolUrl(p.make).protocol === 'https:', `${p.name}: an app preset has its sign-in written down`);
    assert.equal(p.how === 'app', typeof p.does === 'string' && /only read/.test(p.does), `${p.name}: an app preset says what bots can do`);
    assert.equal(p.how === 'key', typeof p.key === 'string' && p.key.length > 20, `${p.name}: a key preset says where to make one`);
    assert.ok(!hosts.has(new URL(p.url).hostname), `${p.name}: one per site`);
    hosts.add(new URL(p.url).hostname);
    assert.ok(Object.isFrozen(p));
  }
  assert.ok(Object.isFrozen(PRESETS));
  assert.equal(new Set(PRESETS.map((p) => p.name)).size, PRESETS.length);
});

test('Honeycomb and Exa fill in their official OAuth endpoints', async () => {
  const { PRESETS } = await import('../src/presets.js');
  for (const preset of [
    { name: 'honeycomb', label: 'Honeycomb', url: 'https://mcp.honeycomb.io/mcp', how: 'sign_in' },
    { name: 'exa', label: 'Exa', url: 'https://mcp.exa.ai/mcp/oauth', how: 'sign_in' },
  ]) {
    assert.deepEqual(PRESETS.find((p) => p.name === preset.name), preset);
  }
});
