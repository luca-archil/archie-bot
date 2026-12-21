// The one Slack app manifest a managed DM agent gets. Server-owned and fixed: a persona
// supplies only its approved name and description, nothing else can reach the manifest.
import { createHash } from 'node:crypto';
import { checkPersona } from './persona.js';

export const MANIFEST_TEMPLATE_VERSION = 1;
/** The only bot scopes a managed app asks for: the install is checked against exactly these. */
export const BOT_SCOPES = Object.freeze(['assistant:write', 'chat:write', 'im:history']);

const HOST = /^(?=.{3,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const ROUTE_ID = /^[a-z0-9]{26,64}$/;
const TOP_KEYS = new Set(['persona', 'routeHost', 'routeId', 'revision', 'redirectUrl']);
const PERSONA_KEYS = new Set(['name', 'description']);

function onlyKeys(obj, allowed, what) {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) throw new TypeError(`${what} must be an object`);
  for (const k of Reflect.ownKeys(obj)) if (typeof k !== 'string' || !allowed.has(k)) throw new TypeError(`${what} has an unknown key`);
}

function redirect(redirectUrl, routeHost) {
  let u;
  try { u = new URL(redirectUrl); } catch { throw new TypeError('redirectUrl is not a URL'); }
  if (typeof redirectUrl !== 'string' || u.protocol !== 'https:' || u.hostname !== routeHost || u.port || u.username || u.password || u.hash) {
    throw new TypeError('redirectUrl must be https on routeHost');
  }
  return u.href;
}

/** The manifest for one approved persona. Throws on a bad host, route id, revision or persona, or an unknown key. */
export function buildManifest(input) {
  onlyKeys(input, TOP_KEYS, 'input');
  const { persona, routeHost, routeId, revision, redirectUrl } = input;
  onlyKeys(persona, PERSONA_KEYS, 'persona');
  if (typeof routeHost !== 'string' || !HOST.test(routeHost) || /^\d+$/.test(routeHost.split('.').pop())) throw new TypeError('routeHost must be a plain lowercase hostname');
  if (typeof routeId !== 'string' || !ROUTE_ID.test(routeId)) throw new TypeError('routeId must match [a-z0-9]{26,64}');
  if (!Number.isSafeInteger(revision) || revision < 1) throw new TypeError('revision must be a positive integer');
  const checked = checkPersona({ name: persona.name, description: persona.description });
  if (!checked.ok) throw new TypeError(`persona refused: ${checked.reason}`);
  const { name, description } = checked;
  const manifest = {
    display_information: { name, description },
    features: {
      agent_view: { agent_description: description },
      app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
      bot_user: { display_name: name, always_online: true },
    },
    oauth_config: { scopes: { bot: [...BOT_SCOPES] } },
    settings: {
      event_subscriptions: {
        request_url: `https://${routeHost}/slack/managed/events/${routeId}`,
        bot_events: ['app_uninstalled', 'message.im', 'tokens_revoked'],
      },
      interactivity: { is_enabled: false },
      org_deploy_enabled: false,
      socket_mode_enabled: false,
      token_rotation_enabled: false,
    },
  };
  if (redirectUrl !== undefined) manifest.oauth_config.redirect_urls = [redirect(redirectUrl, routeHost)];
  return manifest;
}

/** JSON with sorted keys and no whitespace. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

/**
 * The exact text that is reviewed, stored on the intent and digested: the canonical JSON of the manifest with the revision
 * and template version recorded beside it (Slack's manifest has no field for them).
 * @param {object} manifest  @param {{ revision: number, templateVersion: number }} record
 */
export function manifestArtifact(manifest, { revision, templateVersion } = {}) {
  for (const n of [revision, templateVersion]) if (!Number.isSafeInteger(n) || n < 1) throw new TypeError('revision and templateVersion must be positive integers');
  return canonicalJson({ manifest, revision, templateVersion });
}

/** sha256 hex of manifestArtifact. */
export function manifestDigest(manifest, record) {
  return sha256(manifestArtifact(manifest, record));
}

/**
 * For the manager, immediately before it uses an approved intent: the artifact and icon still are the ones the digests name.
 * @param {{ artifact: string, manifest_digest: string, icon_digest: string|null }} intent  @param {Uint8Array} [iconPng]
 * @returns {{ manifest: object, revision: number, templateVersion: number }}
 */
export function openArtifact(intent, iconPng) {
  if (sha256(intent.artifact) !== intent.manifest_digest) throw new Error('the manifest is not the approved one');
  if (intent.icon_digest ? !iconPng || sha256(iconPng) !== intent.icon_digest : iconPng !== undefined) throw new Error('the icon is not the approved one');
  return JSON.parse(intent.artifact);
}
