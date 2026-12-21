import { readFileSync } from 'node:fs';
import { validPoolSize } from '@archie/db';
import { GATE_PASSED_IMAGE_IDS, discordSettingsProblem } from './archil-plan.js';

/**
 * The release's own settings: plain values that used to be typed into the service's environment (app, team and client ids, the
 * sandbox image, the pool size, separate users). People ids are NOT here: images can be pulled by anyone, so the lists stay in the environment. They sit in deploy/live-settings.json in the image, so changing
 * one is a reviewed image update, not a form. Secrets are never here: a name that is not on this list is refused, and so is a
 * value that looks like a key. The file is the whole truth for these names: every one must be in it (the Discord pair may be
 * empty, meaning off), and the environment's old copies are dropped, so deleting a line can never bring an old value back.
 * The environment keeps the secrets and the people lists.
 */
export const SETTING_NAMES = Object.freeze([
  'SLACK_APP_ID', 'SLACK_TEAM_ID', 'SLACK_CLIENT_ID', 'DISCORD_APP_ID', 'DISCORD_PUBLIC_KEY',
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
    if (!['ARCHIE_SANDBOX_IMAGE_ID', 'ARCHIE_GATE_PASSED_IMAGE_ID', 'DISCORD_PUBLIC_KEY'].includes(name) && KEYLIKE.test(value)) return name;
  }
  for (const name of SETTING_NAMES) if (!(name in env)) return name;
  for (const name of ['SLACK_APP_ID', 'SLACK_TEAM_ID', 'SLACK_CLIENT_ID']) if (!ID.test(env[name])) return name;
  const [image, gate] = [env.ARCHIE_SANDBOX_IMAGE_ID, env.ARCHIE_GATE_PASSED_IMAGE_ID];
  if (image !== gate || !GATE_PASSED_IMAGE_IDS.includes(image)) return 'ARCHIE_SANDBOX_IMAGE_ID';
  if (!validPoolSize(env.ARCHIE_DB_POOL_MAX)) return 'ARCHIE_DB_POOL_MAX';
  if (!['on', 'off'].includes(env.ARCHIE_SEPARATE_USERS)) return 'ARCHIE_SEPARATE_USERS';
  const discord = { DISCORD_APP_ID: env.DISCORD_APP_ID, DISCORD_PUBLIC_KEY: env.DISCORD_PUBLIC_KEY };
  if ((discord.DISCORD_APP_ID === '') !== (discord.DISCORD_PUBLIC_KEY === '')) return 'DISCORD_APP_ID';
  if (discord.DISCORD_APP_ID !== '' && discordSettingsProblem(discord)) return 'DISCORD_APP_ID';
  return null;
}

/**
 * The environment this start runs with. A rehearsal that says ARCHIE_SETTINGS=env keeps its environment as it is. Anything else
 * needs the file: none, one that does not parse, or one with a name missing, unknown or wrong stops the start (a code, never a
 * value), and so does an ARCHIE_PROBE in the environment. With a good file the environment's copies of these names are dropped
 * and the file's values set (an empty Discord pair means Discord is off).
 * @param {Record<string,string|undefined>} env
 * @param {{ read?: () => string|null }} [options]  read: the file's text, or null when there is none (tests)
 */
export function withLiveSettings(env, { read = () => { try { return readFileSync(LIVE_SETTINGS_FILE, 'utf8'); } catch (error) { if (error?.code === 'ENOENT') return null; throw error; } } } = {}) {
  if (env.ARCHIE_SETTINGS === 'env') return { ...env };
  const refuse = (message) => Object.assign(new Error(message), { code: 'LIVE_SETTINGS' });
  const raw = read();
  if (raw === null) throw refuse('The release settings file is missing');
  let settings;
  try { settings = JSON.parse(raw); } catch { throw refuse('The release settings file is not valid'); }
  const problem = liveSettingsProblem(settings);
  if (problem) throw refuse(`The release settings file is not valid (${problem})`);
  if (env.ARCHIE_PROBE !== undefined) throw refuse('A release with settings of its own runs no probe');
  const next = Object.fromEntries(Object.entries(env).filter(([name]) => !SETTING_NAMES.includes(name)));
  for (const [name, value] of Object.entries(settings.env)) if (value !== '') next[name] = value;
  return next;
}

/** What release.js applies to its environment at start. Throws the refusal; changes nothing when it does. */
export function prepareEnv(target = process.env, options) {
  const next = withLiveSettings(target, options);
  for (const name of Object.keys(target)) if (!(name in next)) delete target[name];
  for (const [name, value] of Object.entries(next)) if (target[name] !== value) target[name] = value;
  return target;
}
