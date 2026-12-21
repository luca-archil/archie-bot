import { readFileSync } from 'node:fs';
import { deriveKey, DISCORD_VAULT_LABEL } from '@archie/core';
import { validPoolSize } from '@archie/db';
import { GATE_PASSED_IMAGE_IDS, discordSettingsProblem, toolsPeopleProblem } from './archil-plan.js';

/**
 * The release's own settings: plain values that used to be typed into the service's environment (who may use archie, app and
 * team ids, the sandbox image, the pool size, separate users). They sit in deploy/live-settings.json in the image, so changing
 * one is a reviewed image update, not a form. Secrets are never here: a name that is not on this list is refused, and so is a
 * value that looks like a key. Values from the file win over the environment's old copy of the same name; the environment
 * alone holds secrets and wins for them.
 */
export const SETTING_NAMES = Object.freeze([
  'ARCHIE_ALLOWED_PEOPLE', 'ARCHIE_TOOLS_PEOPLE', 'SLACK_APP_ID', 'SLACK_TEAM_ID', 'SLACK_CLIENT_ID', 'DISCORD_APP_ID', 'DISCORD_PUBLIC_KEY',
  'ARCHIE_SANDBOX_IMAGE_ID', 'ARCHIE_GATE_PASSED_IMAGE_ID', 'ARCHIE_DB_POOL_MAX', 'ARCHIE_SEPARATE_USERS',
]);
const ID = /^[A-Za-z0-9._-]{3,64}$/;
const KEYLIKE = /(xox[a-z]-|^key-|[A-Za-z0-9+/]{40,}={0,2}$|\.[A-Za-z0-9_-]{25,}$)/;
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export const LIVE_SETTINGS_FILE = new URL('./live-settings.json', import.meta.url);

/** The name of the first setting that is wrong, or null. Never a value. */
export function liveSettingsProblem(settings) {
  if (!object(settings) || settings.version !== 1 || Object.keys(settings).some((k) => !['version', 'env'].includes(k)) || !object(settings.env)) return 'FILE';
  const env = settings.env;
  for (const [name, value] of Object.entries(env)) {
    if (!SETTING_NAMES.includes(name)) return name;
    if (typeof value !== 'string' || /[\r\n\0]/.test(value)) return name;
    // Image ids and the Discord public key are hex and long, and the people lists have colons and spaces: none is key-shaped.
    if (!['ARCHIE_SANDBOX_IMAGE_ID', 'ARCHIE_GATE_PASSED_IMAGE_ID', 'DISCORD_PUBLIC_KEY', 'ARCHIE_ALLOWED_PEOPLE', 'ARCHIE_TOOLS_PEOPLE'].includes(name) && KEYLIKE.test(value)) return name;
  }
  for (const name of ['SLACK_APP_ID', 'SLACK_TEAM_ID', 'SLACK_CLIENT_ID']) if (env[name] !== undefined && !ID.test(env[name])) return name;
  const [image, gate] = [env.ARCHIE_SANDBOX_IMAGE_ID, env.ARCHIE_GATE_PASSED_IMAGE_ID];
  if ((image !== undefined || gate !== undefined) && (image !== gate || !GATE_PASSED_IMAGE_IDS.includes(image))) return 'ARCHIE_SANDBOX_IMAGE_ID';
  if (env.ARCHIE_DB_POOL_MAX !== undefined && !validPoolSize(env.ARCHIE_DB_POOL_MAX)) return 'ARCHIE_DB_POOL_MAX';
  if (env.ARCHIE_SEPARATE_USERS !== undefined && !['on', 'off'].includes(env.ARCHIE_SEPARATE_USERS)) return 'ARCHIE_SEPARATE_USERS';
  if (discordSettingsProblem(env)) return 'DISCORD_APP_ID';
  if (toolsPeopleProblem(env)) return 'ARCHIE_TOOLS_PEOPLE';
  return null;
}

/**
 * The environment this start runs with. With no file (an image from before this change, or a rehearsal that says
 * ARCHIE_SETTINGS=env) the environment is returned as it is. With a file it must pass the checks above or the start is refused;
 * then its values replace the environment's, and ARCHIE_PROBE is refused outright: live never runs a probe.
 * @param {Record<string,string|undefined>} env
 * @param {{ read?: () => string|null }} [options]  read: the file's text, or null when there is none (tests)
 */
export function withLiveSettings(env, { read = () => { try { return readFileSync(LIVE_SETTINGS_FILE, 'utf8'); } catch (error) { if (error?.code === 'ENOENT') return null; throw error; } } } = {}) {
  if (env.ARCHIE_SETTINGS === 'env') return { ...env };
  const raw = read();
  if (raw === null) return { ...env };
  let settings;
  try { settings = JSON.parse(raw); } catch { throw Object.assign(new Error('The release settings file is not valid'), { code: 'LIVE_SETTINGS' }); }
  const problem = liveSettingsProblem(settings);
  if (problem) throw Object.assign(new Error(`The release settings file is not valid (${problem})`), { code: 'LIVE_SETTINGS' });
  if (env.ARCHIE_PROBE !== undefined) throw Object.assign(new Error('A release with settings of its own runs no probe'), { code: 'LIVE_SETTINGS' });
  return { ...env, ...settings.env };
}

/** The Discord vault's key: the typed one if the environment has it, else derived from the vault key. Nothing is stored. */
export function withDerivedKeys(env) {
  if (env.ARCHIE_DISCORD_KEY || !env.ARCHIE_VAULT_KEY) return { ...env };
  let key;
  try { key = deriveKey(env.ARCHIE_VAULT_KEY, DISCORD_VAULT_LABEL); } catch { return { ...env }; } // a bad vault key fails where the vault is opened
  return { ...env, ARCHIE_DISCORD_KEY: key };
}

/** What release.js applies to its environment at start. Throws the refusal; changes nothing when it does. */
export function prepareEnv(target = process.env, options) {
  const next = withDerivedKeys(withLiveSettings(target, options));
  for (const [name, value] of Object.entries(next)) if (target[name] !== value) target[name] = value;
  return target;
}
