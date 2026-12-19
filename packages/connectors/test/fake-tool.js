// A tool with a sign-in, as answers to safeFetch: no network. Tokens are made up and counted.
import { createHash } from 'node:crypto';

export function fakeTool({ host = 'mcp.notes.dev', as = 'login.notes.dev', expiresIn = 3600, register = true, refuse = false, about = {}, service = {} } = {}) {
  const f = { calls: [], down: false, refuse: null, n: 0, expiresIn, refreshToken: null, access: null, challenge: null, duringToken: null };
  const json = (status, body, headers = {}) => ({ status, headers, text: JSON.stringify(body) });
  f.fetch = async (url, o = {}) => {
    f.calls.push({ url, ...o });
    if (f.down) throw new Error('connect ECONNREFUSED');
    const u = new URL(url);
    if (u.hostname === 'open.docs.dev') return json(200, {});
    if (u.hostname === 'keyed.docs.dev') return json(401, {});
    if (u.hostname === host && u.pathname === '/mcp') return json(401, {}, { 'www-authenticate': `Bearer resource_metadata="https://${host}/about"` });
    if (u.hostname === host && u.pathname === '/about') return json(200, { resource: `https://${host}/mcp`, authorization_servers: [`https://${as}`], scopes_supported: ['read'], ...about });
    if (u.href === `https://${as}/.well-known/oauth-authorization-server`) {
      return json(200, { issuer: `https://${as}`, authorization_endpoint: `https://${as}/authorize`, token_endpoint: `https://${as}/token`, authorization_response_iss_parameter_supported: true, ...(register ? { registration_endpoint: `https://${as}/register` } : {}), ...service });
    }
    if (u.pathname === '/register') return refuse ? json(403, { error: 'invalid_client_metadata' }) : json(201, { client_id: 'client-1' });
    if (u.pathname === '/token') {
      const q = new URLSearchParams(o.body);
      if (f.duringToken) await f.duringToken();
      if (f.refuse) return json(f.refuse.status, { error: f.refuse.error });
      if (q.get('grant_type') === 'authorization_code') {
        if (q.get('code') !== 'good' || createHash('sha256').update(q.get('code_verifier')).digest('base64url') !== f.challenge) return json(400, { error: 'invalid_grant' });
      } else if (q.get('refresh_token') !== f.refreshToken) return json(400, { error: 'invalid_grant' });
      f.n += 1;
      f.refreshToken = `refresh-${f.n}`;
      return json(200, { access_token: f.access ?? `access-${f.n}`, refresh_token: f.refreshToken, expires_in: f.expiresIn });
    }
    return json(404, {});
  };
  /** The person signs in on the tool's page: what it sends them back with. */
  f.signIn = (to) => { const q = new URL(to).searchParams; f.challenge = q.get('code_challenge'); return { state: q.get('state'), code: 'good', redirectUri: q.get('redirect_uri'), iss: `https://${as}` }; };
  return f;
}
