#!/usr/bin/env node
// npm run setup: from a clone to settings `npm start` can use, for someone running their own archie. docs/setup.md is its guide.
//
//   npm run setup                  asks for what is missing, and only that
//   npm run setup -- discord       the same for that service, checking again what is there (or: slack)
//   npm run setup -- --new-image   builds and checks the bots' machine again, after an update of the code
//
// Secrets are typed at hidden prompts, checked with the service they are for, and kept in .env, which only its owner can
// read. No message holds a value of one. What can be looked up or made here is not asked for. The settings of a chat app
// are saved together, once all of them fit.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';
import { loadConfig } from '@archie/core';
import { connect } from '@archie/db';
import { FILE_SCOPE, OWN_SCOPES } from '@archie/slack';
import { TARGETS } from '../packages/provision/scripts/shared-account.mjs';
import { inventory } from '../packages/provision/scripts/lib/archil-guard.mjs';
import { SECRET_SHAPES } from './archil-plan.js';
import { askHidden } from './secret-input.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const REGION = 'aws-us-west-2'; // the one region the image check runs in
const NEEDS = {
  discord: ['DISCORD_BOT_TOKEN', 'DISCORD_CLIENT_SECRET', 'DISCORD_APP_ID', 'DISCORD_PUBLIC_KEY'],
  slack: ['ARCHIE_WEB_URL', 'SLACK_CLIENT_ID', 'SLACK_CLIENT_SECRET', 'SLACK_SIGNING_SECRET', 'SLACK_BOT_TOKEN', 'SLACK_APP_ID', 'SLACK_TEAM_ID'],
};
/** What the shared Slack app needs: what a bot's own app does, and mentions in channels and /archie. A new one is asked to open files too (FILE_SCOPE). */
export const SLACK_SCOPES = [...OWN_SCOPES, 'app_mentions:read', 'commands'];
// View channels, send messages, read history, add reactions, make public threads, write in threads.
const DISCORD_PERMISSIONS = [10n, 11n, 16n, 6n, 35n, 38n].reduce((all, bit) => all | (1n << bit), 0n);

/** Setup can't go on, and the message says what to do. */
export class SetupStop extends Error {}

/** .env's text with these values in it. Everything else stays as it was; throws if it wouldn't read back the same. */
export function putEnv(text, values) {
  const before = parseEnv(text);
  let out = text;
  for (const [name, value] of Object.entries(values)) {
    if (/[\s#'"`\\]/.test(value)) throw new SetupStop(`${name} has a character that .env can't hold as it is`);
    const line = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=.*$`, 'gm');
    let placed = false;
    out = out.replace(line, () => { if (placed) return ''; placed = true; return `${name}=${value}`; });
    if (!placed) out += `${out && !out.endsWith('\n') ? '\n' : ''}${name}=${value}\n`;
  }
  const after = parseEnv(out);
  for (const [name, value] of Object.entries({ ...before, ...values })) {
    if (after[name] !== value) throw new SetupStop(`.env could not be changed without changing ${name}: set ${Object.keys(values).join(', ')} in it by hand`);
  }
  return out;
}

export function slackManifest(origin) {
  return {
    display_information: { name: 'archie', description: 'Your own bots, in Slack' },
    features: {
      app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
      bot_user: { display_name: 'archie', always_online: true },
      slash_commands: [{ command: '/archie', url: `${origin}/slack/commands`, description: 'Make, list or delete your bots', usage_hint: 'new <name> "<job>" | list | delete <name>', should_escape: false }],
    },
    oauth_config: { redirect_urls: [`${origin}/auth/callback`], scopes: { bot: [...SLACK_SCOPES, FILE_SCOPE] } },
    settings: {
      event_subscriptions: { request_url: `${origin}/slack/events`, bot_events: ['app_mention', 'message.im'] },
      interactivity: { is_enabled: true, request_url: `${origin}/slack/interactions` },
      org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false,
    },
  };
}
const slackAppLink = (origin) => `https://api.slack.com/apps?${new URLSearchParams({ new_app: '1', manifest_json: JSON.stringify(slackManifest(origin)) })}`;
const discordInvite = (appId) => `https://discord.com/oauth2/authorize?${new URLSearchParams({ client_id: appId, scope: 'bot applications.commands', permissions: String(DISCORD_PERMISSIONS) })}`;

function httpsOrigin(text) {
  const url = URL.canParse(text) ? new URL(text) : null;
  return url?.protocol === 'https:' && url.pathname === '/' && !url.search && !url.hash && !url.username ? url.origin : null;
}

/** What is at a path without following a link, or null. */
const at = (file) => lstatSync(file, { throwIfNoEntry: false }) ?? null;

/** Throws unless it is this user's own and no link: something else at this name could put the secrets elsewhere. */
function requireOwn(file, kind) {
  const there = at(file);
  if (there && (!(kind === 'folder' ? there.isDirectory() : there.isFile()) || there.uid !== process.getuid())) throw new SetupStop(`${file} is not a plain ${kind} of yours. Move it away and run npm run setup again`);
  return there;
}

const run = (command, args, o) => spawnSync(command, args, { encoding: 'utf8', ...o });

/** null, or why the database can't be reached: a code, never the address, which may hold a password. */
async function reachDatabase(url) {
  try {
    const db = await connect(url, { connectTimeoutMs: 5000 });
    await db.close();
    return null;
  } catch (err) { return err.code ?? err.name; }
}

/** The gate and the repro, exactly as packages/provision/README.md runs them, on a plan made here. */
function runImageCheck({ root, plan, planFile, commit, key, env }) {
  const text = JSON.stringify(plan);
  writeFileSync(planFile, text, { mode: 0o600, flag: 'wx' });
  const keep = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'NODE_EXTRA_CA_CERTS'].filter((k) => env[k]).map((k) => [k, env[k]]));
  const { status } = run(process.execPath, ['--use-system-ca', path.join(root, 'packages/provision/scripts/shared-account.mjs'), 'run',
    '--plan', planFile, '--plan-sha256', createHash('sha256').update(text).digest('hex'), '--commit', commit], { stdio: 'inherit', cwd: root, env: { ...keep, ARCHIL_API_KEY: key } });
  return status;
}

const terminal = {
  say: (text) => console.log(text),
  secret: (label) => askHidden(label),
  async ask(question) {
    if (!process.stdin.isTTY) throw new SetupStop('Setup asks questions, so run it in a terminal');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const left = new Promise((_, reject) => { rl.once('close', () => reject(new Error('Cancelled'))); });
    left.catch(() => {});
    try { return (await Promise.race([rl.question(question), left])).trim(); } finally { rl.close(); }
  },
};

/**
 * @param {{ args?: string[], env?: Record<string, string|undefined>, root?: string, io?: typeof terminal, fetch?: typeof globalThis.fetch,
 *   listAccount?: typeof inventory, database?: typeof reachDatabase, command?: typeof run, imageCheck?: typeof runImageCheck }} [o]
 * @returns {Promise<boolean>} whether archie can start with bots on
 */
export async function setup({ args = [], env = process.env, root = ROOT, io = terminal, fetch = globalThis.fetch,
  listAccount = inventory, database = reachDatabase, command = run, imageCheck = runImageCheck } = {}) {
  let options;
  try {
    options = parseArgs({ args, allowPositionals: true, options: { 'new-image': { type: 'boolean' } } });
  } catch { options = { values: {}, positionals: [''] }; }
  const { values: flags, positionals: wanted } = options;
  if (wanted.length > 1 || (wanted.length && !(wanted[0] in NEEDS))) throw new SetupStop('Usage: npm run setup [-- discord|slack] [--new-image]');

  const { mode } = requireOwn(root, 'folder');
  if (mode & 0o002) throw new SetupStop(`Anyone on this computer can change ${root}. Take that away (chmod o-w) and run npm run setup again`);
  // Many systems make every new folder writable for its group, and who can write here can swap .env for another.
  if (mode & 0o020) {
    chmodSync(root, mode & 0o7755);
    io.say(`Your group could change what is in ${root}. Now only you can.`);
  }
  const own = path.join(root, '.archie');
  const envFile = path.join(root, '.env');
  requireOwn(own, 'folder');
  mkdirSync(own, { recursive: true, mode: 0o700 });
  chmodSync(own, 0o700);
  // One setup at a time: two could each make a vault key, and the later one would replace the one in use.
  const lock = path.join(own, 'setup.lock');
  try { writeFileSync(lock, '', { mode: 0o600, flag: 'wx' }); } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    throw new SetupStop(`Setup is running already. If it is not (it was cut off), delete ${lock} and run it again`);
  }
  const unlock = () => rmSync(lock, { force: true });
  process.once('exit', unlock);
  try {
    if ((requireOwn(envFile, 'file')?.mode ?? 0) & 0o077) {
      chmodSync(envFile, 0o600);
      io.say('Others on this computer could read .env. Now only you can. If it held secrets and others use this computer, replace them.');
    }
    return await withSettings({ flags, service: wanted[0], own, envFile, env, root, io, fetch, listAccount, database, command, imageCheck });
  } finally {
    unlock();
    process.removeListener('exit', unlock);
  }
}

async function withSettings({ flags, service: wantedService, own, envFile, env, root, io, fetch, listAccount, database, command, imageCheck }) {
  // Read anew each time, so what someone changes in .env while setup runs stays.
  const read = () => (requireOwn(envFile, 'file') ? readFileSync(envFile, 'utf8') : '# Made by npm run setup. It holds secrets: never commit or share it. What else can be set: .env.example\n');
  // As npm start sees them: what is exported in the shell wins over the file, even when it is empty.
  const effective = () => ({ ...parseEnv(read()), ...Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)) });
  let waiting = {}; // checked, and saved with the rest of its chat app
  const value = (name) => (waiting[name] ?? effective()[name])?.trim() || undefined;
  const hidden = new Set(); // saved here, but the shell says otherwise
  const save = (values) => {
    const next = path.join(own, `env-${randomBytes(6).toString('hex')}`);
    try {
      writeFileSync(next, putEnv(read(), values), { mode: 0o600, flag: 'wx' });
      renameSync(next, envFile);
    } finally { rmSync(next, { force: true }); }
    for (const [name, v] of Object.entries(values)) if (env[name] !== undefined && env[name].trim() !== v) hidden.add(name);
  };
  const notHidden = () => {
    if (hidden.size) throw new SetupStop(`Your shell sets ${[...hidden].join(', ')} to something else, and that wins over .env. Unset it (unset ${[...hidden].join(' ')}) and run npm run setup again`);
  };
  const later = (values) => { waiting = { ...waiting, ...values }; };
  /** The value there is, or one asked for, until it fits. check: resolves to what is wrong with it, or nothing. */
  async function need(name, label, shape, { check, open = false, keep = later } = {}) {
    let there = value(name);
    for (let tries = 0; tries < 4; tries += 1) {
      const v = there ?? (open ? await io.ask(`${label}: `) : await io.secret(label));
      const wrong = shape.test(v) ? await check?.(v) : 'does not look right';
      if (!wrong) {
        if (!there) keep({ [name]: v });
        return v;
      }
      io.say(`${label}: ${wrong}.${there ? ' The one there is can\'t be used.' : ''}`);
      there = undefined;
    }
    throw new SetupStop(`${label} was refused each time. Run npm run setup again`);
  }
  const web = async (service, url, init) => {
    try {
      const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15_000), ...init });
      return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
    } catch (err) { throw new SetupStop(`${service} could not be reached (${err.cause?.code ?? err.name}). Try again later`); }
  };
  const people = () => (value('ARCHIE_ALLOWED_PEOPLE') ?? '').split(/[\s,]+/).filter(Boolean);
  /** The chat app is checked: its settings go into .env in one step, with the person who is let in. */
  const saveApp = (person) => {
    const values = waiting;
    waiting = {};
    if (person && !people().includes(person)) values.ARCHIE_ALLOWED_PEOPLE = [...people(), person].join(',');
    if (Object.keys(values).length) save(values);
    io.say(`Who may use archie: ${people().join(', ')}. The list is ARCHIE_ALLOWED_PEOPLE in .env.`);
  };
  const basic = (id, secret) => `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;
  // Said on screen, so only ever a plain address: one with a name and password in it is refused, and not repeated.
  const origin = () => {
    try { return loadConfig({ ARCHIE_WEB_URL: value('ARCHIE_WEB_URL') }).web.origin ?? `http://localhost:${loadConfig({ PORT: value('PORT') }).gateway.port}`; } catch {
      throw new SetupStop('ARCHIE_WEB_URL or PORT can\'t be used: the first is an address like https://archie.example.com with nothing after the name, the second a number. Correct them and run npm run setup again');
    }
  };

  async function discord() {
    io.say(`\nDiscord. Make an application at https://discord.com/developers/applications (New Application), then:
  - OAuth2: add the redirect ${origin()}/auth/callback and save
  - Bot: Reset Token gives the bot token; OAuth2: Reset Secret gives the client secret`);
    let app;
    await need('DISCORD_BOT_TOKEN', 'Discord bot token', SECRET_SHAPES.DISCORD_BOT_TOKEN, { check: async (token) => {
      const { status, body } = await web('Discord', 'https://discord.com/api/v10/applications/@me', { headers: { authorization: `Bot ${token}`, 'user-agent': 'DiscordBot (archie, 1)' } });
      if (status === 401) return 'Discord does not accept it';
      if (status !== 200 || !/^\d{5,20}$/.test(body?.id) || !/^[0-9a-f]{64}$/.test(body?.verify_key)) throw new SetupStop(`Discord did not say which application this is (HTTP ${status}). Try again later`);
      app = body;
      return undefined;
    } });
    later({ DISCORD_APP_ID: app.id, DISCORD_PUBLIC_KEY: app.verify_key });
    await need('DISCORD_CLIENT_SECRET', 'Discord client secret', SECRET_SHAPES.DISCORD_CLIENT_SECRET, { check: async (secret) => {
      const { status, body } = await web('Discord', 'https://discord.com/api/oauth2/token', { method: 'POST', headers: { authorization: basic(app.id, secret) }, body: new URLSearchParams({ grant_type: 'client_credentials', scope: 'identify' }) });
      if (status === 401 || body?.error === 'invalid_client') return 'Discord does not accept it for this application';
      if (status !== 200 || typeof body?.access_token !== 'string' || !body.access_token) throw new SetupStop(`Discord did not say whether the client secret is right (HTTP ${status}). Try again later`);
      return undefined;
    } });
    const owner = !app.team && /^\d{5,20}$/.test(app.owner?.id) ? app.owner.id : null; // a team's application has no one person
    let me;
    if (!people().some((p) => p.startsWith('discord:'))) {
      // Never let in unasked: the token may be for someone else's application.
      if (owner && (await io.ask(`The application belongs to Discord user ${owner}${/^[\w.]{2,32}$/.test(app.owner.username) ? ` (${app.owner.username})` : ''}. Is that you, and may they use archie? [yes/no] `)).toLowerCase() === 'yes') me = owner;
      else {
        io.say('Who may use archie: you. In Discord, turn on Developer Mode (Settings, Advanced), then right-click your name and Copy User ID.');
        me = await person('Your Discord user ID', /^\d{17,20}$/);
      }
    }
    saveApp(me && `discord:${me}`);
    if (Array.isArray(app.redirect_uris) && !app.redirect_uris.includes(`${origin()}/auth/callback`)) io.say(`Discord does not list the redirect yet: add ${origin()}/auth/callback under OAuth2, or signing in will fail.`);
  }

  async function person(label, shape, check) {
    for (let tries = 0; tries < 4; tries += 1) {
      const id = await io.ask(`${label}: `);
      const wrong = shape.test(id) ? await check?.(id) : 'does not look right';
      if (!wrong) return id;
      io.say(`${label}: ${wrong}.`);
    }
    throw new SetupStop(`${label} was refused each time. Run npm run setup again`);
  }

  async function slack() {
    const slackCall = (method, token, params = {}) => web('Slack', `https://slack.com/api/${method}`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: new URLSearchParams(params) });
    io.say('\nSlack sends messages to archie, so archie needs a public https address: a tunnel to this computer, or a server.');
    if (!httpsOrigin(value('ARCHIE_WEB_URL') ?? '')) {
      const address = await person('archie\'s address (like https://archie.example.com)', /^https:\/\/\S+$/, (a) => (httpsOrigin(a) ? undefined : 'it must be https, with nothing after the name'));
      later({ ARCHIE_WEB_URL: httpsOrigin(address) });
    }
    if (!value('SLACK_BOT_TOKEN')) {
      io.say(`Open this link: it makes the app with everything filled in. Create it, then press Install to Workspace.\n\n${slackAppLink(httpsOrigin(value('ARCHIE_WEB_URL')))}\n`);
      await io.ask('Press Enter when it is installed. ');
    }
    io.say('On the app\'s Basic Information page:');
    const clientId = await need('SLACK_CLIENT_ID', 'Slack client ID', /^\d+\.\d+$/, { open: true });
    await need('SLACK_CLIENT_SECRET', 'Slack client secret', SECRET_SHAPES.SLACK_CLIENT_SECRET, { check: async (secret) => {
      // A code that can't be good. Only "wrong code" passes: it should mean that the app itself was accepted.
      const { status, body } = await web('Slack', 'https://slack.com/api/openid.connect.token', { method: 'POST', headers: { authorization: basic(clientId, secret) }, body: new URLSearchParams({ grant_type: 'authorization_code', code: 'setup-check' }) });
      if (['bad_client_secret', 'invalid_client', 'invalid_client_id', 'invalid_auth'].includes(body?.error)) return 'Slack does not accept it with this client ID';
      if (status !== 200 || body?.error !== 'invalid_code') throw new SetupStop(`Slack did not say whether the client secret is right (HTTP ${status}). Try again later`);
      return undefined;
    } });
    await need('SLACK_SIGNING_SECRET', 'Slack signing secret', SECRET_SHAPES.SLACK_SIGNING_SECRET);
    io.say('On OAuth & Permissions:');
    let ids;
    const token = await need('SLACK_BOT_TOKEN', 'Slack bot token (xoxb-…)', SECRET_SHAPES.SLACK_BOT_TOKEN, { check: async (t) => {
      const { status, body, headers } = await slackCall('auth.test', t);
      if (['invalid_auth', 'not_authed', 'account_inactive', 'token_revoked', 'token_expired', 'not_allowed_token_type'].includes(body?.error)) return 'Slack does not accept it';
      if (!body?.ok || !body.bot_id || !body.team_id) throw new SetupStop(`Slack did not say what this token is for (HTTP ${status}). Try again later`);
      const has = (headers.get('x-oauth-scopes') ?? '').split(',').map((s) => s.trim());
      const missing = SLACK_SCOPES.filter((s) => !has.includes(s));
      if (missing.length) return `the app is missing ${missing.join(', ')}: add them under OAuth & Permissions and install it again`;
      const { body: about } = await slackCall('bots.info', t, { bot: body.bot_id });
      if (!/^A[A-Z0-9]+$/.test(about?.bot?.app_id)) throw new SetupStop('Slack did not say which app this token is for. Try again later');
      ids = { SLACK_APP_ID: about.bot.app_id, SLACK_TEAM_ID: body.team_id };
      return undefined;
    } });
    later(ids);
    const known = async (id) => {
      const { status, body } = await slackCall('users.info', token, { user: id });
      if (body?.ok) return body.user?.is_bot ? 'that is a bot' : undefined;
      if (['user_not_found', 'user_not_visible'].includes(body?.error)) return 'Slack knows no such person in this workspace';
      throw new SetupStop(`Slack did not say who ${id} is (HTTP ${status}). Try again later`);
    };
    // The people on the list may be from another workspace.
    let some = false;
    for (const p of people().filter((x) => x.startsWith('slack:'))) {
      if (await known(p.slice(6))) io.say(`${p} is on the list of who may use archie, but not a person in this workspace. Take it out of ARCHIE_ALLOWED_PEOPLE in .env if it is no longer right.`);
      else some = true;
    }
    if (some) saveApp();
    else {
      io.say('Who may use archie: you. In Slack, open your profile, then the ⋮ menu, Copy member ID.');
      saveApp(`slack:${await person('Your Slack member ID', /^[UW][A-Z0-9]{5,30}$/, known)}`);
    }
    io.say('Slack only confirms the signing secret and client secret in use: if archie does not answer, check the first; if signing in fails, the second.');
  }

  const complete = (service) => NEEDS[service].every((name) => value(name)) && (value('ARCHIE_ALLOWED_PEOPLE') ?? '').includes(`${service}:`);
  let service = wantedService;
  if (!service && !complete('discord') && !complete('slack')) {
    service = ['discord', 'slack'].find((s) => value(`${s.toUpperCase()}_BOT_TOKEN`));
    while (!service) {
      const said = (await io.ask('Where do you want to talk to archie? Discord needs no public address. [discord/slack] ')).toLowerCase() || 'discord';
      service = Object.hasOwn(NEEDS, said) ? said : undefined;
      if (!service) io.say('Please type discord or slack.');
    }
  }
  if (service) await { discord, slack }[service]();
  else io.say('The chat app is set up already.');

  const region = value('ARCHIL_REGION') ?? REGION;
  if (!TARGETS[region]) throw new SetupStop(`ARCHIL_REGION is ${region}, and the bots' machine can only be checked in ${REGION}. Take it out of .env and run npm run setup again`);
  if (!value('ARCHIL_API_KEY')) io.say('\nArchil runs the bots and keeps their files. Make an API key in your Archil account.');
  const key = await need('ARCHIL_API_KEY', 'Archil API key', SECRET_SHAPES.ARCHIL_API_KEY, { keep: save, check: async (k) => {
    try { await listAccount({ target: TARGETS[region], apiKey: k }); } catch (err) {
      if (/HTTP 40[13]$/.test(err.message)) return 'Archil does not accept it';
      throw new SetupStop(`Archil could not be asked about the key (${err.cause?.code ?? /HTTP \d+$/.exec(err.message)?.[0] ?? err.name}). Try again later`);
    }
    return undefined;
  } });
  if (!value('ARCHIL_REGION')) save({ ARCHIL_REGION: region });
  // Its programs share one user here, so only this computer may reach it unless someone chooses otherwise.
  if (!value('ARCHIE_HOST')) save({ ARCHIE_HOST: '127.0.0.1' });

  // Where people's own API keys are sealed. Its key is made once: with another one, what is in the file is lost.
  if (!value('ARCHIE_VAULT_KEY') || !value('ARCHIE_VAULT_FILE')) {
    const file = value('ARCHIE_VAULT_FILE') ?? path.join(own, 'keys.json');
    if (!value('ARCHIE_VAULT_KEY') && existsSync(file)) throw new SetupStop(`${file} holds saved keys, and the ARCHIE_VAULT_KEY that opens it is not in .env. Put it back, or move that file away to start without them`);
    if (command('flock', ['--version']).status === 0) save({ ...(value('ARCHIE_VAULT_KEY') ? {} : { ARCHIE_VAULT_KEY: randomBytes(32).toString('base64') }), ARCHIE_VAULT_FILE: file });
    else io.say('Saving API keys is off: it needs the flock command (util-linux), which is not here. Signing in with a Claude account works without it.');
  }

  const databaseUrl = value('DATABASE_URL') ?? loadConfig({}).databaseUrl;
  let unreachable = await database(databaseUrl);
  if (unreachable && databaseUrl === loadConfig({}).databaseUrl) {
    io.say('\nStarting Postgres with Docker…');
    const started = command('docker', ['compose', 'up', '-d', '--wait', 'postgres'], { cwd: root, stdio: 'inherit' });
    if (started.error || started.status !== 0) throw new SetupStop(`Postgres could not be started: ${started.error?.code === 'ENOENT' ? 'Docker is not installed' : 'docker compose failed, see above'}. Fix that, or put the address of a Postgres of your own in .env as DATABASE_URL, and run npm run setup again`);
    unreachable = await database(databaseUrl);
  }
  if (unreachable) throw new SetupStop(`The database at DATABASE_URL can't be reached (${unreachable}). Fix that and run npm run setup again`);
  io.say('Database: ready.');

  const image = value('ARCHIE_SANDBOX_IMAGE_ID');
  const bots = !!image && image === value('ARCHIE_GATE_PASSED_IMAGE_ID');
  if (!bots || flags['new-image']) {
    // Before anything is built, not after.
    for (const name of ['ARCHIE_SANDBOX_IMAGE_ID', 'ARCHIE_GATE_PASSED_IMAGE_ID']) if (env[name] !== undefined) hidden.add(name);
    notHidden();
    const git = (...a) => command('git', ['-C', root, ...a]);
    const commit = git('rev-parse', 'HEAD').stdout?.trim();
    if (!/^[0-9a-f]{40}$/.test(commit ?? '')) throw new SetupStop('This is not a git clone, and the bots\' machine is only built from a commit. Clone archie with git and run npm run setup there');
    if (git('status', '--porcelain').stdout.trim()) throw new SetupStop('This clone has changed files (git status lists them), and the bots\' machine is only built from a commit. Undo or commit them and run npm run setup again');
    io.say(`
Last step: the machine your bots run in. Setup builds it in your Archil account and checks there that a bot can't get at what
isn't its own. That makes 1 image, 8 disks and 2 sandboxes. The sandboxes are stopped at the end; the image and the disks
stay in your account, and Archil may charge for them. It can take a while. Leave it running until it is done.`);
    if ((await io.ask('Build and check it now? [yes/no] ')).toLowerCase() !== 'yes') {
      io.say(bots ? 'Not built. archie keeps the machine it has.' : 'Not built. Everything else is saved. Bots stay off until you run npm run setup again and say yes.');
    } else {
      const ids = () => [randomUUID(), randomUUID(), randomUUID()];
      const plan = { runId: randomBytes(8).toString('hex'), region, gate: ids(), repro: ids() };
      const status = await imageCheck({ root, plan, planFile: path.join(own, `plan-${plan.runId}.json`), commit, key, env });
      const dir = path.join(own, `run-${plan.runId}`);
      let summary;
      try { summary = JSON.parse(readFileSync(path.join(dir, 'summary.json'), 'utf8')); } catch { /* it stopped before it had one */ }
      if (status !== 0 || summary?.gate !== 0 || summary.repro !== 0 || summary.runId !== plan.runId || summary.commit !== commit
        || !Array.isArray(summary.images) || summary.images.length !== 1 || typeof summary.images[0] !== 'string' || !summary.images[0]) {
        throw new SetupStop(`The machine did not pass its check, so ${bots ? 'archie keeps the one it has' : 'bots stay off'}. What happened, and what was made in your Archil account, is in ${dir}. Run npm run setup to try again`);
      }
      save({ ARCHIE_SANDBOX_IMAGE_ID: summary.images[0], ARCHIE_GATE_PASSED_IMAGE_ID: summary.images[0] });
    }
  }

  notHidden();
  // What npm start will read, not what was meant to be saved.
  const { ready } = loadConfig(effective()).archil;
  const address = origin();
  io.say(`\n${ready ? 'All set.' : 'Set up, with bots off.'} Now:\n  1. npm start`);
  const steps = [];
  if (value('SLACK_BOT_TOKEN')) steps.push(`Slack: with archie running at ${address}, open the app's App Manifest page and verify the request address if Slack asks.\n     Then send archie a direct message.`);
  if (value('DISCORD_BOT_TOKEN')) {
    steps.push(`Discord: add archie to a server you are in, then send it a direct message:\n     ${discordInvite(value('DISCORD_APP_ID'))}`);
    if (httpsOrigin(address)) steps.push(`Discord, for /archie: set the Interactions Endpoint URL (General Information) to ${address}/discord/interactions`);
  }
  steps.push('Open the link archie sends you, sign in to Claude there, and make your first bot.');
  steps.forEach((s, i) => io.say(`  ${i + 2}. ${s}`));
  return ready;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Ends through 'exit', which takes the lock away.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => process.exit(1));
  try {
    await setup({ args: process.argv.slice(2) });
  } catch (err) {
    console.error(`\n${err instanceof SetupStop || err.message === 'Cancelled' ? err.message : `Setup stopped (${err.code ?? err.name})`}`);
    process.exitCode = 1;
  }
}
