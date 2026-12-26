// "Sign in with Slack" and Discord's OAuth, used only to learn which account the person at the browser has. The
// access token is used for that one request and dropped.
// Client secrets go in an HTTP Basic header, so a deployment can keep them out of the app and add them at egress.

const SLACK = {
  authorize: 'https://slack.com/openid/connect/authorize',
  token: 'https://slack.com/api/openid.connect.token',
  me: 'https://slack.com/api/openid.connect.userInfo',
};
const DISCORD = {
  authorize: 'https://discord.com/oauth2/authorize',
  token: 'https://discord.com/api/oauth2/token',
  me: 'https://discord.com/api/users/@me',
};

/**
 * @param {{ redirectUri: string, slack?: { clientId: string|null, clientSecret?: string|null },
 *   discord?: { clientId: string|null, clientSecret?: string|null }, fetch?: typeof globalThis.fetch }} o
 */
export function createOAuth({ redirectUri, slack, discord, fetch = globalThis.fetch }) {
  const apps = { slack: { ...SLACK, ...slack }, discord: { ...DISCORD, ...discord } };
  const ask = async (url, init) => {
    const res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(10_000) });
    const body = await res.json().catch(() => null);
    // Only the status is kept: an error body could repeat the code we sent.
    if (!res.ok || !body || typeof body !== 'object' || body.ok === false) throw new Error(`sign-in provider answered HTTP ${res.status}`);
    return body;
  };
  return {
    configured: (surface) => !!(apps[surface]?.clientId && apps[surface].clientSecret),

    authorizeUrl(surface, { state, workspaceId }) {
      const url = new URL(apps[surface].authorize);
      const params = { response_type: 'code', client_id: apps[surface].clientId, redirect_uri: redirectUri, state,
        ...(surface === 'slack' ? { scope: 'openid profile', ...(workspaceId ? { team: workspaceId } : {}) } : { scope: 'identify' }) };
      for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
      return url.href;
    },

    /**
     * `name` is what we call them; `account` tells them which account it is (a display name can be anyone's).
     * @returns {Promise<{ workspaceId: string, externalUserId: string, name: string|null, account: string|null }>}
     */
    async identify(surface, code) {
      const app = apps[surface];
      const { access_token: access } = await ask(app.token, {
        method: 'POST',
        headers: { authorization: `Basic ${Buffer.from(`${app.clientId}:${app.clientSecret}`).toString('base64')}` },
        body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri }),
      });
      if (typeof access !== 'string' || !access) throw new Error('sign-in provider gave no token');
      const me = await ask(app.me, { headers: { authorization: `Bearer ${access}` } });
      const [workspaceId, externalUserId, name, account] = surface === 'slack'
        ? [me['https://slack.com/team_id'], me['https://slack.com/user_id'], me.name,
          `${String(me.name ?? '').slice(0, 40)} (${me['https://slack.com/team_domain'] ?? me['https://slack.com/team_id']}, ${me['https://slack.com/user_id']})`.trim()]
        : ['', me.id, me.global_name ?? me.username, me.username];
      if (typeof externalUserId !== 'string' || !externalUserId || typeof workspaceId !== 'string') throw new Error('sign-in provider named no account');
      const text = (v) => (typeof v === 'string' ? v.slice(0, 80) : null);
      return { workspaceId, externalUserId, name: text(name), account: text(account) };
    },
  };
}
