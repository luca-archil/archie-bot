import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { parsePeople } from './people-start.js';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { validPoolSize } from '@archie/db';
import { IMAGES_WITHOUT_RELAY } from '@archie/provision/image';
import { HostingRefusal } from './hosting-reason.js';
import { FILE_SECRETS, usedFile, vaultKeyBytes } from './secrets-file.js';

export { vaultKeyBytes };

const LIVE_NAMES = Object.freeze({
  data: 'archie-data', backups: 'archie-backups', keeperDisk: 'archie-keeper', database: 'archie-db',
  app: 'archie', keeper: 'archie-keeper', restoreDisk: 'archie-restore-data', restoreDatabase: 'archie-restore-db',
});
// The plain settings a release file carries (deploy/live-settings.js): never secrets, never people lists.
export const SETTING_NAMES = Object.freeze([
  'SLACK_APP_ID', 'SLACK_TEAM_ID', 'SLACK_CLIENT_ID', 'DISCORD_APP_ID', 'DISCORD_PUBLIC_KEY',
  'ARCHIE_SANDBOX_IMAGE_ID', 'ARCHIE_GATE_PASSED_IMAGE_ID', 'ARCHIE_DB_POOL_MAX', 'ARCHIE_SEPARATE_USERS', 'ARCHIE_OWN_APPS', 'ARCHIE_MACHINE_MB', 'ARCHIE_RELAY', 'ARCHIE_SIGN_IN', 'ARCHIE_PAGE_CHAT', 'ARCHIE_CONTACT', 'ARCHIE_HOOKS', 'ARCHIE_EVENTS',
]);
const SERVICE_ENV = new Set([
  'ARCHIE_VAULT_KEY', 'ARCHIE_DISCORD_KEY', 'ARCHIE_ALLOWED_PEOPLE', 'SLACK_APP_ID', 'SLACK_TEAM_ID', 'SLACK_CLIENT_ID',
  'SLACK_SIGNING_SECRET', 'SLACK_CLIENT_SECRET', 'SLACK_BOT_TOKEN', 'DISCORD_APP_ID', 'DISCORD_PUBLIC_KEY',
  'DISCORD_CLIENT_SECRET', 'DISCORD_BOT_TOKEN', 'ARCHIE_SANDBOX_IMAGE_ID', 'ARCHIE_GATE_PASSED_IMAGE_ID', 'ARCHIE_TOOLS_PEOPLE', 'ARCHIE_PROBE', 'ARCHIE_DB_POOL_MAX', 'ARCHIE_SETTINGS', 'ARCHIE_OWN_APPS', 'ARCHIE_MACHINE_MB', 'ARCHIE_RELAY', 'ARCHIE_SIGN_IN', 'ARCHIE_PAGE_CHAT', 'ARCHIE_CONTACT', 'ARCHIE_HOOKS', 'ARCHIE_EVENTS',
]);
/** The size of the machine the service has to itself, in MiB (apps/web/src/avatar.js: without a cgroup limit to read, pictures are taken only when it is named and true). A size in GB or bytes is refused. */
export const validMachineSize = (value) => /^[1-9]\d{3,5}$/.test(value);
/** The tool relay (apps/web/src/machines.js): on, a bot's calls to a connected tool wait for its owner's OK. Between off and on comes clean: nobody has tools, and the worker takes the old keys out of every sandbox. Exactly one of these, and clean or on never with a sandbox image from before the relay, where bots would have no tools at all. */
export const relayProblem = (env) => !['on', 'clean', 'off'].includes(env.ARCHIE_RELAY) || (env.ARCHIE_RELAY !== 'off' && IMAGES_WITHOUT_RELAY.includes(env.ARCHIE_SANDBOX_IMAGE_ID));
/** How to reach whoever runs this archie, sent to the weather and Wikipedia services (packages/connectors/src/everyday.js, where the same rule is): an email address, or an https page without a login, a port, a ? or a #. It is public. */
export const validContact = (v) => typeof v === 'string' && v.length <= 200 && (/^[a-z0-9._+-]+@([a-z0-9-]+\.)+[a-z]{2,}$/i.test(v) || /^https:\/\/([a-z0-9-]+\.)+[a-z]{2,}(\/[a-z0-9._~%/-]*)?$/i.test(v));
// Who may connect their own tools (packages/core config.js). Set only through these settings, and only to people who
// may already use this archie: the plan shows the list, so approving it is approving who gets tools.
const PERSON = /^(slack:[UW][A-Z0-9]{1,30}|discord:[0-9]{5,20})$/;
// Split as packages/core/src/config.js does, so the plan and the app read the same list. Empty means nobody. Turning
// tools off sets it empty rather than leaving it out: if Archil merges env, a missing name would keep the old list.
const peopleOf = (value) => (value ?? '').split(/[\s,]+/).filter(Boolean);
export function toolsPeopleProblem(env) {
  if (env.ARCHIE_TOOLS_PEOPLE === undefined) return false;
  const tools = peopleOf(env.ARCHIE_TOOLS_PEOPLE);
  const allowed = new Set(peopleOf(env.ARCHIE_ALLOWED_PEOPLE).filter((p) => PERSON.test(p)));
  return !tools.every((p) => PERSON.test(p) && allowed.has(p)) || new Set(tools).size !== tools.length;
}
// The sandbox images that passed the hard gate. The first is the newest (gate run 4e8c1d405214a9d9, on main 8b6b30e;
// notes/plan/gate-8b6b30e1-4e8c.md) and the first whose bots see what earlier messages replied to, can keep one long private chat
// and note what they are told in a channel to remember; the second (gate run 339915ee2b4d282c) is the first whose bots can react
// with any emoji, the server's or workspace's own too; the third (gate run 8a51d85ac037ecc3) is the first whose bots can be kept
// from searching the web; the fourth (gate run 159287691bc7c94a) is the first that tells what a bot is doing while it works and
// reads a long job whole; the fifth (gate run c670d591f7d5196a) is the first whose bots can open the files people send; the sixth
// (gate run 1bd55db72de43caf) is the first that keeps a bot's notes, files and profile closed while it works in a channel; the
// seventh (gate run 7c858cc2b75b5e16) also passed the clean-up before the relay; the eighth (gate run 67ecd746a417b3d9) is the
// first that can take the tool relay; the older ones (gate runs 876f8088a99a32ed and d0e4e7847a3fe671, security run 2) stay so
// that settings for a rollback are still accepted. Bots run on one of these only, and both image variables must be the same one;
// another image needs a new gate run and a reviewed line here.
export const GATE_PASSED_IMAGE_IDS = Object.freeze([
  'c6af311347c789c6782583167024c59768c51e33a981a99707b24b57376bb7a0',
  '90b5f7263f2fa4af96d258d4c2fc9f9d34d86464bac35788cb8b25b9d64f6a2f',
  '4549980602b67afdb1f4177d2fd546ec8bf8b8365361b221678ccd1da9947596',
  '28a9577273553afad784761132a584f8dea6d9115b9f4e2e07a820997874eb23',
  'a419d009a4b10a7df46f3803f1a9c5bf2d7f6ad9d08a7f77feafd979ab24f31e',
  'a9e76d8557c3162e106fc0a89baaa1d33d49ea00187c13497403a11ae3dc62c3',
  'd8515566af0163d71b0ae1712ea9b4a8d21974ee0932c3d93eb8f259171ccc83',
  'f474786ffe30048b7fb4a3002ab035a213e6a9dfa85becb85c058b7d52c91b5a',
  '32513215304fed2f1ea4855605c22db5e168cce81df4c6a467e6a96e7ca9de6c',
  '521871a2339c050c85b6fc95cd1bdc3105fafa11d2a990c8cd485d5ee06c9f3d',
  '1881511b117a5fe67ca7e72ba9be856dbb9d5082c13de241466c151994cd6109',
]);
export const GATE_PASSED_IMAGE_ID = GATE_PASSED_IMAGE_IDS[0];
const IMAGE_ENV = ['ARCHIE_SANDBOX_IMAGE_ID', 'ARCHIE_GATE_PASSED_IMAGE_ID'];
// The host images from before the release settings loader (deploy/live-settings.js): every one that was planned or built for live
// until now. A live plan refuses them, so a rollback cannot go below the loader and bring back a setting a release file turned
// off. An older image is reachable only through a reviewed change to this list. (Test rehearsals may use any image.)
export const PRE_LOADER_HOST_IMAGES = Object.freeze([
  '1c1801c0d4aa974fb4bb63b07f075a2deeb79851a906f58669c9123d79139079',
  '0d07a46fd982e50b0d1aa21f37dd700a7de504351d73f510563d3bbd5d1d029f',
  'fb42a451f76bec40ee2bc4a6ffa3e3d71ac5cb4bfc7736c44844d7f241642d99',
  'f07852db0244f1a871f8b21f57831c038f7e10075c25a857ffeaecf37f905b17',
  '906b0b3f7e5f70acd1be12fe7ec7ab40561ec26f60bbe18369a8d3ed32d4dd68',
  'b4abe6a0e16692161dfc7a470da8aed402c6287fbcde1f9f7fb4bb3bf4c9cbd0',
  '9590a9c6866619115c21b1530922cabb8c8eae45bd84c6d3e375ff6f2632d186',
  'df207f4a2c528ccfbcbf84a7192c88c5e5ec2a0a14d9033d94f6cc4e158e13f2',
  '85038cc382acd792adc0900a5fe23be2d2199a157ac36f9fd9ea7a6756bbcf19',
  '3f7b565fc4dab14aeea52cc8ec95922c3ab557cb0a6e1c429418d39677d828be',
  'f5b2601ae4f25bdd7f0f911d5aff45b47f0ea8fa6329f004eba46c9f93d1c344',
  '957df3c9f3be920abe4ac7d4c2bd5435a4356c78e797326ab2df304a10498c72',
  '79ceb30dfbe8270c9b0d673df17d4a9c057e692a4bfc80f707a86117e4a803db',
  'af300131ed9758c9fd0716f1682811a5b3d5a4b88dfa5477508e4020cb67a53f',
  '80378d08ea9d4d183a0f82dd48178e9b100de57bcbd18ef9084b1fed01ab0999',
  'c0612b2e2590e2226ee9f3426c0ff2b5993d28fb2611c60d85d9b22875f59ba2',
  '30f867abf39592c71addbf85d62884659e57dac080f6696e1d3308cc37528196',
  '9d18cd2488c44724e636fbbf1062e53ac7bf66a67e36311b87963172f5c8fcc9',
  'dc04bcb4dbbc06a83b21c1413497b3673c824af891eca3d8e99bf4a53e365f3e',
]);
// Live secrets never come from the settings: Spindle sends keys only as a header, so in a request body they would be
// placeholders. Luca types them after create, at the secrets command's hidden prompts or one-time form (the Archil
// console has no env editor); releases send no env, so they stay (notes/plan/live-secrets-without-console.md).
export const CONSOLE_SECRETS = Object.freeze(['ARCHIL_API_KEY', 'ARCHIE_VAULT_KEY', 'SLACK_SIGNING_SECRET', 'SLACK_CLIENT_SECRET',
  'SLACK_BOT_TOKEN', 'DISCORD_CLIENT_SECRET', 'DISCORD_BOT_TOKEN', 'ARCHIE_DISCORD_KEY']);
// The secrets a live Slack archie needs, typed by Luca at the secrets command's hidden prompts (the console has no env
// editor). Discord adds its own two (DISCORD_SECRETS) when its ids are in the settings. Never in the settings, the record, the plan or any output.
export const LIVE_SECRETS = Object.freeze(['ARCHIL_API_KEY', 'ARCHIE_VAULT_KEY', 'SLACK_SIGNING_SECRET', 'SLACK_CLIENT_SECRET',
  'SLACK_BOT_TOKEN']);
// Discord is optional: it is on when the settings carry its application id (and public key). Then its two secrets are typed
// with the rest, at the same hidden prompts or form, and a Discord archie can't be set without them.
export const DISCORD_SECRETS = Object.freeze(['DISCORD_BOT_TOKEN', 'DISCORD_CLIENT_SECRET']);
// ARCHIE_DISCORD_KEY seals the Discord vault, where each bot's own Discord app token lives: a key of its own, 32 bytes like the vault's.
// It opens own apps, so it first goes in by its own action (discord-key), never with the rest. From then on (state.discordKey) every
// secrets update asks for it again, because each one resends the whole environment.
export const discordOn = (cfg) => cfg.env?.DISCORD_APP_ID !== undefined;
/** The names typed for these settings: the Slack set, plus Discord's two when Discord is on, plus the Discord key when it is asked for. */
export const liveSecretNames = (cfg, { discordKey = false } = {}) => [...LIVE_SECRETS, ...(discordOn(cfg) ? DISCORD_SECRETS : []), ...(discordKey ? ['ARCHIE_DISCORD_KEY'] : [])];
/** Whether this action asks for the Discord key: its own step does, and every secrets update after that step was started. */
export const asksDiscordKey = (action, state) => action === 'discord-key' || (action === 'secrets' && state.discordKey !== undefined);
/**
 * Refuses the Discord key's step unless the recorded release may have it: accepted while its image said the key was absent (or the step
 * was already started: from then on it only goes forward), and recorded as reading the gateway's tables by name (state.namedReads, the
 * image it was recorded for).
 */
export function requireDiscordKeyStep(state) {
  if (!state.image || (state.discordKey === undefined && state.withoutDiscordKey !== state.image)) {
    throw new HostingRefusal('DISCORD_KEY_EARLY', {}, 'The running image was not accepted without the Discord key');
  }
  // The live grants and isolation pass that isolation-check recorded, for this release. The step itself looks again, right before it sends
  // anything, and refuses unless it is still the same start (archil.js setSecrets).
  if (state.discordKey === undefined && !(state.livePass && state.livePass.image === state.image && state.livePass.settingsDigest === state.settingsDigest && state.livePass.service === state.app && state.livePass.startup)) {
    throw new HostingRefusal('DISCORD_KEY_EARLY', {}, 'No live grants and isolation pass is recorded for the running image');
  }
  if (state.namedReads !== state.image) throw new HostingRefusal('DISCORD_KEY_EARLY', {}, 'The running image is not recorded as reading the gateway tables by name');
}
/**
 * Whether the recorded image must not start, because it would take a Discord key that may be there: this update's launch has not said that
 * there is none, or the record of a live update does not say either way. An image accepted without the key refuses it itself.
 */
export const keyHeld = (state) => state.keyAbsence === 'unknown' || (state.keyAbsence === undefined && Boolean(state.replacementImage)
  && state.rehearsalMarker !== true && state.discordKey === undefined && state.keylessLaunch === undefined);
/**
 * discord-key-remove works only on an update that stopped with its launch's word on the Discord key missing or bad (archil.js fallBack),
 * and only with that update's own image, which refuses the key.
 */
export function requireKeyRemoval(state, source) {
  if (!state.configured || state.pending || !state.replacementImage || !keyHeld(state) || state.replacementSource !== source) {
    throw new HostingRefusal('PENDING_OPERATION', {}, 'No update of this image is stopped over the Discord key');
  }
}
/**
 * release-1-return: one way back, from one image only: release 2 stopped before it served and could not say at /healthz that it has no
 * Discord key, so nothing may start release 1 again by itself. Both images are fixed here; no other update can use it. (On Dec 23 it took
 * back release 2's first image, at a time written here.) The update's time can't be known before it runs, so whoever plans
 * the step gives the time that the update's own watcher saw (writtenAt). It is signed with the plan, and the service must still have it.
 * Only stops from settleMs after it count. Whether a write of the environment alone changes that time has not been seen, so the approvers
 * confirm that there was none. applied is the last migration release 1 knows.
 * stops: the only words that count. Release 1 has none of them, so a line with one is a start of this image, which looked for the key first.
 * A stop that release 1 has too (ERROR, EMLINK, ENOTSUP, its settings) says nothing about the image, so it is not taken back.
 * A start may still get past its refusal at any moment, and release 1 can't end accounts on a database at 0027. So the operator holds the
 * migration lock from before it reads the evidence until holdMs after the update is sent: Archil ends the replaced instance after 30 s,
 * and a start waits for that lock for 60 s at a time. Release 1's own start waits for it too, up to three times.
 */
export const RELEASE_1_RETURN = Object.freeze({
  to: '9b8fc739bc209af22f1a1e0498982ea126bd3123785a7217e31f4b89c3f20044', from: 'ec8ab9474904950a4d3299a92ba054affbab85eb58ab6e4c1bac210ba3f2ce6a',
  settleMs: 60_000, holdMs: 95_000, applied: 26,
  stops: Object.freeze(['DISK_LINK', 'NOT_ROOT', 'NO_VAULT_FILE', 'DISCORD_FILE_ELSEWHERE', 'BACKUP_DIR', 'RUNTIME_FOLDER', 'RUNTIME_FOLDER_LINK',
    'RUNTIME_FOLDER_OWNER', 'RUNTIME_FOLDER_OPEN', 'ROOT_KEPT', 'CAPABILITIES_KEPT', 'USER_NOT_CHANGED']),
});
/** The time of the stopped update as Archil writes it (it has more digits than a Date). */
export function returnWrittenAt(text) {
  const at = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/.test(text ?? '') ? Date.parse(text) : NaN;
  if (Number.isNaN(at)) throw new Error('Give the time of the stopped update\'s write, as its watcher saw it');
  return at;
}
export function requireRelease1Return(state, source) {
  const has = (from, digest) => typeof from === 'string' && from.endsWith(`@sha256:${digest}`);
  if (!state.configured || state.pending || !state.replacementImage || state.replacementSource !== source || state.keyAbsence !== 'unknown'
    || !has(state.source, RELEASE_1_RETURN.to) || !has(state.replacementSource, RELEASE_1_RETURN.from) || !/^[a-f0-9]{32}$/.test(state.replacementLaunch ?? '')
    || state.discordKey !== undefined || state.keylessLaunch !== undefined || state.loginSwitch !== undefined) {
    throw new HostingRefusal('PENDING_OPERATION', {}, 'The record does not hold the one stopped update that this action takes back');
  }
  if (state.secretsFile) throw new HostingRefusal('SECRETS_LABEL', {}, 'Release 1 does not know the secrets file');
  requireReadsFloor(state);
  // Release 1 goes by the lists in the environment, so a list recorded for whatever image rules it out.
  if (state.peopleList !== undefined) throw new HostingRefusal('PEOPLE_FLOOR', {}, 'Release 1 does not go by the list of people in the database');
  if (fallbackLogins(state) !== 'program') throw new HostingRefusal('LOGIN_FLOOR', {}, 'Release 1 is not recorded with a database login per program');
}
// Shapes from Discord's developer portal: the application id is a snowflake, the public key 32 bytes in hex, the bot token
// three dot-separated base64url parts, the client secret a 32-character string. Loose enough to take a longer one.
const DISCORD_SETTINGS = {
  DISCORD_APP_ID: /^[0-9]{17,20}$/,
  DISCORD_PUBLIC_KEY: /^[a-f0-9]{64}$/,
};
export const discordSettingsProblem = (env) => {
  const names = Object.keys(DISCORD_SETTINGS);
  if (names.every((name) => env[name] === undefined)) return false;
  return !names.every((name) => typeof env[name] === 'string' && DISCORD_SETTINGS[name].test(env[name]));
};
export const SECRET_SHAPES = {
  DISCORD_BOT_TOKEN: /^[A-Za-z0-9_-]{20,40}\.[A-Za-z0-9_-]{4,10}\.[A-Za-z0-9_-]{25,100}$/,
  DISCORD_CLIENT_SECRET: /^[A-Za-z0-9_-]{24,64}$/,
  ARCHIL_API_KEY: /^(key-)?[A-Za-z0-9_-]{20,200}$/,
  ARCHIE_VAULT_KEY: null, // 32 bytes as canonical base64, checked below
  ARCHIE_DISCORD_KEY: null, // the same
  SLACK_SIGNING_SECRET: /^[A-Za-z0-9]{16,128}$/,
  SLACK_CLIENT_SECRET: /^[A-Za-z0-9]{16,128}$/,
  SLACK_BOT_TOKEN: /^xoxb-[A-Za-z0-9-]{10,250}$/,
};
/**
 * The name of the first typed secret that is missing or malformed, or null. Only a name is returned, never a value.
 * The runtime key must not be the operator key, and no two secrets, nor the seal or backup key, may be the same.
 */
export function liveSecretProblem(secrets, cfg, asked) {
  const names = liveSecretNames(cfg, asked);
  if (!object(secrets) || Object.keys(secrets).length !== names.length) return 'SECRET_NAMES';
  for (const name of names) {
    const value = secrets[name];
    if (typeof value !== 'string') return name;
    if (name === 'ARCHIE_VAULT_KEY' || name === 'ARCHIE_DISCORD_KEY' ? !sealKeyBytes(value) : !SECRET_SHAPES[name].test(value)) return name;
  }
  // In Spindle the operator key here is a placeholder, so this only catches a pasted placeholder (or, run elsewhere,
  // the operator key itself). It can't prove the runtime key is a separate key: Luca makes a new one for archie.
  const operatorKey = cfg.apiKey.replace(/^key-/, '');
  if (secrets.ARCHIL_API_KEY.replace(/^key-/, '') === operatorKey) return 'ARCHIL_API_KEY';
  const values = Object.values(secrets);
  if (new Set(values).size !== values.length || values.some((v) => v === cfg.sealKey || v === cfg.backupKey)) return 'SECRET_REUSED';
  return null;
}
/** The same for the one value of a `secret` step. What the others are is not known here, so it can't be compared with them. */
export function oneSecretProblem(secrets, cfg, name) {
  const value = object(secrets) ? secrets[name] : undefined;
  if (!FILE_SECRETS.includes(name) || typeof value !== 'string' || !SECRET_SHAPES[name].test(value)) return name;
  if (value.replace(/^key-/, '') === cfg.apiKey.replace(/^key-/, '') || value === cfg.sealKey || value === cfg.backupKey) return name;
  return null;
}
/**
 * state.secretsFile: what the recorded start command names, a secrets file or none, and in which write (secretsUse).
 * state.secretsChange: a step that changes it was started and not finished, so the service may run with the one or the other
 * ({ from, to, at }: null for nothing named). people: true when that step is the one that switches the list of people on.
 * Refuses what would start archie again as long as that is not known. The people action itself goes on with its own.
 */
export function requireSecretsSettled(state, action) {
  if (action === 'people' && state.secretsChange?.people) return;
  requirePeopleSettled(state);
  if (state.secretsChange) throw new HostingRefusal('PENDING_OPERATION', {}, 'A change of the secrets file is not finished: run secret, secrets or secrets-file-off again, or clear-pending');
}
/** Everything else waits for the start that switches the list of people on: if it arrived later, it would undo what was sent after it. */
export function requirePeopleSettled(state) {
  if (state.secretsChange?.people) throw new HostingRefusal('PENDING_OPERATION', {}, 'The start that switches the list of people on is not finished: run people again, or clear-pending');
}
/** name: the secret to change, or undefined for secrets-file-off. */
export function requireSecretStep(state, cfg, name) {
  requirePeopleSettled(state);
  if (cfg.healthOnly || !state.configured || state.pending || state.replacementImage || state.loginSwitch || keyHeld(state) || state.discordKey?.state === 'started') {
    throw new HostingRefusal('PENDING_OPERATION', {}, 'A secret changes only on a configured service with nothing else in progress');
  }
  if (name === undefined) {
    if (!usedFile(state.secretsFile) && !state.secretsChange) throw new Error('No secrets file is in use');
    return;
  }
  if (!FILE_SECRETS.includes(name) || (DISCORD_SECRETS.includes(name) && !discordOn(cfg))) throw new Error(`Use secret <${FILE_SECRETS.join('|')}>`);
  // The full form may have arrived, and the values in the file would then take the place of newer ones.
  if (state.secretsChange && !usedFile(state.secretsChange.to)) throw new HostingRefusal('PENDING_OPERATION', {}, 'The service may have no secrets file any more: run secrets or secrets-file-off again');
}
/** True when the service's secrets are typed in the Archil console, not carried in these settings: live with bots. */
export const consoleHeld = (cfg) => cfg.mode === 'live' && !cfg.healthOnly;
/**
 * Whether the service is made with each program as its own user (deploy/isolate.js). Always, except for a test rehearsal whose settings
 * say separateUsers: "off": then the variable is left out altogether, as on the live service, which was made before it existed.
 */
export const separateUsersEnv = ({ mode, separateUsers }) => (mode === 'test' && separateUsers === 'off' ? {} : { ARCHIE_SEPARATE_USERS: 'on' });
/** A test's first switch that is always rejected, to rehearse the way back (archil.js update). Never live. */
export const REHEARSED_FAILURES = Object.freeze(['after-ready', 'cleanup-unreachable']);
// The same accounts as people_propose in the database takes.
const OWNER = /^(slack:[UW][A-Z0-9]{1,30}|discord:[0-9]{5,20})$/;
const FIELDS = new Set(['rehearseFailure', 'separateUsers', 'apiKey', 'runtimeApiKey', 'sealKey', 'backupKey', 'healthOnly', 'region', 'mode', 'deployment', 'source', 'registryAuth', 'keeper', 'env', 'migrationPolicy', 'peopleOwner']);
const text = (v) => typeof v === 'string' && v.length > 0 && v === v.trim() && !/[\r\n\0]/.test(v);
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const only = (entry, fields) => object(entry) && Object.keys(entry).every((field) => fields.has(field));

export function parseHostingSettings(raw) {
  try {
    const cfg = JSON.parse(raw);
    if (!only(cfg, FIELDS) || !text(cfg.apiKey)) throw new Error();
    // Health only: the service gets no Archil key at all, so there is no runtime key to name. Live: it's typed in the
    // console, never carried here.
    if (cfg.healthOnly !== undefined && cfg.healthOnly !== true) throw new Error();
    if (cfg.healthOnly || consoleHeld(cfg) ? cfg.runtimeApiKey !== undefined : !text(cfg.runtimeApiKey)) throw new Error();
    if (consoleHeld(cfg) && object(cfg.env) && CONSOLE_SECRETS.some((name) => name in cfg.env)) throw new Error();
    // No chat credentials, invitations or vault key either: the service only proves it starts and answers.
    if (cfg.healthOnly && (!object(cfg.env) || Object.keys(cfg.env).length > 0)) throw new Error();
    // The control plane accepts the bearer key with or without this prefix.
    const operatorKey = cfg.apiKey.replace(/^key-/, '');
    const runtimeKey = cfg.runtimeApiKey === undefined ? null : cfg.runtimeApiKey.replace(/^key-/, '');
    const includesArchilKey = (value) => value.includes(operatorKey) || (runtimeKey !== null && value.includes(runtimeKey));
    if (!operatorKey || runtimeKey === '' || operatorKey === runtimeKey
        || cfg.region !== 'aws-us-west-2' || typeof cfg.keeper !== 'boolean'
        || (cfg.mode === 'live' && PRE_LOADER_HOST_IMAGES.includes(String(cfg.source).slice(-64)))
        || !text(cfg.source) || !/^ghcr\.io\/luca-archil\/archie-bot\/archie-host@sha256:[a-f0-9]{64}$/.test(cfg.source)
        // Without registryAuth the public image is pulled anonymously; a half-set pair is refused.
        || (cfg.registryAuth !== undefined && (!only(cfg.registryAuth, new Set(['username', 'password']))
          || !text(cfg.registryAuth.username) || !text(cfg.registryAuth.password)))
        || !only(cfg.env, SERVICE_ENV) || !Object.values(cfg.env).every((v) => typeof v === 'string'
          && !/[\r\n\0]/.test(v) && !includesArchilKey(v))
        // The isolation and slack-coloc probes (deploy/probe-*.js) run on a test rehearsal only; live never accepts it.
        || (cfg.env?.ARCHIE_PROBE !== undefined && (cfg.mode !== 'test' || !['isolation', 'slack-coloc'].includes(cfg.env.ARCHIE_PROBE) || cfg.healthOnly))
        || (cfg.env.ARCHIE_DB_POOL_MAX !== undefined && !validPoolSize(cfg.env.ARCHIE_DB_POOL_MAX))
        || (cfg.env.ARCHIE_MACHINE_MB !== undefined && !validMachineSize(cfg.env.ARCHIE_MACHINE_MB))
        || (cfg.env.ARCHIE_RELAY !== undefined && relayProblem(cfg.env))
        || (cfg.env.ARCHIE_SIGN_IN !== undefined && !['on', 'off'].includes(cfg.env.ARCHIE_SIGN_IN))
        || (cfg.env.ARCHIE_PAGE_CHAT !== undefined && !['on', 'off'].includes(cfg.env.ARCHIE_PAGE_CHAT))
        || (cfg.env.ARCHIE_HOOKS !== undefined && (!['on', 'off'].includes(cfg.env.ARCHIE_HOOKS) || (cfg.env.ARCHIE_HOOKS === 'on' && cfg.env.ARCHIE_RELAY !== 'on')))
        || (cfg.env.ARCHIE_EVENTS !== undefined && (!['on', 'off'].includes(cfg.env.ARCHIE_EVENTS) || (cfg.env.ARCHIE_EVENTS === 'on' && cfg.env.ARCHIE_RELAY !== 'on')))
        || (cfg.env.ARCHIE_CONTACT !== undefined && !validContact(cfg.env.ARCHIE_CONTACT))
        // ARCHIE_SETTINGS=env tells a test rehearsal to take its settings from the environment, not the image's file: never live.
        || (cfg.env?.ARCHIE_SETTINGS !== undefined && (cfg.mode !== 'test' || cfg.env.ARCHIE_SETTINGS !== 'env'))
        || toolsPeopleProblem(cfg.env) || discordSettingsProblem(cfg.env)
        || (cfg.registryAuth !== undefined && [cfg.registryAuth.username, cfg.registryAuth.password].some(includesArchilKey))
        || !['live', 'test'].includes(cfg.mode)
        // A rehearsal of a service without separate users (separateUsersEnv): said in full, and never for live.
        || (cfg.separateUsers !== undefined && (cfg.mode !== 'test' || cfg.separateUsers !== 'off'))
        || (cfg.rehearseFailure !== undefined && (cfg.mode !== 'test' || !REHEARSED_FAILURES.includes(cfg.rehearseFailure)))
        || (!text(cfg.deployment) || (cfg.mode === 'live' ? cfg.deployment !== 'live' : !/^[a-z0-9]{8,20}$/.test(cfg.deployment)))
        // Who may change the list of people (requirePeopleFloor): one Slack or Discord account. Only the people action switches it on.
        || (cfg.peopleOwner !== undefined && (cfg.healthOnly || typeof cfg.peopleOwner !== 'string' || !OWNER.test(cfg.peopleOwner)))
        || (cfg.migrationPolicy !== undefined && cfg.migrationPolicy !== 'backward-compatible')
        // The record's seal: 32 random bytes, kept only in these private settings. Live needs one; a test rehearsal
        // without one is sealed with the operator key, which may be a placeholder (pre-live 5).
        || (cfg.sealKey !== undefined && (!sealKeyBytes(cfg.sealKey) || includesArchilKey(cfg.sealKey)
          || Object.values(cfg.env).some((v) => v.includes(cfg.sealKey))
          || (cfg.registryAuth !== undefined && [cfg.registryAuth.username, cfg.registryAuth.password].some((v) => v.includes(cfg.sealKey)))))
        || (cfg.mode === 'live' && cfg.sealKey === undefined)
        // The backup key seals database dumps (archil-maintenance.js). Live keeps ARCHIE_VAULT_KEY only in the Archil
        // console, so its releases need this one: 32 random bytes, kept only in these private settings (pre-live 19).
        || (cfg.backupKey !== undefined && (!sealKeyBytes(cfg.backupKey) || cfg.backupKey === cfg.sealKey || includesArchilKey(cfg.backupKey)
          || Object.values(cfg.env).some((v) => v.includes(cfg.backupKey))
          || (cfg.registryAuth !== undefined && [cfg.registryAuth.username, cfg.registryAuth.password].some((v) => v.includes(cfg.backupKey)))))
        // Bots run only on a gate-passed image: both set to the same one, or neither (a test rehearsal, or health only).
        || (IMAGE_ENV.some((name) => cfg.env[name] !== undefined) || (cfg.mode === 'live' && !cfg.healthOnly)
          ? cfg.env[IMAGE_ENV[0]] !== cfg.env[IMAGE_ENV[1]] || !GATE_PASSED_IMAGE_IDS.includes(cfg.env[IMAGE_ENV[0]]) : false)) {
      throw new Error();
    }
    return cfg;
  } catch {
    // JSON errors can contain the bytes that failed to parse.
    throw new Error('Invalid private hosting settings');
  }
}

/**
 * What the app service gets from the settings: a health-only service gets no Archil variable at all, and a live one
 * gets no secret (they're typed in the console, CONSOLE_SECRETS).
 */
export function serviceEnv(cfg) {
  // A rehearsal keeps its own settings (the image may carry a release's file or none); a live service never has this name.
  const rehearsal = cfg.mode === 'test' ? { ARCHIE_SETTINGS: 'env' } : {};
  if (cfg.healthOnly) return { ...cfg.env, ...rehearsal };
  // Values read from the release file for the plan and prompts are not sent as environment: the file in the image is the one source.
  const own = cfg.releaseSettings === undefined ? cfg.env : Object.fromEntries(Object.entries(cfg.env).filter(([name]) => !SETTING_NAMES.includes(name)));
  const env = { ...own, ...rehearsal };
  if (consoleHeld(cfg)) return { ...env, ARCHIL_REGION: cfg.region };
  return { ...env, ARCHIL_API_KEY: cfg.runtimeApiKey, ARCHIL_REGION: cfg.region };
}

/** True when an environment holds no Archil variable and no value containing the operator key. */
export function keyless(env, cfg) {
  const operatorKey = cfg.apiKey.replace(/^key-/, '');
  return Object.entries(env ?? {}).every(([name, value]) => !/^ARCHIL_/i.test(name)
    && (typeof value !== 'string' || !value.includes(operatorKey)));
}

export async function readHostingSettings(file) {
  try { return parseHostingSettings(await readFile(file, 'utf8')); }
  catch { throw new Error('Invalid private hosting settings'); }
}

export function hostingNames({ mode, deployment }) {
  if (mode === 'live' && deployment === 'live') return LIVE_NAMES;
  if (mode !== 'test' || !/^[a-z0-9]{8,20}$/.test(deployment)) throw new Error('Invalid hosting namespace');
  const prefix = `archie-test-${deployment}`;
  return Object.freeze(Object.fromEntries(Object.entries(LIVE_NAMES).map(([slot, name]) => [
    slot, name === 'archie' ? prefix : `${prefix}-${name.slice('archie-'.length)}`,
  ])));
}

function ordered(value) {
  if (Array.isArray(value)) return value.map(ordered);
  if (!object(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((name) => [name, ordered(value[name])]));
}

const mac = (key, value) => createHmac('sha256', key).update(JSON.stringify(ordered(value))).digest('hex');
// A health-only setup only trusts a record that was written in health-only mode from the start, so it can
// never adopt a service that was configured with a runtime key (records from before the mode included).
const immutable = (state, cfg) => state.version === 2 && state.mode === cfg.mode
  && (state.healthOnly === true) === (cfg.healthOnly === true)
  && state.separateUsers === cfg.separateUsers // made one way, never carried on the other
  && state.region === cfg.region && state.deployment === cfg.deployment && object(state.entries) && Array.isArray(state.retainedImages);

const sealOf = (cfg) => (cfg.sealKey !== undefined ? Buffer.from(cfg.sealKey, 'base64') : cfg.apiKey);

export function authenticatedRecord(storage, cfg) {
  let entries;
  let retainedImages;
  let latest;
  function load() {
    if (!entries) throw new Error('Read the guarded deployment record first');
    return entries;
  }

  return {
    get entries() { return load(); },
    get retainedImages() { return retainedImages; },
    /** What the command of every start must say about the list of people (archil-guard.js), by the record as it was last read or written. */
    get peopleLaunch() { load(); return latest && peopleLaunch(latest); },
    retainImage(image) { retainedImages.push(image); },
    async checkpoint(fields = {}) {
      if (!latest?.pending) throw new Error('No pending creation to record');
      await this.write({ ...latest, ...fields });
    },
    async read() {
      const signed = await storage.read();
      if (Object.keys(signed).length === 0) {
        entries = {};
        retainedImages = [];
        return {};
      }
      const { seal, body } = signed;
      if (!object(body) || !immutable(body, cfg) || typeof seal !== 'string' || !/^[a-f0-9]{64}$/.test(seal)
          || !timingSafeEqual(Buffer.from(seal, 'hex'), Buffer.from(mac(sealOf(cfg), body), 'hex'))) {
        throw new Error('The deployment record does not match the confirmed account, region and mode');
      }
      entries = body.entries;
      retainedImages = body.retainedImages;
      latest = body;
      return body;
    },
    async write(value) {
      const body = {
        ...value, version: 2, mode: cfg.mode, region: cfg.region, deployment: cfg.deployment,
        ...(cfg.healthOnly ? { healthOnly: true } : {}), ...(cfg.separateUsers !== undefined ? { separateUsers: cfg.separateUsers } : {}), entries: load(), retainedImages,
      };
      await storage.write({ body, seal: mac(sealOf(cfg), body) });
      latest = body;
    },
  };
}

/** A record seal key: exactly 32 bytes, in canonical base64. */
function sealKeyBytes(text) {
  return typeof text === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(text) && Buffer.from(text, 'base64').length === 32;
}

/**
 * The key that seals and opens database dumps: backupKey when set. Live holds ARCHIE_VAULT_KEY only in the Archil
 * console, so it needs backupKey; a test rehearsal may still use the ARCHIE_VAULT_KEY from its settings.
 */
export function backupKeyOf(cfg) {
  if (cfg.backupKey !== undefined) return cfg.backupKey;
  return !consoleHeld(cfg) && vaultKeyBytes(cfg.env?.ARCHIE_VAULT_KEY) ? cfg.env.ARCHIE_VAULT_KEY : null;
}

/**
 * Refuses when the recorded image, the one a failed update goes back to, is below the floor of an earlier release: once an image whose
 * gateway reads by name was recorded, none other may start again. (state.namedReads is the image it was recorded for, so another image
 * never inherits it, and no settings revision has a say in it.)
 */
export function requireReadsFloor(state) {
  if (state.namedReads !== undefined && state.namedReads !== state.image) {
    throw new HostingRefusal('READS_FLOOR', {}, 'The recorded image is not the one recorded as reading the gateway tables by name');
  }
}

/**
 * The same for the list of people. peopleList is written before the first start that goes by the list in the database is sent (archil.js
 * switchPeople) and stays, whatever comes of that start: from then on none that goes by the lists in the environment may start again, or
 * somebody the owner has removed since would be let in. (peopleList.image is the image it was recorded for, so another never inherits it.)
 */
export function requirePeopleFloor(state) {
  if (state.peopleList !== undefined && state.peopleList.image !== state.image) {
    throw new HostingRefusal('PEOPLE_FLOOR', {}, 'The recorded image is not the one recorded as going by the list of people in the database');
  }
}

/**
 * Who may change the list, with the workspace and the app they do it in: the release's own. Discord has no workspace.
 * cfg: the whole settings, the release file's names included (serviceEnv leaves those out). Undefined when they name none that is whole.
 */
export function peopleTarget(cfg) {
  const { SLACK_TEAM_ID, SLACK_APP_ID, DISCORD_APP_ID } = cfg.env ?? {};
  const target = !cfg.peopleOwner ? {} : cfg.peopleOwner.startsWith('slack:')
    ? { owner: cfg.peopleOwner, workspace: SLACK_TEAM_ID, app: SLACK_APP_ID } : { owner: cfg.peopleOwner, workspace: '', app: DISCORD_APP_ID };
  return parsePeople(['people', '0'.repeat(64), target.owner, target.workspace, target.app].join(':')) ? target : undefined;
}

/** What create, update and the like get from the settings: only the service's own environment, and apart from it whom the list is for. */
export const deploymentOptions = (cfg) => ({ ...cfg, env: serviceEnv(cfg), people: peopleTarget(cfg) });

/**
 * Once recorded, the list keeps its owner, workspace and app, in every action. A start sent for the owner before could otherwise arrive
 * after the new one's and give the list back (the same restore id, so nothing tells which is newer). target: peopleTarget(cfg).
 */
export function requirePeopleKept(state, target) {
  if (state.peopleList === undefined) return;
  if (!target || ['owner', 'workspace', 'app'].some((name) => state.peopleList[name] !== target[name])) {
    throw new HostingRefusal('PEOPLE_OWNER', {}, 'The list of people is recorded with another owner, workspace or app');
  }
}

/**
 * The people action: the accepted image starts again, now going by the list in the database; run again, it only looks for that start. Nothing
 * else may be open, and it must be the very release that these settings name. Returns whom the list is for.
 */
export function requirePeopleStep(state, cfg) {
  if (!state.configured || state.pending || state.replacementImage || state.loginSwitch || state.discordKey?.state === 'started') {
    throw new HostingRefusal('PENDING_OPERATION', {}, 'An earlier operation is not finished');
  }
  if (keyHeld(state)) throw new HostingRefusal('DISCORD_KEY_UNKNOWN', {}, 'The recorded image may not start again: finish an update first');
  if (cfg.source !== state.source) throw new HostingRefusal('RECORD_MISMATCH', {}, 'The settings name another image than the one that was accepted');
  if (cfg.releaseSettings !== state.settingsDigest) throw new HostingRefusal('RELEASE_SETTINGS_CHANGED', {}, 'The release settings file is not the running release\'s');
  requirePeopleFloor(state);
  requireReadsFloor(state);
  if (fallbackLogins(state) !== 'program') throw new HostingRefusal('LOGIN_FLOOR', {}, 'The recorded image has no database login per program');
  const target = peopleTarget(cfg);
  if (!target) throw new HostingRefusal('PEOPLE_OWNER', {}, 'The settings must name the owner of the list of people, and the release their workspace and app');
  requirePeopleKept(state, target);
  return target;
}

/**
 * What every start must say in its command once the list is recorded, or undefined. All of it comes from the signed record, and none of it
 * is secret: the owner still signs in for each change. An image that does not know the list takes no such command, so it can't start.
 */
export function peopleLaunch(state) {
  if (state.peopleList === undefined) return undefined;
  const { owner, workspace, app } = state.peopleList;
  const part = ['people', peopleGeneration(state, state), owner, workspace, app].join(':');
  if (!parsePeople(part)) throw new HostingRefusal('RECORD_MISMATCH', {}, 'The recorded list of people is not whole');
  return part;
}

/**
 * Which restore the list of people belongs to. The database keeps the one its owner confirmed the list under, and holds the list when a
 * start brings another. Made from the ids in the signed record: a backup is only ever restored into a new disk and database, so what it
 * brings back is always held, with nothing to count and nothing to forget. A database that Archil itself turned back in place keeps its
 * id: that can't be seen here.
 */
export function peopleGeneration({ data, database }, { mode, deployment, region }) {
  if (![data, database].every((id) => typeof id === 'string' && id)) throw new HostingRefusal('RECORD_MISMATCH', {}, 'The record names no disk and database');
  return createHash('sha256').update(JSON.stringify(['people', region, mode, deployment, data, database])).digest('hex');
}

/**
 * Which database login the programs of the recorded image use, the one a failed update goes back to. 'program': it was recorded with a
 * login for each. 'admin': no release with those was ever recorded, so it is from before them. Anything else refuses: once there was
 * one, no image without them may start again. (state.programLogins is the image it was recorded for, so another image never inherits it.)
 */
export function fallbackLogins(state) {
  if (state.programLogins === undefined) return 'admin';
  if (state.programLogins !== state.image) throw new HostingRefusal('LOGIN_FLOOR', {}, 'The recorded image is not the one recorded with a database login per program');
  return 'program';
}

// Whether a failed update may only go back once the new image's launch has said that it has no Discord key: the image before would take one.
const keyHoldsFallback = (state, cfg) => keyHeld(state) || (state.keyAbsence === undefined
  && cfg.releaseRevision !== undefined && state.discordKey === undefined && state.keylessLaunch === undefined);
const KEY_HOLD = 'ONLY IF THE NEW IMAGE\'S OWN LAUNCH HAS SAID THAT IT HAS NO DISCORD KEY. If it finds the key, or never says, NOTHING STARTS AGAIN AND ARCHIE STAYS DOWN until a signed discord-key-remove, or an update run again, proves that there is none. ';

function fallbackOf(state, cfg) {
  return `${keyHoldsFallback(state, cfg) ? KEY_HOLD : ''}${imageBefore(state, cfg)}`;
}
function imageBefore(state, cfg) {
  requireReadsFloor(state);
  requirePeopleFloor(state);
  const logins = fallbackLogins(state);
  const image = `${state.image} (source ${state.source})`;
  if (logins === 'program') return `if the new image is not ready, image ${image} starts again; each of its programs has its own database login`;
  // The one exception (Red Team, Dec 22): a failed first switch, with own Discord apps off, which they are without separate users.
  if (cfg.releaseRevision !== undefined && cfg.env.ARCHIE_SEPARATE_USERS !== 'off') {
    throw new HostingRefusal('LOGIN_FLOOR', {}, 'The first release with a database login per program must run without separate users');
  }
  return `if the new image is not ready, image ${image} starts again, and ITS PROGRAMS GET THE ADMIN DATABASE LOGIN, as they have today; only until a release with a login per program is recorded. The operator first ends the new image's database logins over its own admin connection to the recorded database, and says whether that is confirmed`;
}

/**
 * Whether an update of this recorded state only takes an unfinished first switch back: no new image is started. One answer for the plan,
 * the operator (which then asks the registry nothing: the way back must not depend on the rejected image) and the update itself.
 */
export const takesSwitchBack = (state) => state.loginSwitch !== undefined && Boolean(state.replacementImage);

export function hostingPlan({ action, cfg, state, recordFile, revision, backup, writtenAt, secret }) {
  if (!['create', 'update', 'restore', 'cleanup', 'clear-pending', 'adopt', 'secrets', 'discord-key', 'discord-key-remove', 'release-1-return', 'secret', 'secrets-file-off', 'people', 'copy-backups'].includes(action)) throw new Error('Unknown hosting action');
  if (['secret', 'secrets-file-off'].includes(action)) requireSecretStep(state, cfg, action === 'secret' ? String(secret) : undefined);
  if (['update', 'release-1-return', 'people'].includes(action)) requireSecretsSettled(state, action);
  if (['secrets', 'discord-key'].includes(action)) requirePeopleSettled(state);
  if (['secrets', 'discord-key'].includes(action) && !(consoleHeld(cfg) && state.configured && !state.pending && !state.replacementImage)) {
    throw new Error('Secrets go only to a configured live service with no update in progress');
  }
  if (['secrets', 'discord-key'].includes(action) && keyHeld(state)) throw new HostingRefusal('DISCORD_KEY_UNKNOWN', {}, 'The recorded image may not start again: finish an update first');
  if (action === 'discord-key') {
    if (cfg.env.ARCHIE_OWN_APPS !== 'on' || cfg.env.ARCHIE_SEPARATE_USERS !== 'on') {
      throw new HostingRefusal('DISCORD_KEY_EARLY', {}, 'The Discord key needs a release with separate users and own Discord apps on');
    }
    requireDiscordKeyStep(state);
  }
  if (action === 'discord-key-remove') {
    if (!consoleHeld(cfg) || cfg.releaseSettings === undefined) throw new Error('Only a live service has a Discord key to remove');
    requireKeyRemoval(state, cfg.source);
  }
  if (action === 'release-1-return') {
    if (!consoleHeld(cfg) || cfg.releaseSettings === undefined) throw new Error('Only the live service has this update to take back');
    requireRelease1Return(state, cfg.source);
    returnWrittenAt(writtenAt);
  }
  if (action === 'update') requirePeopleKept(state, peopleTarget(cfg));
  const people = action === 'people' ? requirePeopleStep(state, cfg) : undefined;
  if (action === 'adopt' && (!['app', 'keeper'].includes(state.pending) || 'install' in state || 'installSent' in state)) {
    throw new Error('Adopt only takes a pending service marker from a record that predates the install mark');
  }
  if (action === 'cleanup' && cfg.mode !== 'test') throw new Error('Cleanup only accepts a test rehearsal');
  // clear-pending also drops a pending replacement image that never ran: an update that stopped after building it.
  const pendingImage = action === 'clear-pending' && !state.pending && state.entries?.replacementImage;
  // Or it finishes ending the logins of a failed first switch, and nothing else.
  const pendingLogins = action === 'clear-pending' && !state.pending && !pendingImage && state.loginSwitch !== undefined;
  // Or it gives up a change of the secrets file that Archil never answered (archil.js giveUpSecretsChange).
  const givenUp = action === 'clear-pending' && !state.pending && !pendingImage && !pendingLogins && state.secretsChange;
  // An update that finds a first switch unfinished takes it back (archil.js update).
  const takenBack = action === 'update' && takesSwitchBack(state);
  const ending = state.loginSwitch && `the database logins and sessions of attempt ${state.loginSwitch.attempt} are ended in recorded database ${state.entries?.database?.id ?? state.database}, and a role that blocks its late start is made there`;
  if (action === 'clear-pending' && !pendingImage && !pendingLogins && !givenUp && !['app', 'keeper'].includes(state.pending)) throw new Error('No pending service marker to clear');
  if (action === 'clear-pending' && !pendingImage && !pendingLogins && !givenUp && !(state.install?.slot === state.pending && state.install.sent === false && !state.installSent)) {
    throw new Error('The install request may have been sent; its marker cannot be cleared');
  }
  if (action === 'restore' && !/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/.test(backup ?? '')) {
    throw new Error('Use a completed timestamped backup name');
  }
  // Update backs up and restore opens a backup, both with the backup key (archil-maintenance.js): backupKey, or for a
  // test rehearsal without one, ARCHIE_VAULT_KEY. Checked here, before anything is made, so neither can build an image
  // or a disk and only then find it missing. A health-only setup holds neither, so it can't update or restore: it is rebuilt.
  if (action === 'copy-backups' && !(state.data && state.backups)) throw new Error('The record names no data disk and backups disk');
  if (['update', 'restore', 'copy-backups'].includes(action) && !backupKeyOf(cfg)) {
    throw new HostingRefusal('BACKUP_KEY', {}, consoleHeld(cfg) ? 'Update, restore and copy-backups need backupKey (32 bytes as base64) in the settings'
      : 'Update, restore and copy-backups need backupKey or ARCHIE_VAULT_KEY (32 bytes as base64) in the settings');
  }
  const names = hostingNames(cfg);
  const recorded = Object.entries(state.entries ?? {}).map(([slot, item]) => [slot, item.kind, item.name, item.id, item.createdAt]);
  const unused = state.entries?.image;
  const setsAside = action === 'create' && unused && unused.source !== cfg.source && !state.entries.app && !state.entries.keeper && !state.entries.replacementImage;
  const plan = {
    action, mode: cfg.mode, deployment: cfg.deployment, region: cfg.region,
    release: revision, record: resolve(recordFile), source: cfg.source, keeper: cfg.keeper,
    // Shown in the preview and bound by the fingerprint: approving one mode never runs the other.
    pull: cfg.registryAuth ? 'registry credentials' : 'anonymous: public image, no registry credentials',
    runtime: cfg.healthOnly ? 'health-only: no Archil key in the service'
      : consoleHeld(cfg) ? 'none sent: Luca types the runtime key and secrets in the Archil console' : 'runtime Archil key in the service',
    sandboxImage: cfg.env.ARCHIE_SANDBOX_IMAGE_ID ?? 'none: bots stay off',
    // The release file the prompts and this preview were read from (its hash), or none for a rehearsal.
    releaseSettings: cfg.releaseSettings ?? 'none',
    ...(cfg.releaseRevision !== undefined ? { releaseRevision: cfg.releaseRevision } : {}),
    // Only when set, so plans without it keep their output.
    ...(cfg.separateUsers !== undefined ? { separateUsers: 'off: the image runs without separate users, as live does (test only)' } : {}),
    ...(cfg.env.ARCHIE_TOOLS_PEOPLE !== undefined ? { toolsPeople: peopleOf(cfg.env.ARCHIE_TOOLS_PEOPLE) } : {}),
    recordSeal: cfg.sealKey !== undefined ? 'its own secret' : 'the operator key (test only)',
    names, recorded, ...(setsAside ? { image: `import the source; recorded image ${unused.id} runs nowhere and stays retained, never deleted` } : {}),
    ...(['update', 'restore', 'copy-backups'].includes(action) ? { backupSeal: cfg.backupKey !== undefined ? 'its own backup key' : 'ARCHIE_VAULT_KEY (test only)' } : {}),
    ...(action === 'discord-key-remove' ? {
      discordKeyRemoval: `starts the stopped update's image ${state.replacementImage} once more, as a new launch that refuses the key, with ARCHIE_DISCORD_KEY left out; recorded image ${state.image} is NOT started. If that launch says there is no key, the image goes on and may back up, migrate and serve, still not accepted; then run update again. If the key is still there, or it says nothing, ARCHIE STAYS DOWN and only this step or an update of the same image may follow`,
    } : {}),
    ...(action === 'release-1-return' ? {
      release1Return: `starts recorded image ${state.image} (source ${state.source}) again with its recorded command, in place of the stopped update's image ${state.replacementImage}; sends the image and the command only, no environment and no secret. THAT IMAGE WOULD TAKE A DISCORD KEY IF ONE WERE THERE, and launch ${state.replacementLaunch} never said at /healthz that there is none. Accepted instead, and checked again before anything is sent: the service has exactly that launch's command, which refuses the key first; Archil's time of the last write of the service is ${writtenAt}, the one that the stopped update's own watcher saw, read again right before sending; from a minute after it the day log ends with at least 20 stops, each at its own time and with a word that only that image has, for a refusal AFTER that check; the log never names the key; it left no backup marker; the database is at migration ${RELEASE_1_RETURN.applied}; and there is no Discord token file and no own app in the database. NOT PROVEN BY THIS ACTION, because Archil returns no environment and that time only supports it: that from the secrets form of Dec 21 until this action has finished nobody else writes the service or its environment, here, in Archil's console or by another operator, and that no key step ran. The day log is a file that release 1's programs could write to. No start can migrate meanwhile: this action holds the database's migration lock from before it reads that evidence until ${RELEASE_1_RETURN.holdMs / 1000} seconds after it is sent, and sends nothing without it. If that connection is lost AFTER sending, or Archil keeps the replaced instance longer, that image could still migrate. A lost connection ends the action with RETURN_UNFENCED, and the migrations must be read again. If they were applied, it ends with RETURN_MIGRATED: release 1 runs, but can't end accounts until a newer release is live. BOTH APPROVERS COMPARE THAT TIME WITH THE UPDATE'S WATCHER, ACCEPT THAT EVIDENCE AND CONFIRM THAT STATEMENT. When the image is healthy the stopped update leaves the record and its image stays retained`,
    } : {}),
    ...(['secrets', 'discord-key', 'discord-key-remove'].includes(action) ? {
      secrets: `set ${liveSecretNames(cfg, { discordKey: asksDiscordKey(action, state) }).join(', ')} on the recorded app service, in one update that resends its full environment, image and command; typed at hidden prompts after this plan, never shown, stored or recorded`,
    } : {}),
    ...(action === 'discord-key' ? {
      discordKey: `opens own Discord apps on recorded image ${state.image}; ${state.discordKey ? 'this step was started before and is sent again; refused unless the running start proves that it already has a key, or, without one, is the one in isolationPass' : 'refused if the data disk already has a Discord token file, and unless the running start is still the one in isolationPass'}; it is recorded as set only when a new start proves that web and worker have the key, the gateway does not, and its database logins have exactly their rights; once it starts there is NO WAY BACK: a failure or a lost answer is fixed by running it again or by a newer release, never by an older image`,
    } : {}),
    ...(action === 'secret' ? {
      secret: `change ${secret} only: typed at one hidden prompt after this plan, sealed so that only archie can open it, and written as a new file on recorded data disk ${state.entries?.data?.id ?? state.data}; then recorded image ${state.image} starts again with that file named in its command, and no environment is sent. If no start says that it uses the file, archie starts again with ${usedFile(state.secretsFile) ? `the file before it (${state.secretsFile.slice(0, 16)})` : 'no file, as now'}`,
    } : {}),
    ...(action === 'secret' && state.secretsChange ? {
      unfinishedSecret: `an earlier secret step stopped before it was known whether file ${usedFile(state.secretsChange.to)?.slice(0, 16)} is used. If the running start uses it, it is kept and this value is added to it; if the service does not name it, this step refuses: that change may still arrive, and only clear-pending gives it up`,
    } : {}),
    ...(action === 'secrets-file-off' ? {
      secretsFileOff: `starts recorded image ${state.image} again without the secrets file ${(usedFile(state.secretsFile) ?? usedFile(state.secretsChange?.to) ?? 'none').slice(0, 16)}: EVERY VALUE CHANGED WITH secret GOES BACK TO THE ONE TYPED BEFORE IT IN THE FULL FORM, which may be revoked by now. Sends no environment; the file stays on the disk`,
    } : {}),
    ...(['secrets', 'discord-key', 'discord-key-remove'].includes(action) && usedFile(state.secretsFile) ? {
      secretsFile: 'the values typed now replace the ones in the secrets file: the service starts without that file, so type each value as it is NOW',
    } : {}),
    // What the two who approve this plan are asked to look at (Red Team, Dec 22): it is part of the fingerprint they confirm.
    ...(action === 'discord-key' && state.discordKey?.state !== 'set' && state.livePass ? {
      isolationPass: { review: 'BOTH APPROVERS REVIEW THIS PASS. The running start\'s launcher found its three programs apart and without the key, and the database showed their logins with exactly their rights. Any restart makes it worthless: run isolation-check and plan again. A restart in the moment between the last look and Archil\'s handling of the update cannot be seen: the new start then checks its own programs before it uses the key', ...state.livePass },
    } : {}),
    ...(action === 'update' ? { fallback: fallbackOf(state, cfg) } : {}),
    ...(action === 'copy-backups' || (action === 'update' && !takenBack) ? {
      copyBackups: `${action === 'update' ? 'once the release is recorded, ' : ''}reads the database backups that ${action === 'update' ? 'this image\'s start' : 'the starts of the recorded images'} took on data disk ${state.data}, WHOLE DATABASE DUMPS INCLUDED, and writes a copy, sealed with the backup key, to backups disk ${state.backups}. Only a backup that archie's launcher vouched for, recorded at its update, becomes a copy that restore takes; any other is kept as unverified. A copy that is there already is checked and kept. The copying deletes nothing, changes nothing on the data disk${action === 'update' ? '; if copying fails the release stays' : ', starts nothing and does not connect to the database'}`,
    } : {}),
    ...(action === 'update' && !takenBack ? {
      expireBackups: `last, once this release's backup has its copy: DELETES, on data disk ${state.data} and backups disk ${state.backups}, the backups that releases made MORE THAN 7 DAYS AGO, but only those with a sealed copy that says so, older than the newest copy of a release's backup that restore takes. That copy, this release's folder, the newest whole one on the data disk and any without a copy stay. With no such copy it deletes nothing; if deleting fails the release stays`,
    } : {}),
    ...(people ? {
      peopleList: `${state.secretsChange ? `SENDS NOTHING: only looks whether the start sent at ${state.secretsChange.at} has arrived, which ` : state.peopleList ? 'sends nothing if the service already has this start, and otherwise ' : ''}starts recorded image ${state.image} again with ${state.peopleList ? 'the same list of people' : 'who may use archie taken from the list in the database, no longer from the environment'}. Only ${people.owner}${people.workspace ? ` in workspace ${people.workspace}` : ''}, through app ${people.app}, can change the list. NO WAY BACK, and THE OWNER CANNOT BE CHANGED AFTERWARDS: this is recorded before the start is sent, and from then on no image that goes by the environment starts, also if this start fails. Then archie may be down until this action is run again or another image that knows the list is released`,
    } : {}),
    ...(action === 'update' && !takenBack && (state.peopleList || cfg.peopleOwner !== undefined) ? {
      peopleList: state.peopleList ? `stays on, and only ${state.peopleList.owner} can change it` : 'STAYS OFF: this update goes by the lists in the environment; the people action switches the list on afterwards',
    } : {}),
    ...(people || (action === 'update' && state.peopleList) ? { peopleGeneration: peopleGeneration(state, cfg) } : {}),
    ...(action === 'update' && cfg.rehearseFailure !== undefined && !takenBack ? {
      rehearseFailure: `${cfg.rehearseFailure} (test only): the new image is ALWAYS REJECTED once it is healthy and captured, and the recorded image starts again${cfg.rehearseFailure === 'cleanup-unreachable' ? '; ending its logins is made to fail' : ''}`,
    } : {}),
    ...(action === 'update' && state.loginSwitch ? {
      unfinishedSwitch: takenBack
        ? `attempt ${state.loginSwitch.attempt} is TAKEN BACK, never carried on: ${ending}; then recorded image ${state.entries?.image?.id ?? state.image} starts again on the app service${keyHoldsFallback(state, cfg) ? ', but only on the condition in fallback; without it nothing is ended or started' : ''}, ALSO WHEN ENDING THE LOGINS IS NOT CONFIRMED. The new image is not accepted; another switch needs a new plan`
        : `attempt ${state.loginSwitch.attempt}: first, ${ending}; the update goes on only when that is confirmed`,
    } : {}),
    ...(backup ? { backup } : {}), ...(state.pending ? { pending: state.pending } : {}),
    ...(action === 'adopt' ? {
      adopt: `keep this record and every recorded ID; remove the pending ${state.pending} marker only if each recorded resource reads back by ID, name and creation time, no planned name is in use elsewhere, and recorded disk ${state.entries?.[state.pending === 'keeper' ? 'keeperDisk' : 'data']?.id} lists no service named ${names[state.pending]}; creates and deletes nothing on Archil`,
      retainedImages: (state.retainedImages ?? []).map((item) => item.id),
      installRequest: 'unknown: the record predates the install mark; the code waits only an hour after the last recorded creation, so approvers state when the run that sent the request ran and confirm the inventory was taken well after it',
    } : {}),
    ...(pendingImage ? {
      clear: `drop pending image ${pendingImage.id} (source ${pendingImage.source}) from the record only if the recorded app service runs recorded image ${state.entries.image?.id}; it stays retained, never deleted; ${state.loginSwitch ? `before that, ${ending}, and nothing is dropped unless that is confirmed; no other change` : 'changes nothing'} on Archil`,
    } : pendingLogins ? { clear: `${ending}, and nothing else` }
      : givenUp?.people ? { clear: `give up the start that switches the list of people on, sent at ${givenUp.at}, which Archil never answered, only if the service still does not show it 15 minutes later; changes nothing on Archil. The list stays recorded, so run people again afterwards. THIS ASSUMES THAT ARCHIL WILL NOT CARRY IT OUT ANY MORE, which nothing can prove: if it still does, archie starts with image ${state.image} and ${usedFile(givenUp.to) ? `file ${usedFile(givenUp.to).slice(0, 16)}` : 'no secrets file'} in place of anything newer. Ask Archil first if you can` }
      : givenUp ? { clear: `give up the change of the secrets file sent at ${givenUp.at}, which Archil never answered, only if the service still does not show it 15 minutes later; changes nothing on Archil. THIS ASSUMES THAT ARCHIL WILL NOT CARRY IT OUT ANY MORE, which nothing can prove: if it still does, archie starts with ${usedFile(givenUp.to) ? `file ${usedFile(givenUp.to).slice(0, 16)}` : 'the values typed in that form'} in place of anything newer. Ask Archil first if you can` }
      : action === 'clear-pending' ? { clear: `remove the pending ${state.pending} marker only if recorded disk ${state.entries?.[state.pending === 'keeper' ? 'keeperDisk' : 'data']?.id} lists no service named ${names[state.pending]}; changes nothing on Archil`, installRequest: 'not sent: the guard refused before the request' } : {}),
  };
  // Bind to all settings, including credentials and the exact journal. Only
  // the commitment is printed, never credential values or their raw hashes.
  const fingerprint = createHash('sha256').update(mac(cfg.apiKey, { plan, cfg, state })).digest('hex');
  return { ...plan, fingerprint };
}

export function confirmHostingPlan(plan, confirmed) {
  if (plan.fingerprint !== confirmed) throw new Error('The current hosting plan requires its confirmed fingerprint');
}
