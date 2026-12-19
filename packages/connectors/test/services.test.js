// Real tools' sign-ins, as they answered on Dec 19, 2026 (their public metadata, read without signing in), played
// through our sign-in: no network. If a service changes, these say what archie would do, not whether it still works.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { toolUrl } from '../src/address.js';
import { createSignIn } from '../src/sign-in.js';

const json = (status, body, headers = {}) => ({ status, headers, text: typeof body === 'string' ? body : JSON.stringify(body) });

/** A service that answers these addresses with this, and anything else with a 404. */
function service(pages) {
  const calls = [];
  const fetch = async (url, o = {}) => {
    calls.push({ url, ...o });
    const page = pages[`${o.method ?? 'GET'} ${url}`];
    return page ? page(o) : json(404, 'Not Found');
  };
  return { calls, fetch };
}

const LINEAR = {
  'POST https://mcp.linear.app/mcp': () => json(401, { error: 'invalid_token' }, {
    'www-authenticate': 'Bearer realm="OAuth", resource_metadata="https://mcp.linear.app/.well-known/oauth-protected-resource/mcp", scope="read write"' }),
  'GET https://mcp.linear.app/.well-known/oauth-protected-resource/mcp': () => json(200, {
    resource: 'https://mcp.linear.app/mcp', authorization_servers: ['https://mcp.linear.app'], scopes_supported: ['read', 'write'], bearer_methods_supported: ['header'] }),
  'GET https://mcp.linear.app/.well-known/oauth-authorization-server': () => json(200, {
    issuer: 'https://mcp.linear.app', authorization_endpoint: 'https://mcp.linear.app/authorize', token_endpoint: 'https://mcp.linear.app/token',
    registration_endpoint: 'https://mcp.linear.app/register', scopes_supported: ['read', 'write', 'openid', 'email'], response_types_supported: ['code'],
    response_modes_supported: ['query'], grant_types_supported: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:jwt-bearer'],
    token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'], revocation_endpoint: 'https://mcp.linear.app/token',
    code_challenge_methods_supported: ['S256'], authorization_response_iss_parameter_supported: true, client_id_metadata_document_supported: true,
    resource: 'https://mcp.linear.app/mcp', resource_metadata: 'https://mcp.linear.app/.well-known/oauth-protected-resource/mcp' }),
  // Below here is made up: what a sign-in service answers by the spec. Never called for real, to register nothing at Linear.
  'POST https://mcp.linear.app/register': () => json(201, { client_id: 'made-up-client' }),
  'POST https://mcp.linear.app/token': () => json(200, { access_token: 'made-up-access', refresh_token: 'made-up-refresh', expires_in: 3600, token_type: 'Bearer' }),
};

test('Linear: archie registers itself, sends the person there with PKCE, checks they came back from Linear, and gets a token', async () => {
  assert.equal(toolUrl('https://mcp.linear.app/mcp').href, 'https://mcp.linear.app/mcp');
  const linear = service(LINEAR);
  const signIn = createSignIn({ fetch: linear.fetch, now: () => 0 });
  const found = await signIn.look('https://mcp.linear.app/mcp');
  assert.deepEqual(found, { open: false, signIn: { issuer: 'https://mcp.linear.app', says: true, authorize: 'https://mcp.linear.app/authorize',
    token: 'https://mcp.linear.app/token', register: 'https://mcp.linear.app/register', scopes: ['read', 'write'], resource: 'https://mcp.linear.app/mcp' } });

  const { url, state, pending } = await signIn.start(found.signIn, { redirectUri: 'https://archie.example.com/tools/callback' });
  const registered = JSON.parse(linear.calls.find((c) => c.url.endsWith('/register')).body);
  assert.deepEqual(registered.redirect_uris, [pending.redirectUri]);
  assert.match(pending.redirectUri, /^https:\/\/archie\.example\.com\/tools\/callback\/[\w-]{22}$/, 'the way back the web app serves');
  assert.equal(registered.token_endpoint_auth_method, 'none');
  const q = new URL(url).searchParams;
  assert.equal(`${new URL(url).origin}${new URL(url).pathname}`, 'https://mcp.linear.app/authorize');
  assert.deepEqual(Object.fromEntries(['response_type', 'client_id', 'redirect_uri', 'state', 'resource', 'code_challenge_method', 'scope'].map((k) => [k, q.get(k)])), {
    response_type: 'code', client_id: 'made-up-client', redirect_uri: pending.redirectUri, state, resource: 'https://mcp.linear.app/mcp', code_challenge_method: 'S256', scope: 'read write' });
  assert.equal(q.get('code_challenge'), createHash('sha256').update(pending.verifier).digest('base64url'));

  assert.ok(signIn.from(pending, { redirectUri: pending.redirectUri, iss: 'https://mcp.linear.app' }), 'Linear says iss, and it is its issuer');
  assert.ok(!signIn.from(pending, { redirectUri: pending.redirectUri, iss: 'https://mcp.linear.app/' }));
  assert.ok(!signIn.from(pending, { redirectUri: pending.redirectUri, iss: null }));

  const { secret, expiresAt } = await signIn.finish(pending, 'the-code');
  const swap = new URLSearchParams(linear.calls.at(-1).body);
  assert.deepEqual([swap.get('grant_type'), swap.get('code'), swap.get('code_verifier'), swap.get('resource')], ['authorization_code', 'the-code', pending.verifier, 'https://mcp.linear.app/mcp']);
  assert.deepEqual([secret.access, secret.refresh, expiresAt.getTime()], ['made-up-access', 'made-up-refresh', 3600_000]);
});

const GITHUB = {
  'POST https://api.githubcopilot.com/mcp/': () => json(401, 'unauthorized', {
    'www-authenticate': 'Bearer error="invalid_request", error_description="No access token was provided in this request", resource_metadata="https://api.githubcopilot.com/.well-known/oauth-protected-resource/mcp/"' }),
  'GET https://api.githubcopilot.com/.well-known/oauth-protected-resource/mcp/': () => json(200, {
    resource: 'https://api.githubcopilot.com/mcp', authorization_servers: ['https://github.com/login/oauth'],
    scopes_supported: ['repo', 'read:org', 'read:user', 'user:email', 'read:packages', 'write:packages', 'read:project', 'project', 'gist', 'notifications'],
    bearer_methods_supported: ['header'], resource_name: 'GitHub MCP Server' }),
  'GET https://github.com/.well-known/oauth-authorization-server/login/oauth': () => json(200, {
    issuer: 'https://github.com/login/oauth', authorization_endpoint: 'https://github.com/login/oauth/authorize', token_endpoint: 'https://github.com/login/oauth/access_token',
    response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:device_code'],
    code_challenge_methods_supported: ['S256'], device_authorization_endpoint: 'https://github.com/login/device/code', authorization_response_iss_parameter_supported: true,
    scopes_supported: ['offline_access'] }),
};

test('GitHub: its address is one archie keeps for itself, and its sign-in only takes apps it already knows', async () => {
  assert.throws(() => toolUrl('https://api.githubcopilot.com/mcp/'), { code: 'reserved_address' });
  const github = service(GITHUB);
  const signIn = createSignIn({ fetch: github.fetch });
  const found = await signIn.look('https://api.githubcopilot.com/mcp/');
  assert.equal(found.signIn.register, null, 'no registration endpoint');
  assert.equal(found.signIn.says, true);
  await assert.rejects(signIn.start(found.signIn, { redirectUri: 'https://archie.example.com/tools/callback' }), { code: 'no_sign_in' });
  assert.ok(!github.calls.some((c) => c.url.includes('/register')));
});
