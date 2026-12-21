// The only code that talks to Slack's app-management API. Every call goes through the `fetch` it is given, to one fixed host,
// by one method on a fixed list. Nothing here reads an environment variable or logs.
//
// An error carries exactly one flag: `refused` (nothing happened: Slack named an error, or told us to slow down) or `unknown`
// (it may have happened: a timeout, a lost connection, an answer that is not Slack's JSON, a 5xx, any redirect).
// No message holds a token, a secret or a response body.

const HOST = 'https://slack.com/api/';
const METHODS = Object.freeze(['apps.manifest.create', 'apps.manifest.update', 'apps.manifest.delete', 'apps.manifest.validate', 'oauth.v2.access', 'auth.revoke', 'auth.test', 'apps.uninstall']);
// Only these Slack error names mean "nothing happened". Any other name (fatal_error, internal_error, service_unavailable, ...) may follow a write.
const DEFINITE = new Set(['invalid_auth', 'not_authed', 'token_revoked', 'token_expired', 'account_inactive', 'not_allowed_token_type', 'missing_scope', 'name_taken',
  'app_not_found', 'invalid_manifest', 'invalid_arguments', 'invalid_arg_name', 'invalid_form_data', 'invalid_post_type', 'invalid_code', 'bad_client_secret', 'bad_redirect_uri',
  'invalid_client_id', 'code_already_used', 'ratelimited', 'access_denied', 'no_permission', 'team_access_not_granted', 'invalid_app_id']);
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
    if (!json || typeof json !== 'object' || typeof json.ok !== 'boolean') throw failure('unknown', 'not_json');
    if (json.ok !== true) {
      const name = typeof json.error === 'string' && NAME.test(json.error) ? json.error : 'unnamed';
      throw failure(DEFINITE.has(name) ? 'refused' : 'unknown', name);
    }
    return json;
  }

  const str = (v, what) => { if (typeof v !== 'string' || !v) throw failure('unknown', `bad_${what}`); return v; };
  const manifestText = (m) => JSON.stringify(m);

  return Object.freeze({
    async createApp({ manifest }) {
      const j = await call('apps.manifest.create', { body: { manifest: manifestText(manifest) } });
      // The app's id is trustworthy on its own: it is returned even when the secrets are missing or malformed (then credentials is null),
      // so the manager can record it before anything else can fail.
      const out = { appId: str(j.app_id, 'app_id') };
      const c = j.credentials;
      const ok = c && [c.client_id, c.client_secret, c.signing_secret].every((v) => typeof v === 'string' && v);
      // Not enumerable: JSON.stringify, spread, console.log and error text never show it.
      Object.defineProperty(out, 'credentials', { enumerable: false, value: ok
        ? Object.freeze({ clientId: c.client_id, clientSecret: c.client_secret, signingSecret: c.signing_secret }) : null });
      return out;
    },
    async updateApp({ appId, manifest }) { await call('apps.manifest.update', { body: { app_id: appId, manifest: manifestText(manifest) } }); return { ok: true }; },
    async deleteApp({ appId }) { await call('apps.manifest.delete', { body: { app_id: appId } }); return { ok: true }; },
    async validateManifest({ manifest }) { await call('apps.manifest.validate', { body: { manifest: manifestText(manifest) } }); return { ok: true }; },
    /** Not established for the manager's credential: the manager refuses an approved icon before its first change while this is false. */
    canSetIcon: false,
    async setIcon() { throw failure('refused', 'icon_unsupported'); },
    async exchangeCode({ clientId, clientSecret, code, redirectUri }) {
      const j = await call('oauth.v2.access', {
        auth: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
        form: { code, ...(redirectUri ? { redirect_uri: redirectUri } : {}) },
      });
      const out = {
        ok: true, appId: str(j.app_id, 'app_id'), teamId: str(j.team?.id, 'team'), botUserId: str(j.bot_user_id, 'bot_user_id'),
        scopes: String(j.scope ?? '').split(',').filter(Boolean), installerUserId: str(j.authed_user?.id, 'user'),
        // Anything but an explicit `false` is treated as an organization-wide install, and any user credential or scope as not bot-only.
        isEnterpriseInstall: j.is_enterprise_install !== false || (j.enterprise !== null && j.enterprise !== undefined),
        botOnly: j.token_type === 'bot' && !j.authed_user?.access_token && !String(j.authed_user?.scope ?? '') && !j.authed_user?.token_type,
        userScopes: String(j.authed_user?.scope ?? '').split(',').filter(Boolean),
      };
      Object.defineProperty(out, 'botToken', { enumerable: false, value: str(j.access_token, 'token') });
      return out;
    },
    /** Revokes one token. It does NOT uninstall the app: Slack keeps the bot installed. Only for a token this attempt was just given. */
    async revoke({ token: botToken }) {
      const j = await call('auth.revoke', { auth: `Bearer ${str(botToken, 'token')}`, form: {} });
      if (j.revoked !== true) throw failure('unknown', 'not_revoked');
      return { ok: true };
    },
    /** Removes the app from the workspace (Slack's apps.uninstall, with the app's own credentials). Only `ok: true` proves it. */
    async uninstall({ token: botToken, clientId, clientSecret }) {
      await call('apps.uninstall', { auth: `Bearer ${str(botToken, 'token')}`, form: { client_id: str(clientId, 'client_id'), client_secret: str(clientSecret, 'client_secret') } });
      return { ok: true };
    },
    /** What Slack says a bot token belongs to. A workspace bot reply names the team, the bot user and the bot; it does not say whether it is org-wide. */
    async authTest({ token: botToken }) {
      const j = await call('auth.test', { auth: `Bearer ${str(botToken, 'token')}`, form: {} });
      return { teamId: str(j.team_id, 'team'), botUserId: str(j.user_id, 'user'), botId: str(j.bot_id, 'bot'), orgWide: j.is_enterprise_install === true };
    },
    /** Whether an app made for this route exists. Slack documents no lookup, so the real client never proves anything. */
    async findApp() { throw failure('unknown', 'lookup_unsupported'); },
  });
}
