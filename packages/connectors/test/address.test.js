import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toolKey, toolName, toolUrl } from '../src/address.js';
import { isPublicIp, publicLookup } from '../src/safe-fetch.js';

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
    ['https://docs.archil.com/mcp', 'reserved_address'], ['https://API.GitHub.com/', 'reserved_address'], ['https://api.githubcopilot.com/mcp', 'reserved_address'], ['https://raw.githubusercontent.com/', 'reserved_address'],
    ['https://app.archie.chat/', 'reserved_address'],
  ]) assert.equal(code(() => toolUrl(url, { reserved: ['archie.chat'] })), want, url);
  assert.equal(code(() => toolUrl('https://notgithub.com/')), null, 'only whole names count');
});

test('names and keys', () => {
  assert.equal(toolName(' Linear '), 'linear');
  for (const n of ['', '1a', '../x', 'a/b', 'a b', 'a'.repeat(21)]) assert.equal(code(() => toolName(n)), 'bad_name', n);
  assert.equal(toolKey(' abc '), 'abc');
  for (const k of ['', 'a\nb: c', 'a b', 'é', 'x'.repeat(4001)]) assert.equal(code(() => toolKey(k)), 'bad_key');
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
