// npm run setup against stand-ins for Discord, Slack, Archil, Docker and git. No real account has been tried with it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { loadConfig } from '@archie/core';
import { createDiscord } from '@archie/discord';
import { createSlack } from '@archie/slack';
import { planNames } from '../../packages/provision/scripts/shared-account.mjs';
import { SLACK_SCOPES, putEnv, setup, slackManifest } from '../setup.js';
import { childFlags } from '../start.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const word = (n) => randomBytes(n).toString('hex');
const S = {
  discordToken: `${word(13)}.${word(3)}.${word(19)}`, discordSecret: word(16), archil: `key-${word(20)}`,
  slackToken: `xoxb-${word(12)}`, slackSecret: word(16), signing: word(16),
};
const APP = { id: '112233445566778899', verify_key: word(32), owner: { id: '998877665544332211' }, team: null, redirect_uris: ['http://localhost:8080/auth/callback'] };
const DEFAULT_DB = loadConfig({}).databaseUrl;

/** One person at a terminal. answers: what they type, by what the question or label starts with; a list is used up in order. */
function world(t, { answers = {}, env = {}, file, app = APP, scopes = SLACK_SCOPES, db = [null], docker = 0, flock = 0, dirty = '', gate = {}, listing, oauth, during } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'archie-setup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  if (file !== undefined) writeFileSync(path.join(root, '.env'), file, { mode: 0o644 });
  const w = { root, said: [], asked: [], commands: [], checks: [], databases: [] };
  const left = Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, [v].flat()]));
  const answer = (kind) => async (question) => {
    w.asked.push([kind, question]);
    const k = Object.keys(left).find((start) => question.startsWith(start));
    assert.ok(k && left[k].length, `not expected: ${question}`);
    return left[k].shift();
  };
  const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });
  const fetch = async (url, { headers = {}, body } = {}) => {
    const form = new URLSearchParams(body);
    if (oauth && /token$/.test(url)) return json(...oauth);
    if (url === 'https://discord.com/api/v10/applications/@me') return headers.authorization === `Bot ${S.discordToken}` ? json(app) : json({ message: '401: Unauthorized' }, 401);
    if (url === 'https://discord.com/api/oauth2/token') return headers.authorization === `Basic ${btoa(`${app.id}:${S.discordSecret}`)}` ? json({ access_token: 'x' }) : json({ error: 'invalid_client' }, 401);
    if (url === 'https://slack.com/api/openid.connect.token') return json({ ok: false, error: headers.authorization === `Basic ${btoa(`12.34:${S.slackSecret}`)}` ? 'invalid_code' : 'bad_client_secret' });
    if (url.startsWith('https://slack.com/api/')) {
      if (headers.authorization !== `Bearer ${S.slackToken}`) return json({ ok: false, error: 'invalid_auth' });
      if (url.endsWith('/auth.test')) return json({ ok: true, team_id: 'T123', user_id: 'UBOT', bot_id: 'B123' }, 200, { 'x-oauth-scopes': scopes.join(',') });
      if (url.endsWith('/bots.info')) return json({ ok: form.get('bot') === 'B123', bot: { app_id: 'A123' } });
      if (url.endsWith('/users.info')) return json(form.get('user') === 'U0123ABCD' ? { ok: true, user: { is_bot: false } } : { ok: false, error: 'user_not_found' });
    }
    return assert.fail(`not expected: ${url}`);
  };
  w.text = () => readFileSync(path.join(root, '.env'), 'utf8');
  w.values = () => parseEnv(w.text());
  w.run = (...args) => setup({
    args, env, root, fetch,
    io: { say: (x) => w.said.push(x), ask: answer('open'), secret: answer('hidden') },
    async listAccount({ apiKey }) { if (listing) throw listing; if (apiKey !== S.archil) throw new Error('inventory: listing disks answered HTTP 401'); },
    async database(url) { w.databases.push(url); return db.length > 1 ? db.shift() : db[0]; },
    command(name, a) {
      w.commands.push([name, ...a].join(' '));
      if (name === 'docker') return docker === 'none' ? { status: null, error: Object.assign(new Error('x'), { code: 'ENOENT' }) } : { status: docker };
      if (name === 'flock') return { status: flock };
      return { status: 0, stdout: a.includes('rev-parse') ? `${'ab'.repeat(20)}\n` : dirty };
    },
    imageCheck(o) {
      w.checks.push(o);
      const dir = path.join(path.dirname(o.planFile), `run-${o.plan.runId}`);
      mkdirSync(dir);
      during?.(w);
      if (gate.summary !== null) writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({ runId: o.plan.runId, commit: o.commit, gate: 0, repro: 0, images: ['img-1'], ...gate.summary }));
      return gate.status ?? 0;
    },
  });
  return w;
}
const DISCORD = { 'Discord bot token': S.discordToken, 'Discord client secret': S.discordSecret, 'Archil API key': S.archil, 'The application belongs to': 'yes', 'Build and check': 'yes' };
const SLACK = { 'archie\'s address': 'https://archie.example.com', 'Press Enter': '', 'Slack client ID': '12.34', 'Slack client secret': S.slackSecret, 'Slack signing secret': S.signing, 'Slack bot token': S.slackToken, 'Your Slack member ID': 'U0123ABCD', 'Archil API key': S.archil, 'Build and check': 'yes' };

test('Discord: three secrets typed, all else found or made, and archie would be open with those settings', async (t) => {
  const w = world(t, { answers: { ...DISCORD, 'Where do you want': '' } });
  assert.equal(await w.run(), true);
  assert.deepEqual(w.asked.filter(([kind]) => kind === 'hidden').map(([, q]) => q), ['Discord bot token', 'Discord client secret', 'Archil API key']);
  assert.equal(w.asked.length, 6, 'the service, three secrets, two times yes');
  const values = w.values();
  const config = loadConfig(values);
  assert.equal(config.archil.ready, true);
  assert.equal(config.host, '127.0.0.1');
  assert.deepEqual(config.allowed, [`discord:${APP.owner.id}`]);
  assert.deepEqual(config.discord, { appId: APP.id, publicKey: APP.verify_key });
  assert.equal(Buffer.from(values.ARCHIE_VAULT_KEY, 'base64').length, 32);
  assert.equal(values.ARCHIE_VAULT_FILE, path.join(w.root, '.archie', 'keys.json'));
  createDiscord({ ...config.discord, botToken: values.DISCORD_BOT_TOKEN, allowed: config.allowed }); // the adapter takes them
  assert.match(w.said.join('\n'), /oauth2\/authorize\?client_id=112233445566778899&scope=bot/);
  assert.match(w.said.join('\n'), /http:\/\/localhost:8080\/auth\/callback/);

  assert.equal(statSync(path.join(w.root, '.env')).mode & 0o777, 0o600);
  assert.equal(statSync(path.join(w.root, '.archie')).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(w.root).sort(), ['.archie', '.env'], 'no half-written file stays');
  for (const secret of [S.discordToken, S.discordSecret, S.archil, values.ARCHIE_VAULT_KEY]) assert.ok(!w.said.join('\n').includes(secret), 'a secret was said');

  // Again: nothing to ask, nothing changed, nothing built.
  const before = w.text();
  assert.equal(await w.run(), true);
  assert.deepEqual([w.asked.length, w.checks.length, w.text()], [6, 1, before]);
});

test('Slack: seven things typed, the app and workspace looked up, and a link that makes the app', async (t) => {
  const w = world(t, { answers: SLACK });
  assert.equal(await w.run('slack'), true);
  assert.equal(w.asked.filter(([, q]) => !/^(Press|Build)/.test(q)).length, 7);
  assert.deepEqual(w.asked.filter(([kind]) => kind === 'open').map(([, q]) => q.split(' ')[0]), ['archie\'s', 'Press', 'Slack', 'Your', 'Build'], 'only what is no secret is shown while typed');
  const values = w.values();
  const config = loadConfig(values);
  assert.deepEqual([config.slack, config.web.origin, config.allowed, config.archil.ready],
    [{ appId: 'A123', teamId: 'T123', clientId: '12.34' }, 'https://archie.example.com', ['slack:U0123ABCD'], true]);
  createSlack({ ...config.slack, signingSecret: values.SLACK_SIGNING_SECRET, botToken: values.SLACK_BOT_TOKEN, allowed: config.allowed });
  const link = new URL(/https:\/\/api\.slack\.com\/apps\S+/.exec(w.said.join('\n'))[0]);
  assert.deepEqual(JSON.parse(link.searchParams.get('manifest_json')), slackManifest('https://archie.example.com'));
});

test('another answer than discord or slack is asked again, with what to type', async (t) => {
  const w = world(t, { answers: { ...DISCORD, 'Where do you want': ['telegram', 'constructor', 'Discord'] } });
  await w.run();
  assert.equal(w.said.filter((line) => line === 'Please type discord or slack.').length, 2);
  assert.equal(w.values().DISCORD_BOT_TOKEN, S.discordToken);
});

test('the Slack app calls addresses the launcher sends to the gateway, and asks for no more than the code uses', async () => {
  const m = slackManifest('https://a.example');
  const urls = [m.features.slash_commands[0].url, m.settings.event_subscriptions.request_url, m.settings.interactivity.request_url];
  const gateway = readFileSync(path.join(ROOT, 'apps/gateway/src/main.js'), 'utf8') + readdirSync(path.join(ROOT, 'apps/gateway/src')).map((f) => (f.endsWith('.js') ? readFileSync(path.join(ROOT, 'apps/gateway/src', f), 'utf8') : '')).join('')
    + readFileSync(path.join(ROOT, 'packages/slack/src/index.js'), 'utf8');
  for (const url of urls) assert.ok(gateway.includes(new URL(url).pathname.split('/').at(-1)) && url.startsWith('https://a.example/slack/'), url);
  assert.deepEqual(m.oauth_config.redirect_urls, ['https://a.example/auth/callback']);
  assert.ok(m.oauth_config.scopes.bot.every((s) => !/^(channels|groups|files:write|team|admin)/.test(s)));
});

test('what a service refuses is asked again and never saved; half an app is not either', async (t) => {
  const w = world(t, { answers: { ...DISCORD, 'Discord bot token': ['nonsense', `${word(13)}.${word(3)}.${word(19)}`, S.discordToken], 'Discord client secret': [word(16), word(16), word(16), word(16)] } });
  await assert.rejects(w.run('discord'), /Discord client secret was refused each time/);
  assert.match(w.said.join('\n'), /does not look right[\s\S]*Discord does not accept it/);
  assert.equal(existsSync(path.join(w.root, '.env')), false, 'half an app is not saved');
  assert.deepEqual([w.databases, w.checks], [[], []]);
});

test('a saved token that stopped working is asked for again; a service that is down is not a wrong token', async (t) => {
  const file = `DISCORD_BOT_TOKEN=${word(13)}.${word(3)}.${word(19)}\nDISCORD_CLIENT_SECRET=${S.discordSecret}\n`;
  const w = world(t, { file, answers: DISCORD });
  assert.equal(await w.run('discord'), true);
  assert.equal(w.values().DISCORD_BOT_TOKEN, S.discordToken);
  const down = world(t, { answers: DISCORD, listing: Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }) });
  await assert.rejects(down.run('discord'), /Archil could not be asked about the key \(ECONNREFUSED\)/);
  const wrong = world(t, { answers: { ...DISCORD, 'Archil API key': [`key-${word(20)}`, S.archil] } });
  assert.equal(await wrong.run('discord'), true);
  assert.match(wrong.said.join('\n'), /Archil API key: Archil does not accept it/);
});

test('an application of a team: the person is asked who they are', async (t) => {
  const w = world(t, { app: { ...APP, team: { id: '1' }, owner: { id: '1' }, redirect_uris: [] }, answers: { ...DISCORD, 'Your Discord user ID': ['me', '123456789012345678'] } });
  await w.run('discord');
  assert.deepEqual(loadConfig(w.values()).allowed, ['discord:123456789012345678']);
  assert.match(w.said.join('\n'), /does not list the redirect yet/);
});

test('Slack: an app without a permission archie needs is refused by name, and an unknown member too', async (t) => {
  const few = world(t, { scopes: SLACK_SCOPES.filter((s) => s !== 'commands'), answers: { ...SLACK, 'Slack bot token': Array(4).fill(S.slackToken) } });
  await assert.rejects(few.run('slack'), /Slack bot token .* was refused each time/);
  assert.match(few.said.join('\n'), /the app is missing commands/);
  const w = world(t, { answers: { ...SLACK, 'archie\'s address': ['http://a.example', 'https://a.example/x', 'https://a.example'], 'Your Slack member ID': ['U9999ZZZZ', 'U0123ABCD'] } });
  assert.equal(await w.run('slack'), true);
  assert.equal(w.values().ARCHIE_WEB_URL, 'https://a.example');
});

test('an .env that is there keeps its comments and values, and becomes private', async (t) => {
  const file = '# mine\nPORT=9000\nARCHIE_ALLOWED_PEOPLE=slack:U0AAAAAAA\nDATABASE_URL=postgres://me:secret@db.example/x\nARCHIL_API_KEY=\nOTHER="two words"';
  const w = world(t, { file, answers: DISCORD, app: { ...APP, redirect_uris: undefined } });
  await w.run('discord');
  assert.ok(w.text().startsWith('# mine\nPORT=9000\n'));
  assert.equal(w.values().OTHER, 'two words');
  assert.equal(w.text().match(/ARCHIL_API_KEY/g).length, 1);
  assert.deepEqual(loadConfig(w.values()).allowed, ['slack:U0AAAAAAA', `discord:${APP.owner.id}`]);
  assert.equal(statSync(path.join(w.root, '.env')).mode & 0o777, 0o600);
  assert.deepEqual(w.databases, ['postgres://me:secret@db.example/x']);
  assert.match(w.said.join('\n'), /http:\/\/localhost:9000\/auth\/callback/);
});

test('putEnv: one line per name, and it refuses what would not read back', () => {
  assert.equal(putEnv('A=1\nexport B=2\nB=3\n', { B: '4' }), 'A=1\nB=4\n\n');
  assert.equal(putEnv('A=1', { C: 'x=' }), 'A=1\nC=x=\n');
  assert.throws(() => putEnv('', { A: 'a#b' }), /can't hold/);
  assert.throws(() => putEnv('NOTE="first\nB=2"\n', { B: '3' }), /by hand/);
});

test('the vault key is never made anew over a file it can not open, and needs flock', async (t) => {
  const w = world(t, { answers: DISCORD });
  mkdirSync(path.join(w.root, '.archie'));
  writeFileSync(path.join(w.root, '.archie', 'keys.json'), '{}');
  await assert.rejects(w.run('discord'), /holds saved keys/);
  assert.equal(w.values().ARCHIE_VAULT_KEY, undefined);
  const none = world(t, { answers: DISCORD, flock: null });
  assert.equal(await none.run('discord'), true);
  assert.equal(none.values().ARCHIE_VAULT_KEY, undefined);
  assert.match(none.said.join('\n'), /Saving API keys is off/);
});

test('the database: one that answers is used, Docker starts only the default one, and its address is never said', async (t) => {
  const up = world(t, { answers: DISCORD });
  await up.run('discord');
  assert.ok(!up.commands.some((c) => c.startsWith('docker')));
  const started = world(t, { answers: DISCORD, db: ['ECONNREFUSED', null] });
  await started.run('discord');
  assert.ok(started.commands.includes('docker compose up -d --wait postgres'));
  assert.deepEqual(started.databases, [DEFAULT_DB, DEFAULT_DB]);
  await assert.rejects(world(t, { answers: DISCORD, db: ['ECONNREFUSED'], docker: 'none' }).run('discord'), /Docker is not installed/);
  await assert.rejects(world(t, { answers: DISCORD, db: ['ECONNREFUSED'], docker: 1 }).run('discord'), /docker compose failed/);
  const own = world(t, { answers: DISCORD, db: ['28P01'], file: 'DATABASE_URL=postgres://me:secret@db.example/x\n' });
  await assert.rejects(own.run('discord'), (err) => /28P01/.test(err.message) && !err.message.includes('secret'));
  assert.ok(!own.commands.some((c) => c.startsWith('docker')));
});

test('bots stay off unless the check of the machine passed in full, and nothing is built without a yes or from changed files', async (t) => {
  const off = (w) => assert.equal(loadConfig(w.values()).archil.ready, false);
  for (const gate of [{ status: 1 }, { summary: { gate: 1 } }, { summary: { repro: null } }, { summary: { images: [] } }, { summary: { images: ['a', 'b'] } }, { summary: { images: 'a' } }, { summary: { images: [''] } }, { summary: { runId: 'other' } }, { summary: { commit: 'other' } }, { summary: null }]) {
    const w = world(t, { answers: DISCORD, gate });
    await assert.rejects(w.run('discord'), /did not pass its check, so bots stay off/);
    off(w);
  }
  const no = world(t, { answers: { ...DISCORD, 'Build and check': 'y' } });
  assert.equal(await no.run('discord'), false);
  assert.equal(no.checks.length, 0);
  off(no);
  const dirty = world(t, { answers: DISCORD, dirty: ' M package.json\n' });
  await assert.rejects(dirty.run('discord'), /changed files/);
  assert.equal(dirty.checks.length, 0);
});

test('--new-image: a machine that fails leaves the one in use, one that passes takes its place', async (t) => {
  const w = world(t, { answers: DISCORD });
  await w.run('discord');
  const again = (gate) => world(t, { answers: { 'Build and check': 'yes' }, file: w.text(), gate });
  const bad = again({ status: 1 });
  await assert.rejects(bad.run('--new-image'), /archie keeps the one it has/);
  assert.equal(bad.values().ARCHIE_SANDBOX_IMAGE_ID, 'img-1');
  const good = again({ summary: { images: ['img-2'] } });
  assert.equal(await good.run('--new-image'), true);
  assert.deepEqual([good.values().ARCHIE_SANDBOX_IMAGE_ID, good.values().ARCHIE_GATE_PASSED_IMAGE_ID], ['img-2', 'img-2']);
});

test('what the person is told the check makes is what its plan makes, and the real script takes the plan and hash', async (t) => {
  const w = world(t, { answers: DISCORD });
  await w.run('discord');
  const [{ plan, planFile, key }] = w.checks;
  assert.equal(key, S.archil);
  const names = planNames(plan);
  const told = `1 image, ${names.disks.length} disks and ${names.sandboxes.length} sandboxes`;
  assert.ok(w.said.join('\n').includes(told), told);
  assert.ok(readFileSync(path.join(ROOT, 'docs/setup.md'), 'utf8').includes(told), 'the guide too');
  // As setup calls it, but for a commit that is not this one: it gets past the plan and its hash, and stops before Archil.
  const text = JSON.stringify(plan);
  writeFileSync(planFile, text);
  const { status, stderr } = spawnSync(process.execPath, [path.join(ROOT, 'packages/provision/scripts/shared-account.mjs'), 'run', '--plan', planFile,
    '--plan-sha256', createHash('sha256').update(text).digest('hex'), '--commit', 'f'.repeat(40)], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, ARCHIL_API_KEY: 'none' } });
  assert.deepEqual([status, /HEAD is not the reviewed commit/.test(stderr)], [2, true], stderr);
});

test('a value in the shell wins and is not copied to .env; one that would undo what is saved stops setup', async (t) => {
  const w = world(t, { env: { ARCHIL_API_KEY: S.archil }, answers: DISCORD });
  assert.equal(await w.run('discord'), true);
  assert.equal(w.values().ARCHIL_API_KEY, undefined);
  // Empty counts too: node keeps it over .env. Nothing is built that would not be used.
  for (const env of [{ ARCHIE_GATE_PASSED_IMAGE_ID: '' }, { ARCHIE_SANDBOX_IMAGE_ID: 'img-old' }, { DISCORD_APP_ID: '' }]) {
    const other = world(t, { env, answers: DISCORD });
    await assert.rejects(other.run('discord'), new RegExp(`Your shell sets ${Object.keys(env)[0]}`));
    assert.equal(other.checks.length, 0);
  }
});

test('an answer that is neither yes nor no is not taken as yes, and nothing of the app is saved', async (t) => {
  for (const oauth of [[{}, 502], [{ access_token: '' }, 200], [{}, 200], [null, 429], [{ ok: false, error: 'internal_error' }, 200], [{ ok: false, error: 'invalid_code' }, 429], [{ ok: false, error: 'invalid_code' }, 503]]) {
    for (const [service, answers] of [['discord', DISCORD], ['slack', SLACK]]) {
      const w = world(t, { answers, oauth });
      await assert.rejects(w.run(service), /did not say whether the client secret is right/);
      assert.equal(existsSync(path.join(w.root, '.env')), false);
    }
  }
  const refused = world(t, { answers: { ...SLACK, 'Slack client secret': Array(4).fill(S.slackSecret) }, oauth: [{ ok: false, error: 'invalid_client' }] });
  await assert.rejects(refused.run('slack'), /refused each time/);
});

test('the owner of the application is only let in after a yes', async (t) => {
  const w = world(t, { answers: { ...DISCORD, 'The application belongs to': '', 'Your Discord user ID': '123456789012345678' } });
  await w.run('discord');
  assert.deepEqual(loadConfig(w.values()).allowed, ['discord:123456789012345678']);
  const had = world(t, { file: 'ARCHIE_ALLOWED_PEOPLE=discord:123456789012345678\n', answers: DISCORD });
  await had.run('discord');
  assert.deepEqual(loadConfig(had.values()).allowed, ['discord:123456789012345678'], 'someone else is not added');
  const moved = world(t, { file: 'ARCHIE_ALLOWED_PEOPLE=slack:U0OTHER11\n', answers: SLACK });
  await moved.run('slack');
  assert.deepEqual(loadConfig(moved.values()).allowed, ['slack:U0OTHER11', 'slack:U0123ABCD']);
  assert.match(moved.said.join('\n'), /slack:U0OTHER11 is on the list .* not a person in this workspace/);
});

test('.env and .archie: links and folders of others are refused, and a readable .env becomes private even if nothing is saved', async (t) => {
  const done = world(t, { answers: DISCORD });
  await done.run('discord');
  chmodSync(path.join(done.root, '.env'), 0o644);
  const before = done.text();
  assert.equal(await done.run(), true);
  assert.deepEqual([statSync(path.join(done.root, '.env')).mode & 0o777, done.text()], [0o600, before]);
  assert.match(done.said.join('\n'), /Others on this computer could read \.env/);
  for (const name of ['.env', '.archie']) {
    const w = world(t);
    const target = path.join(w.root, 'elsewhere');
    if (name === '.env') writeFileSync(target, 'A=1\n', { mode: 0o644 }); else mkdirSync(target, { mode: 0o755 });
    symlinkSync(target, path.join(w.root, name));
    const mode = statSync(target).mode;
    await assert.rejects(w.run('discord'), /is not a plain (file|folder) of yours/);
    assert.equal(statSync(target).mode, mode);
    assert.equal(w.asked.length, 0);
  }
  const group = world(t, { answers: DISCORD });
  chmodSync(group.root, 0o775);
  assert.equal(await group.run('discord'), true);
  assert.equal(statSync(group.root).mode & 0o777, 0o755);
  assert.match(group.said.join('\n'), /Your group could change/);
  const open = world(t);
  chmodSync(open.root, 0o777);
  await assert.rejects(open.run('discord'), /Anyone on this computer can change/);
});

test('one setup at a time, and what someone changes in .env meanwhile stays', async (t) => {
  const file = 'ARCHIE_ALLOWED_PEOPLE=discord:123456789012345678,slack:U0AAAAAAA\n';
  let second;
  const w = world(t, { file, answers: DISCORD, during(o) {
    second = o.run('discord').then(() => null, (err) => err.message);
    writeFileSync(path.join(o.root, '.env'), `${o.text().replace(',slack:U0AAAAAAA', '')}NEW=1\n`);
  } });
  assert.equal(await w.run('discord'), true);
  assert.match(await second, /Setup is running already/);
  assert.deepEqual([w.values().ARCHIE_ALLOWED_PEOPLE, w.values().NEW, w.values().ARCHIE_SANDBOX_IMAGE_ID], ['discord:123456789012345678', '1', 'img-1']);
  assert.equal(existsSync(path.join(w.root, '.archie', 'setup.lock')), false);
});

test('an address with a password or more in it is refused and never said', async (t) => {
  for (const address of ['https://me:hunter2@a.example', 'https://a.example/?key=hunter2']) {
    const w = world(t, { file: `ARCHIE_WEB_URL=${address}\n`, answers: DISCORD });
    await assert.rejects(w.run('discord'), (err) => /ARCHIE_WEB_URL or PORT/.test(err.message) && !err.message.includes('hunter2'));
    assert.ok(!w.said.join('\n').includes('hunter2'));
  }
});

test('wrong arguments, another region, and no terminal are said before anything is written', async (t) => {
  await assert.rejects(world(t).run('teams'), /Usage/);
  await assert.rejects(world(t).run('--what'), /Usage/);
  await assert.rejects(world(t, { answers: DISCORD, file: 'ARCHIL_REGION=aws-eu-west-1\n' }).run('discord'), /only be checked in aws-us-west-2/);
  const { status, stderr } = spawnSync(process.execPath, [path.join(ROOT, 'deploy/setup.js'), 'nothing'], { encoding: 'utf8' });
  assert.deepEqual([status, stderr.trim()], [1, 'Usage: npm run setup [-- discord|slack] [--new-image]']);
});

test('npm start reads .env and migrates first, and the programs do not read .env themselves', async (t) => {
  const { scripts } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(scripts.start, 'node --env-file-if-exists=.env deploy/start.js');
  assert.equal(scripts.prestart, scripts.migrate);
  assert.deepEqual(childFlags(['--env-file-if-exists=.env', '--use-system-ca', '--env-file', 'x.env', '--env-file=a', '--no-warnings']), ['--use-system-ca', '--no-warnings']);
  // For real: the launcher started with the flag, a gateway that says which of .env's names it has.
  const dir = mkdtempSync(path.join(os.tmpdir(), 'archie-env-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, '.env'), `SLACK_CLIENT_SECRET=${randomUUID()}\nSLACK_SIGNING_SECRET=${word(16)}\nPORT=0\n`);
  writeFileSync(path.join(dir, 'app.mjs'), 'process.stdout.write(`names:${[\'SLACK_CLIENT_SECRET\', \'SLACK_SIGNING_SECRET\'].filter((k) => process.env[k])}\\n`, () => process.exit(0));');
  writeFileSync(path.join(dir, 'main.mjs'), `import { start } from ${JSON.stringify(path.join(ROOT, 'deploy/start.js'))};\nawait start({ apps: { gateway: ${JSON.stringify(path.join(dir, 'app.mjs'))} } }).done;`);
  const { stdout } = spawnSync(process.execPath, ['--env-file-if-exists=.env', 'main.mjs'], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH }, timeout: 30_000 });
  assert.match(stdout, /^names:SLACK_SIGNING_SECRET$/m);
});
