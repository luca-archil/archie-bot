// Signing in to a tool, as the MCP authorization spec has it: find its sign-in service, register there, send the
// person with PKCE, and swap the code they come back with for tokens. Nothing here is logged; errors carry the
// service's status and its short error code, never what it was sent.
import { createHash, randomBytes } from 'node:crypto';
import { publicUrl, ToolError } from './address.js';

const b64 = (b) => Buffer.from(b).toString('base64url');
const parse = (text) => { try { const j = JSON.parse(text); return j && typeof j === 'object' ? j : {}; } catch { return {}; } };
const code = (j) => (/^[a-z_]{1,40}$/.test(j.error ?? '') ? `: ${j.error}` : '');
const same = (a, b) => String(a).replace(/\/$/, '') === String(b).replace(/\/$/, '');

/** Where a sign-in service sends them back to: its own way for each, so a code from one is never taken to another. */
export const wayBack = (base, issuer) => `${base}/${b64(createHash('sha256').update(issuer).digest()).slice(0, 22)}`;

/** @param {{ fetch: typeof import('./safe-fetch.js').safeFetch, now?: () => number }} o */
export function createSignIn({ fetch, now = Date.now }) {
  async function getJson(url) {
    try {
      const r = await fetch(url, { headers: { accept: 'application/json' } });
      return r.status === 200 ? parse(r.text) : null;
    } catch { return null; }
  }

  /** What a tool answers to someone without a key: { open: true }, { signIn } or { signIn: null } (wants a key). */
  async function look(url) {
    const u = new URL(url);
    let r;
    try {
      r = await fetch(u.href, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'archie', version: '1' } } }) });
    } catch { throw new ToolError('no_answer', "That address didn't answer."); }
    if (r.status === 200) return { open: true, signIn: null };
    if (r.status !== 401 && r.status !== 403) throw new ToolError('not_a_tool', `That address isn't a tool archie can use (it answered ${r.status}).`);
    const path = u.pathname.replace(/\/$/, '');
    const named = /resource_metadata="([^"]+)"/.exec(r.headers['www-authenticate'] ?? '')?.[1];
    const about = (named && await getJson(named)) || await getJson(`${u.origin}/.well-known/oauth-protected-resource${path}`)
      || await getJson(`${u.origin}/.well-known/oauth-protected-resource`);
    // The tokens are for this tool only: it can't have us ask for another one's, also not one at the same host.
    if (about?.resource && !covers(about.resource, u)) return { open: false, signIn: null };
    const issuer = (() => { try { return publicUrl(about?.authorization_servers?.[0] ?? u.origin); } catch { return null; } })();
    if (!issuer) return { open: false, signIn: null };
    const at = issuer.pathname.replace(/\/$/, '');
    for (const where of new Set([`${issuer.origin}/.well-known/oauth-authorization-server${at}`, `${issuer.origin}/.well-known/openid-configuration${at}`,
      `${issuer.origin}${at}/.well-known/openid-configuration`])) {
      const as = await getJson(where);
      if (!as?.authorization_endpoint || !as.token_endpoint || !same(as.issuer, issuer.href)) continue;
      try { for (const k of ['authorization_endpoint', 'token_endpoint', 'registration_endpoint']) if (as[k]) publicUrl(as[k]); } catch { return { open: false, signIn: null }; }
      return { open: false, signIn: { issuer: as.issuer, says: as.authorization_response_iss_parameter_supported === true, authorize: as.authorization_endpoint, token: as.token_endpoint, register: as.registration_endpoint ?? null,
        scopes: Array.isArray(about?.scopes_supported) ? about.scopes_supported.filter((s) => typeof s === 'string') : [], resource: about?.resource ?? u.href } };
    }
    return { open: false, signIn: null };
  }

  /**
   * @param {object} signIn  from look, or ownAppOf (own-app.js)
   * @param {{ redirectUri: string, app?: { id: string, secret: string } }} o  app: their own one there; without it archie registers itself
   * @returns {Promise<{ url: string, state: string, pending: object }>}  keep pending (it has secrets) until they're back
   */
  async function start(signIn, { redirectUri: base, app }) {
    const redirectUri = wayBack(base, signIn.issuer);
    if (!signIn.says) throw new ToolError('no_issuer', "That tool's sign-in doesn't say where you're coming back from, so archie can't use it safely. Connect it with a key or token from the tool instead.");
    const client = app ? { client_id: app.id, client_secret: app.secret } : await register(signIn, redirectUri);
    const verifier = b64(randomBytes(32));
    const state = b64(randomBytes(24));
    const to = new URL(signIn.authorize);
    const q = { response_type: 'code', client_id: client.client_id, redirect_uri: redirectUri, state, ...(signIn.resource ? { resource: signIn.resource } : {}),
      code_challenge: b64(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256', ...(signIn.scopes.length ? { scope: signIn.scopes.join(' ') } : {}), ...signIn.more };
    for (const [k, v] of Object.entries(q)) to.searchParams.set(k, v);
    return { url: to.href, state, pending: { issuer: signIn.issuer, verifier, redirectUri, clientId: client.client_id, clientSecret: client.client_secret ?? null, token: signIn.token, resource: signIn.resource } };
  }

  async function register(signIn, redirectUri) {
    if (!signIn.register) throw new ToolError('no_sign_in', "That tool only lets apps it has approved in advance sign in, and archie isn't one of them. Connect it with a key or token from the tool instead.");
    let r;
    try {
      r = await fetch(signIn.register, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ client_name: 'archie', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }) });
    } catch { throw new ToolError('no_answer', "That tool's sign-in didn't answer."); }
    const client = parse(r.text);
    if (r.status >= 300 || typeof client.client_id !== 'string') throw new ToolError('not_accepted', `That tool turned archie's sign-in away (${r.status}${code(client)}). Connect it with a key or token from the tool instead.`);
    return client;
  }

  async function ask(p, form) {
    let r;
    try {
      r = await fetch(p.token, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({ ...form, client_id: p.clientId, ...(p.resource ? { resource: p.resource } : {}), ...(p.clientSecret ? { client_secret: p.clientSecret } : {}) }).toString() });
    } catch { throw new ToolError('no_answer', "That tool's sign-in didn't answer."); }
    const j = parse(r.text);
    if (r.status !== 200 || typeof j.access_token !== 'string' || !/^[\x21-\x7e]{8,}$/.test(j.access_token)) {
      // Only a clear no ends the sign-in; a service that's down may be back for the next run.
      const no = r.status === 401 || (r.status === 400 && ['invalid_grant', 'invalid_client', 'unauthorized_client'].includes(j.error));
      throw Object.assign(new ToolError(no ? 'sign_in_over' : 'no_answer', `That tool's sign-in failed (${r.status}${code(j)}).`), { app: j.error === 'invalid_client' });
    }
    const seconds = Number(j.expires_in);
    return {
      secret: { access: j.access_token, refresh: typeof j.refresh_token === 'string' ? j.refresh_token : form.refresh_token ?? null,
        clientId: p.clientId, clientSecret: p.clientSecret, token: p.token, resource: p.resource },
      expiresAt: seconds > 0 ? new Date(now() + seconds * 1000) : null,
    };
  }
  /**
   * Did they come back from the service we sent them to? It has to say so itself (RFC 9207). The way back alone proves
   * nothing: another service can register the same one and pass someone else's code along.
   */
  const from = (pending, { redirectUri, iss }) => redirectUri === pending.redirectUri && typeof iss === 'string' && iss === pending.issuer;

  return {
    look,
    start,
    from,
    finish: (pending, answer) => ask(pending, { grant_type: 'authorization_code', code: answer, redirect_uri: pending.redirectUri, code_verifier: pending.verifier }),
    refresh: (secret) => ask(secret, { grant_type: 'refresh_token', refresh_token: secret.refresh }),
  };
}
/** Is it this address, or one it is under? Services often name the whole host. */
function covers(resource, u) {
  let r;
  try { r = new URL(resource); } catch { return false; }
  if (r.origin !== u.origin || r.hash || (r.search && r.search !== u.search)) return false;
  return `${u.pathname.replace(/\/$/, '')}/`.startsWith(`${r.pathname.replace(/\/$/, '')}/`);
}
