import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { validPoolSize } from '@archie/db';
import { GATE_PASSED_IMAGE_IDS, SETTING_NAMES, discordSettingsProblem, relayProblem, validContact, validMachineSize } from './archil-plan.js';
import { HostingRefusal } from './hosting-reason.js';

export { SETTING_NAMES };

/**
 * The release's own settings: plain values that used to be typed into the service's environment (app, team and client ids, the
 * sandbox image, the pool size, separate users, own Discord apps, the machine's size, the tool relay, the owner's sign-in, a contact). People ids are NOT here: images can be pulled by anyone, so the lists stay in the environment. They sit in deploy/live-settings.json in the image, so changing
 * one is a reviewed image update, not a form. Secrets are never here: a name that is not on this list is refused, and so is a
 * value that looks like a key. The file is the whole truth for these names: every one must be in it (the Discord pair, the
 * machine's size and the contact may be empty, meaning off), and the environment's old copies are dropped, so deleting a line can never bring an old value back.
 * The environment keeps the secrets and the people lists.
 */
const SHAPES = { SLACK_APP_ID: /^A[A-Z0-9]{7,14}$/, SLACK_TEAM_ID: /^T[A-Z0-9]{7,14}$/, SLACK_CLIENT_ID: /^[0-9]{6,20}\.[0-9]{6,20}$/ };
const KEYLIKE = /(xox[a-z]-|^key-|[A-Za-z0-9+/]{40,}={0,2}$|\.[A-Za-z0-9_-]{25,}$)/;
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export const LIVE_SETTINGS_FILE = new URL('./live-settings.json', import.meta.url);

/** The name of the first setting that is wrong, or null. Never a value. */
export function liveSettingsProblem(settings) {
  if (!object(settings) || settings.version !== 1 || Object.keys(settings).some((k) => !['version', 'revision', 'env'].includes(k)) || !object(settings.env)) return 'FILE';
  // Only goes up from one release to the next: the operator refuses an update to a lower one (deploy/archil.js), so an older file
  // cannot bring back a setting a newer file turned off.
  if (!Number.isSafeInteger(settings.revision) || settings.revision < 1) return 'revision';
  const env = settings.env;
  for (const [name, value] of Object.entries(env)) {
    // A fixed code, never the name: an unknown name can be anything, and the startup error is printed.
    if (!SETTING_NAMES.includes(name)) return 'UNKNOWN_NAME';
    if (typeof value !== 'string' || /[\r\n\0]/.test(value)) return name;
    // Image ids and the Discord public key are hex and long, and the people lists have colons and spaces: none is key-shaped.
    if (!['ARCHIE_SANDBOX_IMAGE_ID', 'ARCHIE_GATE_PASSED_IMAGE_ID', 'DISCORD_PUBLIC_KEY'].includes(name) && KEYLIKE.test(value)) return name;
  }
  for (const name of SETTING_NAMES) if (!(name in env)) return name;
  for (const [name, shape] of Object.entries(SHAPES)) if (!shape.test(env[name])) return name;
  const [image, gate] = [env.ARCHIE_SANDBOX_IMAGE_ID, env.ARCHIE_GATE_PASSED_IMAGE_ID];
  if (image !== gate || !GATE_PASSED_IMAGE_IDS.includes(image)) return 'ARCHIE_SANDBOX_IMAGE_ID';
  if (!validPoolSize(env.ARCHIE_DB_POOL_MAX)) return 'ARCHIE_DB_POOL_MAX';
  if (!['on', 'off'].includes(env.ARCHIE_SEPARATE_USERS)) return 'ARCHIE_SEPARATE_USERS';
  // Own Discord apps rest on separate users: the gateway must not be able to read the saved tokens.
  if (!['on', 'off'].includes(env.ARCHIE_OWN_APPS) || (env.ARCHIE_OWN_APPS === 'on' && env.ARCHIE_SEPARATE_USERS !== 'on')) return 'ARCHIE_OWN_APPS';
  const discord = { DISCORD_APP_ID: env.DISCORD_APP_ID, DISCORD_PUBLIC_KEY: env.DISCORD_PUBLIC_KEY };
  if ((discord.DISCORD_APP_ID === '') !== (discord.DISCORD_PUBLIC_KEY === '')) return 'DISCORD_APP_ID';
  if (discord.DISCORD_APP_ID !== '' && discordSettingsProblem(discord)) return 'DISCORD_APP_ID';
  // The secrets form asks for the key that seals the saved tokens only when Discord is on (DISCORD_SECRETS).
  if (env.ARCHIE_OWN_APPS === 'on' && discord.DISCORD_APP_ID === '') return 'ARCHIE_OWN_APPS';
  // Empty: no picture is taken where the service has no memory limit of its own to read.
  if (env.ARCHIE_MACHINE_MB !== '' && !validMachineSize(env.ARCHIE_MACHINE_MB)) return 'ARCHIE_MACHINE_MB';
  if (relayProblem(env)) return 'ARCHIE_RELAY';
  if (!['on', 'off'].includes(env.ARCHIE_SIGN_IN)) return 'ARCHIE_SIGN_IN';
  if (!['on', 'off'].includes(env.ARCHIE_PAGE_CHAT)) return 'ARCHIE_PAGE_CHAT';
  if (!['on', 'off'].includes(env.ARCHIE_HOOKS) || (env.ARCHIE_HOOKS === 'on' && env.ARCHIE_RELAY !== 'on')) return 'ARCHIE_HOOKS';
  if (!['on', 'off'].includes(env.ARCHIE_EVENTS) || (env.ARCHIE_EVENTS === 'on' && env.ARCHIE_RELAY !== 'on')) return 'ARCHIE_EVENTS';
  // Empty: weather, Wikipedia and films aren't offered.
  if (env.ARCHIE_CONTACT !== '' && !validContact(env.ARCHIE_CONTACT)) return 'ARCHIE_CONTACT';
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
  // Isolation is a protection, not a setting: a file can turn separate users on, never off over a service that has them on.
  if (env.ARCHIE_SEPARATE_USERS === 'on' && settings.env.ARCHIE_SEPARATE_USERS !== 'on') throw refuse('The release settings file is not valid (ARCHIE_SEPARATE_USERS)');
  const next = Object.fromEntries(Object.entries(env).filter(([name]) => !SETTING_NAMES.includes(name) && name !== 'ARCHIE_RELEASE_SETTINGS'));
  for (const [name, value] of Object.entries(settings.env)) if (value !== '') next[name] = value;
  // The hash of the file this start really read: the pre-migration marker carries it, and the operator compares it with the plan's.
  next.ARCHIE_RELEASE_SETTINGS = createHash('sha256').update(raw).digest('hex');
  return next;
}

/** What release.js applies to its environment at start. Throws the refusal; changes nothing when it does. */
export function prepareEnv(target = process.env, options) {
  const next = withLiveSettings(target, options);
  for (const name of Object.keys(target)) if (!(name in next)) delete target[name];
  for (const [name, value] of Object.entries(next)) if (target[name] !== value) target[name] = value;
  return target;
}

/**
 * The hosting settings as the release will really run them, for the plan, the secret prompts and the guard (one reading, bound by
 * the plan's fingerprint through the file's hash). Only for a live, non-health-only plan: the operator runs from the release's
 * checkout, whose deploy/live-settings.json is the image's file. No file, an invalid one, or a plain setting in the private
 * settings that differs from it (including Discord set there while the file turns it off) is refused before any write.
 * @param {object} cfg  parsed private hosting settings
 * @param {string|null} text  the file's text, or null when there is none
 */
export function withReleaseSettings(cfg, text) {
  if (cfg.mode !== 'live' || cfg.healthOnly) return cfg;
  const refuse = (reason) => new HostingRefusal(reason, {}, 'The release settings file does not fit these settings');
  if (text === null) throw refuse('RELEASE_SETTINGS');
  let settings;
  try { settings = JSON.parse(text); } catch { throw refuse('RELEASE_SETTINGS'); }
  if (liveSettingsProblem(settings) !== null) throw refuse('RELEASE_SETTINGS');
  const next = { ...cfg.env };
  for (const name of SETTING_NAMES) {
    const value = settings.env[name];
    if (cfg.env[name] !== undefined && cfg.env[name] !== value) throw refuse('RELEASE_SETTINGS_MISMATCH');
    if (value !== '') next[name] = value;
  }
  return { ...cfg, env: next, releaseRevision: settings.revision, releaseSettings: createHash('sha256').update(text).digest('hex') };
}

/** The checkout's release file text, or null. */
export const readReleaseSettings = () => { try { return readFileSync(LIVE_SETTINGS_FILE, 'utf8'); } catch (error) { if (error?.code === 'ENOENT') return null; throw error; } };
