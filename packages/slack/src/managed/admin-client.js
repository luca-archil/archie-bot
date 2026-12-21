// The only code that talks to Slack's app-management API. Every call goes through the `fetch` it is given, to one fixed host,
// by one method on a fixed list. Nothing here reads an environment variable or logs.
//
// An error carries exactly one flag: `refused` (nothing happened: Slack named an error, or told us to slow down) or `unknown`
// (it may have happened: a timeout, a lost connection, an answer that is not Slack's JSON, a 5xx, any redirect).
// No message holds a token, a secret or a response body.

const HOST = 'https://slack.com/api/';
const METHODS = Object.freeze(['apps.manifest.create', 'apps.manifest.update', 'apps.manifest.delete', 'apps.manifest.validate', 'oauth.v2.access', 'auth.revoke']);
const TIMEOUT_MS = 15_000;
const RETRY_CAP = 30;
const NAME = /^[a-z0-9_]{1,64}$/;

function failure(kind, code, more = {}) {
  const e = new Error(kind === 'refused' ? `slack refused: ${code}` : `slack outcome unknown: ${code}`);
  e.name = 'SlackAdminError';
  e[kind] = true;
  e.code = code;
  return Object.assign(e, more);
}

/**
 * @param {{ fetch: typeof fetch, token?: string, timeoutMs?: number }} o  `token`: the app configuration token, only for the manifest methods
 */
export function createAdminClient({ fetch: doFetch, token, timeoutMs = TIMEOUT_MS }) {
  if (typeof doFetch !== 'function') throw new TypeError('fetch is required');

  async function call(method, { body, form, auth = 'token' }) {
    if (!METHODS.includes(method)) throw new Error('that Slack method is not allowed');
    const headers = form
      ? { 'content-type': 'application/x-www-form-urlencoded' }
      : { 'content-type': 'application/json; charset=utf-8' };
    if (auth === 'token') {
      if (!token) throw new Error('no configuration token');
      headers.authorization = `Bearer ${token}`;
    } else if (auth) headers.authorization = auth;
    let res;
    try {
      res = await doFetch(`${HOST}${method}`, {
        method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        body: form ? new URLSearchParams(form).toString() : JSON.stringify(body ?? {}),
      });
    } catch (e) {
      throw failure('unknown', e?.name === 'TimeoutError' || e?.name === 'AbortError' ? 'timeout' : 'network');
    }
    if (res.redirected || (res.status >= 300 && res.status < 400)) throw failure('unknown', 'redirect');
    if (res.status === 429) {
      const wait = Number(res.headers?.get?.('retry-after'));
      throw failure('refused', 'ratelimited', { retryAfter: Number.isFinite(wait) && wait >= 0 ? Math.min(wait, RETRY_CAP) : RETRY_CAP });
    }
    if (res.status >= 500) throw failure('unknown', 'server_error');
    let json;
    try { json = await res.json(); } catch { throw failure('unknown', 'not_json'); }
    if (!json || typeof json !== 'object') throw failure('unknown', 'not_json');
    if (json.ok !== true) throw failure('refused', typeof json.error === 'string' && NAME.test(json.error) ? json.error : 'refused');
    return json;
  }

  const str = (v, what) => { if (typeof v !== 'string' || !v) throw failure('unknown', `bad_${what}`); return v; };
  const manifestText = (m) => JSON.stringify(m);

  return Object.freeze({
    async createApp({ manifest }) {
      const j = await call('apps.manifest.create', { body: { manifest: manifestText(manifest) } });
      const out = { appId: str(j.app_id, 'app_id'), oauthAuthorizeUrl: typeof j.oauth_authorize_url === 'string' ? j.oauth_authorize_url : null };
      // Not enumerable: JSON.stringify, spread, console.log and error text never show it.
      Object.defineProperty(out, 'credentials', { enumerable: false, value: Object.freeze({
        clientId: str(j.credentials?.client_id, 'credentials'), clientSecret: str(j.credentials?.client_secret, 'credentials'), signingSecret: str(j.credentials?.signing_secret, 'credentials'),
      }) });
      return out;
    },
    async updateApp({ appId, manifest }) { await call('apps.manifest.update', { body: { app_id: appId, manifest: manifestText(manifest) } }); return { ok: true }; },
    async deleteApp({ appId }) { await call('apps.manifest.delete', { body: { app_id: appId } }); return { ok: true }; },
    async validateManifest({ manifest }) { await call('apps.manifest.validate', { body: { manifest: manifestText(manifest) } }); return { ok: true }; },
    /** Slack documents no way to set an app's icon through its API. Refused until one is established and named here. */
    async setIcon() { throw failure('refused', 'icon_unsupported'); },
    async exchangeCode({ clientId, clientSecret, code, redirectUri }) {
      const j = await call('oauth.v2.access', {
        auth: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
        form: { code, ...(redirectUri ? { redirect_uri: redirectUri } : {}) },
      });
      const out = {
        ok: true, appId: str(j.app_id, 'app_id'), teamId: str(j.team?.id, 'team'), botUserId: str(j.bot_user_id, 'bot_user_id'),
        scopes: String(j.scope ?? '').split(',').filter(Boolean), isEnterpriseInstall: j.is_enterprise_install === true, installerUserId: str(j.authed_user?.id, 'user'),
        userScopes: String(j.authed_user?.scope ?? '').split(',').filter(Boolean),
      };
      Object.defineProperty(out, 'botToken', { enumerable: false, value: str(j.access_token, 'token') });
      return out;
    },
    async revoke({ token: botToken }) { await call('auth.revoke', { auth: `Bearer ${str(botToken, 'token')}`, form: {} }); return { ok: true }; },
    /** Whether an app made for this route exists. Slack documents no lookup, so the real client never proves anything. */
    async findApp() { throw failure('unknown', 'lookup_unsupported'); },
  });
}
