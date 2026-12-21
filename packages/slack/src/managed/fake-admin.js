// A stand-in for Slack's app-management API, for tests and local tries. Its rules come from Slack's docs and have not been
// compared with a real workspace. Pass `fetch` to createAdminClient; `admin` is a ready client that also answers findApp.
import { createHash, randomBytes } from 'node:crypto';
import { createAdminClient } from './admin-client.js';

const WORKSPACE = 'T0FAKE01';
const BOT_SCOPES = ['assistant:write', 'chat:write', 'im:history'];

/**
 * script(next): the outcome of the next call, once each, in order: 'ok', { slack: 'name_taken' } (refused, nothing happened),
 * 'timeout' (unknown; a create did happen), 'lost' (unknown; nothing happened), { status: 429, retryAfter: 1 },
 * { redirect: 'https://evil.example' } (unknown; the change did happen), { status: 502 } (unknown; nothing happened).
 * An exchange may also be scripted as { exchange: { teamId, userId, scopes, orgWide } }, which changes what the next one returns.
 */
export function createFakeAdmin({ configToken = 'xoxe-fake-config', workspaceId = WORKSPACE, appIdFor = (n) => `A0FAKE${String(n).padStart(2, '0')}` } = {}) {
  const requests = []; // { method, path, hasAuth, body }: bodies never hold a secret or a token
  const apps = new Map(); // appId -> { manifest, routeId, iconDigest, deleted, installed: false | { teamId, userId, scopes } }
  const queue = [];
  const codes = new Map(); // code -> { appId, used }
  const secrets = new Map(); // appId -> { clientId, clientSecret }
  const tokens = new Map(); // bot token -> { appId, teamId, botUserId }
  let n = 0;

  const reply = (json, { status = 200, headers = {}, redirected = false } = {}) => ({
    status, redirected, headers: { get: (k) => headers[String(k).toLowerCase()] ?? null }, json: async () => json,
  });
  const routeOf = (manifest) => /\/events\/([a-z0-9]+)$/.exec(manifest?.settings?.event_subscriptions?.request_url ?? '')?.[1] ?? null;
  const parse = (init) => { try { return JSON.parse(init.body); } catch { return Object.fromEntries(new URLSearchParams(init.body)); } };

  async function fetch(url, init = {}) {
    if (init.redirect !== 'error') throw new Error('fake admin: the client must not follow redirects');
    const u = new URL(url);
    if (u.origin !== 'https://slack.com' || !u.pathname.startsWith('/api/')) throw new Error('fake admin: a call went to another host');
    const method = u.pathname.slice(5);
    const body = parse(init);
    const auth = init.headers?.authorization ?? '';
    requests.push({ method, path: u.pathname, hasAuth: auth !== '', body: { ...body, ...(body.manifest ? { manifest: '[manifest]' } : {}), code: body.code ? '[code]' : undefined, ...(body.token ? { token: '[token]' } : {}), ...(body.client_secret ? { client_secret: '[secret]' } : {}) } });
    const next = queue.shift();
    if (next === 'lost') throw new TypeError('fetch failed');
    if (next && typeof next === 'object' && next.status === 429) return reply({ ok: false, error: 'ratelimited' }, { status: 429, headers: { 'retry-after': String(next.retryAfter ?? 1) } });
    if (next && typeof next === 'object' && next.status >= 500) return reply({ ok: false }, { status: next.status });
    if (next && typeof next === 'object' && next.slack) return reply({ ok: false, error: next.slack });

    const configCall = method.startsWith('apps.manifest.');
    if (configCall && auth !== `Bearer ${configToken}`) return reply({ ok: false, error: 'invalid_auth' });
    let out;
    if (method === 'apps.manifest.validate') {
      out = { ok: true };
    } else if (method === 'apps.manifest.create') {
      const manifest = JSON.parse(body.manifest);
      if ([...apps.values()].some((a) => !a.deleted && a.manifest.display_information?.name === manifest.display_information?.name)) return reply({ ok: false, error: 'name_taken' });
      const appId = appIdFor(++n);
      const clientId = `${n}${'1'.repeat(8)}.${n}${'2'.repeat(8)}`;
      const clientSecret = randomBytes(8).toString('hex');
      apps.set(appId, { manifest, routeId: routeOf(manifest), iconDigest: null, deleted: false, installed: false });
      secrets.set(appId, { clientId, clientSecret });
      out = { ok: true, app_id: appId, credentials: { client_id: clientId, client_secret: clientSecret, signing_secret: randomBytes(8).toString('hex'), verification_token: 'unused' }, oauth_authorize_url: `https://slack.com/oauth/v2/authorize?client_id=${clientId}` };
    } else if (method === 'apps.manifest.update') {
      const a = apps.get(body.app_id);
      if (!a || a.deleted) return reply({ ok: false, error: 'app_not_found' });
      a.manifest = JSON.parse(body.manifest); a.routeId = routeOf(a.manifest);
      out = { ok: true };
    } else if (method === 'apps.manifest.delete') {
      const a = apps.get(body.app_id);
      if (!a || a.deleted) return reply({ ok: false, error: 'app_not_found' });
      a.deleted = true; a.installed = false;
      out = { ok: true };
    } else if (method === 'oauth.v2.access') {
      const c = codes.get(body.code);
      const [id, secret] = Buffer.from(auth.replace(/^Basic /, ''), 'base64').toString().split(':');
      if (!c || c.used) return reply({ ok: false, error: 'invalid_code' });
      const known = secrets.get(c.appId);
      if (known?.clientId !== id || known?.clientSecret !== secret) return reply({ ok: false, error: 'bad_client_secret' });
      c.used = true;
      const o = (next && typeof next === 'object' && next.exchange) || {};
      const grant = { teamId: o.teamId ?? workspaceId, userId: o.userId ?? 'U0ADMIN1', scopes: o.scopes ?? BOT_SCOPES };
      const a = apps.get(c.appId);
      if (!a || a.deleted) return reply({ ok: false, error: 'app_not_found' });
      a.installed = grant;
      const botUserId = `U0BOT${String(n).padStart(3, '0')}`;
      const token = `xoxb-fake-${randomBytes(4).toString('hex')}`;
      tokens.set(token, { appId: c.appId, teamId: grant.teamId, botUserId, botId: `B0${botUserId.slice(-4)}` });
      out = { ok: true, app_id: c.appId, team: { id: grant.teamId }, bot_user_id: botUserId, access_token: token, token_type: o.userToken ? 'user' : 'bot',
        scope: grant.scopes.join(','), is_enterprise_install: o.orgWide === true, authed_user: { id: grant.userId, ...(o.userToken ? { access_token: 'xoxp-fake', scope: 'identity.basic' } : {}) } };
    } else if (method === 'auth.revoke') {
      const t = tokens.get(auth.replace(/^Bearer /, ''));
      if (!t) return reply({ ok: false, error: 'invalid_auth' });
      tokens.delete(auth.replace(/^Bearer /, ''));
      out = { ok: true, revoked: true };
    } else if (method === 'auth.test') {
      const t = tokens.get(auth.replace(/^Bearer /, ''));
      if (!t) return reply({ ok: false, error: 'invalid_auth' });
      out = { ok: true, team_id: t.teamId, user_id: t.botUserId, bot_id: t.botId }; // a workspace bot's reply, as Slack documents it: no enterprise field
    } else if (method === 'apps.uninstall') {
      const t = tokens.get(auth.replace(/^Bearer /, ''));
      if (!t) return reply({ ok: false, error: 'invalid_auth' });
      const known = secrets.get(t.appId);
      if (known?.clientId !== body.client_id || known?.clientSecret !== body.client_secret) return reply({ ok: false, error: 'bad_client_secret' });
      for (const [k, v] of tokens) if (v.appId === t.appId) tokens.delete(k);
      apps.get(t.appId).installed = false;
      out = { ok: true };
    } else {
      return reply({ ok: false, error: 'unknown_method' });
    }
    if (next === 'timeout') { const e = new Error('timed out'); e.name = 'TimeoutError'; throw e; }
    if (next && typeof next === 'object' && next.redirect) return reply({ ok: false }, { status: 302, redirected: true });
    return reply(out);
  }

  const fake = {
    fetch, requests, apps, configToken, workspaceId,
    script: (...outcomes) => { queue.push(...outcomes); },
    /** A one-use authorization code for an app, as if its admin had just clicked Allow. */
    code(appId) { const c = randomBytes(6).toString('hex'); codes.set(c, { appId, used: false }); return c; },
    secretsOf: (appId) => secrets.get(appId),
    digest: (png) => createHash('sha256').update(png).digest('hex'),
  };
  const client = createAdminClient({ fetch, token: configToken });
  /** A ready client, and a lookup by route that the real one cannot do: it can prove absence. */
  fake.tokens = tokens;
  fake.admin = Object.freeze({
    ...client,
    canSetIcon: true,
    async setIcon({ appId, png }) { const a = apps.get(appId); if (!a) { const e = new Error('slack refused: app_not_found'); e.refused = true; throw e; } a.iconDigest = fake.digest(png); return { ok: true }; },
    async findApp({ routeId }) {
      const hit = [...apps.entries()].find(([, a]) => a.routeId === routeId && !a.deleted);
      return hit ? { found: true, appId: hit[0] } : { found: false };
    },
  });
  return fake;
}
