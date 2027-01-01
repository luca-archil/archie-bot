// A bot's own Slack app: the link that makes it, and the check of the two tokens its owner pastes. The owner makes the app
// in Slack; archie never holds anything that could make or change one.
import { greeting, hopeless } from './live.js';

/** All an own app needs. The app the link makes is for direct messages only and asks for nothing in channels: an owner who wants it
 * to answer there adds app_mentions:read and the event app_mention in Slack themselves, and switches channels on in archie. */
export const OWN_SCOPES = Object.freeze(['chat:write', 'chat:write.customize', 'im:history', 'im:write', 'reactions:write', 'users:read']);
/** To open files people send. The link asks for it, but an app without it works, and only says that it can't open them: those made before don't have it. */
export const FILE_SCOPE = 'files:read';
/** For the workspace's own emoji. Not needed either: without it a bot reacts with the standard ones. */
export const EMOJI_SCOPE = 'emoji:read';
export const OWN_EVENTS = Object.freeze(['app_uninstalled', 'message.im', 'tokens_revoked']);

/** The app as Slack is asked to make it. It hears through a connection archie opens (Socket Mode), so it holds no address. */
export function ownManifest({ name }) {
  const shown = String(name ?? '').replace(/\s+/g, ' ').trim();
  if (!shown) throw new TypeError('an app needs a name');
  const cut = (n) => [...shown].slice(0, n).join('').trim();
  return {
    display_information: { name: cut(35) },
    features: {
      app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
      bot_user: { display_name: cut(80), always_online: true },
    },
    oauth_config: { scopes: { bot: [...OWN_SCOPES, FILE_SCOPE, EMOJI_SCOPE] } },
    settings: {
      event_subscriptions: { bot_events: [...OWN_EVENTS] },
      interactivity: { is_enabled: true }, // the buttons of a card shown to its owner alone; they come over the same connection
      org_deploy_enabled: false,
      socket_mode_enabled: true,
      token_rotation_enabled: false,
    },
  };
}
/** Slack's page for a new app, filled in. */
export const ownAppLink = (o) => `https://api.slack.com/apps?${new URLSearchParams({ new_app: '1', manifest_json: JSON.stringify(ownManifest(o)) })}`;

/** What Slack says when a token is no good any more, or never was. Anything else may pass. */
export const DEAD = new Set(['invalid_auth', 'not_authed', 'account_inactive', 'token_revoked', 'token_expired', 'not_allowed_token_type', 'missing_scope', 'no_permission', 'access_denied', 'team_access_not_granted']);

/** A place to connect to, for the app of this token (xapp-…, with connections:write). It holds a ticket: never log it. */
export async function socketAddress(appToken, fetch = globalThis.fetch) {
  const res = await fetch('https://slack.com/api/apps.connections.open', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: { authorization: `Bearer ${appToken}`, 'content-type': 'application/x-www-form-urlencoded' }, body: '',
  });
  const answer = await res.json().catch(() => null);
  if (answer?.ok === true && typeof answer.url === 'string') return answer.url;
  if (DEAD.has(answer?.error)) throw hopeless(answer.error);
  throw new Error(`Slack apps.connections.open: HTTP ${res.status}`);
}

const refuse = (code, more) => Object.assign(new Error(`Slack: ${code}`), { refused: true, code, ...more });

/**
 * What the two tokens are for. Both must be of the same app, installed in one workspace, with all of OWN_SCOPES.
 * Throws with refused and a code: bad_bot_token, bad_app_token, missing_scope (with `missing`), other_app; anything else
 * thrown means Slack couldn't be asked. No error holds a token.
 * @returns {Promise<{ appId: string, teamId: string, botUserId: string, name: string }>}
 */
export async function inspectTokens({ botToken, appToken }, { fetch = globalThis.fetch, trusted, timeoutMs } = {}) {
  if (!/^xoxb-[A-Za-z0-9-]{8,250}$/.test(botToken ?? '')) throw refuse('bad_bot_token');
  if (!/^xapp-[A-Za-z0-9-]{8,250}$/.test(appToken ?? '')) throw refuse('bad_app_token');
  const ask = async (method, params = {}) => {
    const res = await fetch(`https://slack.com/api/${method}`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { authorization: `Bearer ${botToken}`, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params).toString(),
    });
    const answer = await res.json().catch(() => null);
    if (answer?.ok === true) return { answer, scopes: res.headers.get('x-oauth-scopes') };
    if (answer?.error === 'missing_scope') throw refuse('missing_scope', { missing: OWN_SCOPES.filter((s) => s === answer.needed) });
    if (DEAD.has(answer?.error)) throw refuse('bad_bot_token');
    throw new Error(`Slack ${method}: HTTP ${res.status}`);
  };
  const { answer: who, scopes } = await ask('auth.test');
  if (!/^[UW][A-Z0-9]+$/.test(who.user_id ?? '') || !/^T[A-Z0-9]+$/.test(who.team_id ?? '') || !/^B[A-Z0-9]+$/.test(who.bot_id ?? '')) throw refuse('bad_bot_token');
  if (typeof scopes !== 'string') throw new Error('Slack auth.test: no scopes');
  const has = scopes.split(',').map((s) => s.trim());
  const missing = OWN_SCOPES.filter((s) => !has.includes(s));
  if (missing.length) throw refuse('missing_scope', { missing });
  const { answer: { bot } } = await ask('bots.info', { bot: who.bot_id });
  if (!/^A[A-Z0-9]+$/.test(bot?.app_id ?? '')) throw new Error('Slack bots.info: no app');
  let url;
  try { url = await socketAddress(appToken, fetch); } catch (err) { throw err.hopeless ? refuse('bad_app_token') : err; }
  if (await greeting(url, { trusted, timeoutMs }) !== bot.app_id) throw refuse('other_app');
  return { appId: bot.app_id, teamId: who.team_id, botUserId: who.user_id, name: String(bot.name ?? who.user ?? '').slice(0, 80) };
}

/** Where the tokens of one installation are kept. */
export const ownTokenName = ({ userId, botId, appId, gen }) => `slack/${userId}/${botId}/${appId}/${gen}`;
/** Both tokens, as one secret: they are only ever good together. */
export const packTokens = ({ botToken, appToken }) => JSON.stringify({ bot: botToken, app: appToken });
export function unpackTokens(secret) {
  let x;
  try { x = JSON.parse(secret); } catch { return null; }
  return typeof x?.bot === 'string' && typeof x.app === 'string' ? { botToken: x.bot, appToken: x.app } : null;
}
