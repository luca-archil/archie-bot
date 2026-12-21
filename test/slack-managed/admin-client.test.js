// Step B acceptance tests for the Slack admin client, written ahead from notes/feat-slack-managed-apps/step-B-interfaces.md
// (not from code). They use their own stub fetch, so they do not depend on the fake admin. Skipped until admin-client.js lands.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { load } from './support.js';

const { skip, mod: { createAdminClient } } = await load('admin-client');
const TOKEN = 'xoxe-1-QA-TOKEN-NEVER-PRINT';
const SECRET = 'qa-client-secret-never-print';
const SIGNING = 'qa-signing-secret-never-print';
const manifest = { display_information: { name: 'qa bot' } };

/** A stub fetch: replies from a queue (a function throws or returns a Response-like) and records every request. */
function stub(...replies) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const next = replies.length > 1 ? replies.shift() : replies[0];
    if (typeof next === 'function') return next(url, init);
    return reply(next);
  };
  return { fetch, calls };
}
function reply(body, { status = 200, headers = {} } = {}) {
  return { ok: status >= 200 && status < 300, status, headers: new Headers(headers), json: async () => body, text: async () => JSON.stringify(body) };
}
const created = { ok: true, app_id: 'A0QA', credentials: { client_id: 'c1', client_secret: SECRET, signing_secret: SIGNING },
  oauth_authorize_url: 'https://slack.com/oauth/v2/authorize?client_id=c1' };

describe('slack managed: admin client', { skip }, () => {
  test('exposes only the seven allowed calls', () => {
    const admin = createAdminClient({ fetch: stub(created).fetch, token: TOKEN });
    assert.deepEqual(Object.keys(admin).sort(), ['createApp', 'deleteApp', 'exchangeCode', 'revoke', 'setIcon', 'updateApp', 'validateManifest']);
    assert.throws(() => { admin.postMessage = () => {}; }); // frozen: a caller cannot add a method
  });

  test('every request goes to https://slack.com/api/, with the token, no redirects and a timeout', async () => {
    const { fetch, calls } = stub(created);
    const admin = createAdminClient({ fetch, token: TOKEN });
    await admin.createApp({ manifest });
    assert.equal(calls.length, 1);
    const url = new URL(calls[0].url);
    assert.equal(url.protocol, 'https:'); assert.equal(url.hostname, 'slack.com'); assert.match(url.pathname, /^\/api\/apps\.manifest\.create$/);
    assert.equal(calls[0].init.redirect, 'error');
    assert.ok(calls[0].init.signal, 'a timeout signal is passed');
    assert.match(String(calls[0].init.headers?.authorization ?? calls[0].init.headers?.Authorization ?? ''), /^Bearer /);
  });

  test('createApp returns the ids and credentials, and an authorize link only on slack.com', async () => {
    const admin = createAdminClient({ fetch: stub({ ...created, oauth_authorize_url: 'https://evil.example/steal' }).fetch, token: TOKEN });
    const made = await admin.createApp({ manifest });
    assert.equal(made.appId, 'A0QA');
    assert.equal(made.credentials.clientId, 'c1');
    assert.equal(made.credentials.clientSecret, SECRET);
    assert.equal(made.credentials.signingSecret, SIGNING);
    assert.ok(!made.oauthAuthorizeUrl || new URL(made.oauthAuthorizeUrl).hostname === 'slack.com', 'a link to another host is ignored');
  });

  test('credentials do not show in JSON or in a log line', async () => {
    const admin = createAdminClient({ fetch: stub(created).fetch, token: TOKEN });
    const made = await admin.createApp({ manifest });
    for (const text of [JSON.stringify(made), inspect(made, { depth: 5 })]) {
      assert.ok(!text.includes(SECRET) && !text.includes(SIGNING));
    }
  });

  test('there is no host option: a host passed in is ignored and calls still go to slack.com', async () => {
    const { fetch, calls } = stub(created);
    const admin = createAdminClient({ fetch, token: TOKEN, host: 'evil.example' });
    await admin.createApp({ manifest });
    assert.equal(new URL(calls[0].url).hostname, 'slack.com');
  });

  test('Slack saying no is "refused": nothing happened', async () => {
    const admin = createAdminClient({ fetch: stub({ ok: false, error: 'name_taken' }).fetch, token: TOKEN });
    await assert.rejects(admin.createApp({ manifest }), (e) => e.refused === true && !e.unknown);
  });

  test('a network failure, a timeout and a server error are "unknown": it might have happened', async () => {
    for (const next of [() => { throw new TypeError('fetch failed'); }, () => { throw Object.assign(new Error('aborted'), { name: 'TimeoutError' }); }, () => reply({}, { status: 502 })]) {
      const admin = createAdminClient({ fetch: stub(next).fetch, token: TOKEN });
      await assert.rejects(admin.createApp({ manifest }), (e) => e.unknown === true && !e.refused);
    }
  });

  test('a redirect is not followed and counts as unknown on a write', async () => {
    const { fetch, calls } = stub(() => { throw new TypeError('redirect mode is set to error'); });
    const admin = createAdminClient({ fetch, token: TOKEN });
    await assert.rejects(admin.updateApp({ appId: 'A0QA', manifest }), (e) => e.unknown === true);
    assert.equal(calls.length, 1);
  });

  test('a 429 is refused with retryAfter, since nothing happened', async () => {
    const admin = createAdminClient({ fetch: stub(() => reply({ ok: false, error: 'ratelimited' }, { status: 429, headers: { 'retry-after': '3' } })).fetch, token: TOKEN });
    await assert.rejects(admin.createApp({ manifest }), (e) => e.refused === true && Number(e.retryAfter) === 3);
  });

  test('no error carries a token or a secret, in its message, its fields or its inspected form', async () => {
    const leak = () => { throw new Error(`request failed: Authorization: Bearer ${TOKEN} client_secret=${SECRET}`); };
    const admin = createAdminClient({ fetch: stub(leak).fetch, token: TOKEN });
    for (const call of [() => admin.createApp({ manifest }), () => admin.exchangeCode({ clientId: 'c1', clientSecret: SECRET, code: 'code', redirectUri: 'https://x.example/cb' }), () => admin.revoke({ token: TOKEN })]) {
      await assert.rejects(call(), (e) => {
        const text = [e.message, JSON.stringify(e), inspect(e, { depth: 5 })].join('\n');
        assert.ok(!text.includes(TOKEN) && !text.includes(SECRET), 'a secret leaked into an error');
        return true;
      });
    }
  });

  test('exchangeCode returns the grant fields and sends the secret only in the request body or Basic header', async () => {
    const { fetch, calls } = stub({ ok: true, app_id: 'A0QA', team: { id: 'T1' }, bot_user_id: 'U0BOT', access_token: 'xoxb-qa-bot-token',
      scope: 'chat:write,im:history', is_enterprise_install: false, authed_user: { id: 'U1' } });
    const admin = createAdminClient({ fetch, token: TOKEN });
    const got = await admin.exchangeCode({ clientId: 'c1', clientSecret: SECRET, code: 'code', redirectUri: 'https://x.example/cb' });
    assert.deepEqual({ appId: got.appId, teamId: got.teamId, botUserId: got.botUserId, isEnterpriseInstall: got.isEnterpriseInstall, installerUserId: got.installerUserId },
      { appId: 'A0QA', teamId: 'T1', botUserId: 'U0BOT', isEnterpriseInstall: false, installerUserId: 'U1' });
    assert.deepEqual([...got.scopes].sort(), ['chat:write', 'im:history']);
    assert.ok(!calls[0].url.includes(SECRET) && !calls[0].url.includes('code='), 'no secret or code in the URL');
  });

  test('a refused exchangeCode (invalid or replayed code) is "refused"', async () => {
    const admin = createAdminClient({ fetch: stub({ ok: false, error: 'invalid_code' }).fetch, token: TOKEN });
    await assert.rejects(admin.exchangeCode({ clientId: 'c1', clientSecret: SECRET, code: 'used', redirectUri: 'https://x.example/cb' }), (e) => e.refused === true);
  });

  test('setIcon sends only the bytes it was given for that app', async () => {
    const { fetch, calls } = stub({ ok: true });
    const admin = createAdminClient({ fetch, token: TOKEN });
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    assert.deepEqual(await admin.setIcon({ appId: 'A0QA', png }), { ok: true });
    assert.equal(calls.length, 1);
    assert.match(new URL(calls[0].url).pathname, /\/api\/apps\.icon\.set$/);
    await assert.rejects(admin.setIcon({ appId: 'A0QA', png: 'not bytes' }));
  });
});
