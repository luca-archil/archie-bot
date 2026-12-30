// The whole app on stand-ins, and what a person can do with it: write in Slack, and use archie's web page.
// deploy/start.js runs as it does when hosted, with its three programs; preload.mjs only changes where requests go.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { connect, migrateUp } from '@archie/db';
import { startArchil } from './archil-server.js';
import { startDatabase } from './pg-server.js';
import { startProviders } from './providers.js';
import { requireSealed } from './sealed.js';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const PRELOAD = new URL('./preload.mjs', import.meta.url).href;
export const CODE = 'right-code'; // what the fake Claude accepts at sign-in
export const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** Asks again until it gets an answer. @param {() => any} look  @param {string|(() => string)} what  what was awaited, for the error */
export async function until(look, what, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    const got = await look();
    if (got) return got;
    if (Date.now() > end) throw new Error(`waited ${ms / 1000} s for ${typeof what === 'function' ? what() : what}`);
    await sleep(100);
  }
}

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

/**
 * @param {{ people: string[], prepare?: (db: object, slack: object) => Promise<any> }} o
 *   people: who may use archie, as slack:<id> or discord:<id>; prepare: what a release does in the database before the programs start
 */
export async function startWorld({ people, machines, env: more = {}, prepare }) {
  requireSealed();
  let watching = null; // see crashWhen
  const happened = () => watching?.();
  const base = await mkdtemp(path.join(tmpdir(), 'archie-e2e-'));
  // This machine has no service limit to read, so the picture memory check reads a stand-in: a large limit, little in use.
  const files = path.join(base, 'machine-files');
  const cgroup = path.join(files, 'sys/fs/cgroup');
  await mkdir(cgroup, { recursive: true });
  await mkdir(path.join(files, 'proc/self'), { recursive: true });
  await writeFile(path.join(files, 'proc/self/cgroup'), '0::/\n');
  await writeFile(path.join(files, 'proc/self/mountinfo'), '29 24 0:25 / /sys/fs/cgroup rw - cgroup2 cgroup2 rw\n');
  await writeFile(path.join(cgroup, 'memory.max'), String(16 * 1024 ** 3));
  await writeFile(path.join(cgroup, 'memory.current'), String(100 * 1024 ** 2));
  const database = await startDatabase(happened);
  const db = await connect(database.url);
  await migrateUp(db);
  const archil = await startArchil({ base, happened });
  const providers = await startProviders(happened);
  const { slack, discord } = providers;
  await prepare?.(db, slack);
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const secrets = { // none of these may show up in a log, an answer or a bot's disk
    archil: `key-${randomBytes(12).toString('hex')}`, slackClient: randomBytes(12).toString('hex'), vault: randomBytes(32).toString('base64'),
    slackSigning: slack.signingSecret, slackBot: slack.botToken, discordVault: randomBytes(32).toString('base64'), discordClient: discord.clientSecret, discordBot: discord.botToken,
  };
  // Nothing from this machine's environment goes in, so a real key here can't reach the app.
  const env = {
    AVATAR_FILES_ROOT: files, ...(machines ? { ARCHIE_MAX_MACHINES: String(machines) } : {}), PATH: process.env.PATH, HOME: base, PORT: String(port), ARCHIE_WEB_URL: origin, DATABASE_URL: database.url,
    ARCHIL_API_KEY: secrets.archil, ARCHIL_REGION: 'aws-us-east-1', ARCHIE_SANDBOX_IMAGE_ID: archil.imageId, ARCHIE_GATE_PASSED_IMAGE_ID: archil.imageId,
    SLACK_APP_ID: slack.appId, SLACK_TEAM_ID: slack.teamId, SLACK_CLIENT_ID: 'slack-client', SLACK_CLIENT_SECRET: secrets.slackClient,
    SLACK_SIGNING_SECRET: secrets.slackSigning, SLACK_BOT_TOKEN: secrets.slackBot,
    DISCORD_APP_ID: discord.appId, DISCORD_CLIENT_SECRET: secrets.discordClient, DISCORD_PUBLIC_KEY: discord.publicKey, DISCORD_BOT_TOKEN: secrets.discordBot,
    ARCHIE_PROFILE_WRITES: 'on', // the flag that is off until pre-live row 17; the scenarios cover it on
    ARCHIE_WATCH_PEOPLE: 'all', // stand-in page requests run under the normal invite list
    ARCHIE_VAULT_KEY: secrets.vault, ARCHIE_VAULT_FILE: path.join(base, 'vault.json'),
    ARCHIE_E2E_FAKE_ISOLATION: 'yes', // stands in for the proof that separate system users are in place; the launcher accepts it only outside production
    ARCHIE_OWN_APPS: 'on',
    ARCHIE_DISCORD_KEY: secrets.discordVault, ARCHIE_DISCORD_FILE: path.join(base, 'discord-vault.json'), // the vault of the bots' own Discord apps
    NODE_OPTIONS: `--import=${PRELOAD}?${new URLSearchParams({ providers: providers.url, archil: archil.url })}`,
    ...more, // what one file switches on that the others don't (ARCHIE_RELAY, for the tool relay)
  };

  let log = '';
  let child = null;
  let ended = null;
  const signal = (name) => { try { process.kill(-child.pid, name); } catch { /* over already */ } };
  const cleanUp = () => { if (child) signal('SIGKILL'); };
  process.on('exit', cleanUp);

  const world = {
    base, db, archil, slack, discord, providers, origin, secrets,
    get log() { return log; },
    /**
     * @param {string[]} [invited]  who may use archie from now on, if not the same people
     * @param {Record<string, string>} [settings]  what this release sets differently, from now on
     */
    async start(invited = people, settings = {}) {
      Object.assign(env, settings);
      env.ARCHIE_ALLOWED_PEOPLE = env.ARCHIE_TOOLS_PEOPLE = invited.join(',');
      child = spawn(process.execPath, [path.join(REPO, 'deploy/start.js')], { cwd: REPO, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { log += d; });
      ended = new Promise((r) => { child.on('close', (code, sig) => r(code ?? sig)); });
      let over = false;
      ended.then(() => { over = true; });
      await until(async () => {
        if (over) throw new Error(`the app ended while starting:\n${log}`);
        return fetch(`${origin}/healthz`).then((r) => r.ok, () => false);
      }, () => `the app to be healthy:\n${log}`);
    },
    /** Ends the app as a host does before a new version. @returns the exit code */
    async stop() { child.kill('SIGTERM'); return ended; },
    /** The machine under the app goes away: nothing gets to finish. */
    async crash() { signal('SIGKILL'); await ended; },
    /**
     * Crashes the app as soon as `look` says yes. It looks after every change in the database, at Archil and in Slack,
     * before the app hears that it is done, so the next step hasn't begun; and on a timer, for what isn't seen there.
     * `look` has to say no before the app starts, or the crash proves nothing: delete-account.test.js checks that first.
     * @returns {Promise<void>} settles once the app is gone
     */
    async crashWhen(look, what, ms = 60_000) {
      assert.ok(!process.env.TEST_DATABASE_URL, 'crashing at an exact step needs the stand-in database: leave TEST_DATABASE_URL out');
      return new Promise((resolve, reject) => {
        let done = false;
        let looking = null;
        const finish = (settle, value) => { done = true; watching = null; clearInterval(timer); clearTimeout(late); settle(value); };
        const check = () => (looking ??= (async () => {
          try {
            if (done || !(await look()) || done) return;
            done = true;
            await world.crash();
            finish(resolve);
          } catch (err) { finish(reject, err); } finally { looking = null; }
        })());
        const timer = setInterval(check, 50);
        const late = setTimeout(() => { if (!done) finish(reject, new Error(`waited ${ms / 1000} s to crash the app after ${what}`)); }, ms);
        // One that began before this change may have looked too early, so look again after it.
        watching = async () => { if (looking) await looking; if (!done) await check(); return done; };
      });
    },
    /** After a crash: the claims the dead app held run out now instead of in a minute. */
    async timePasses() {
      await db.query("UPDATE runs SET lease_until = now() - interval '1 second' WHERE lease_until IS NOT NULL");
      await db.query("UPDATE chores SET lease_until = now() - interval '1 second' WHERE lease_until IS NOT NULL");
      await db.query('UPDATE chores SET not_before = NULL WHERE not_before IS NOT NULL');
      await db.query(`UPDATE user_locks SET change_until = LEAST(change_until, now()), busy_until = LEAST(busy_until, now()),
        runs = (SELECT coalesce(jsonb_object_agg(key, 1), '{}'::jsonb) FROM jsonb_each(user_locks.runs))`);
    },
    async close() {
      signal('SIGTERM');
      const late = setTimeout(cleanUp, 30_000);
      await ended;
      clearTimeout(late);
      process.off('exit', cleanUp);
      await db.close();
      await Promise.all([archil.close(), providers.close()]);
      await database.close();
      await rm(base, { recursive: true, force: true });
    },

    /** Slack delivers something to archie. */
    async deliver(request, to = '/slack/events') {
      const r = await fetch(origin + to, request);
      assert.equal(r.status, 200, `archie answered Slack with HTTP ${r.status}`);
      return (await r.json()).text ?? null;
    },
    /** `/archie <text>` typed in Slack. @returns the answer only that person sees */
    command: (user, text) => world.deliver(slack.command(user, text), '/slack/commands'),
    /** Waits for a message in a channel or DM ("D<user>") that matches, posted or edited after `from`. */
    async heard(channel, expected, { from = 0, thread, ms } = {}) {
      const all = () => slack.messages.slice(from).filter((m) => m.channel === channel && (!thread || m.thread === thread));
      return until(() => all().find((m) => expected.test(m.text)), () => `${expected} in ${channel}. It had: ${JSON.stringify(all().map((m) => m.text))}`, ms);
    },
    /** Writes to archie in a DM and waits for the reply. @returns {Promise<{ text: string, thread: string, edits: string[] }>} */
    async say(user, text, expected, { thread, ms } = {}) {
      const from = slack.messages.length;
      await world.deliver(slack.dmFrom(user, text, thread ? { thread_ts: thread } : {}));
      return world.heard(`D${user}`, expected, { from, ms });
    },
    /** Presses a button on the newest Slack message that has it, as Slack would send it. @returns {Promise<Response>} */
    async press(user, label) {
      const [, body] = slack.calls.findLast(([, b]) => JSON.stringify(b.blocks ?? []).includes(`"${label}"`)) ?? assert.fail(`no message has a ${label} button`);
      const button = body.blocks.flatMap((b) => b.elements ?? []).find((e) => e.text?.text === label);
      const message = slack.messages.findLast((m) => m.channel === body.channel && m.text === body.text);
      const payload = { type: 'block_actions', api_app_id: slack.appId, team: { id: slack.teamId }, user: { id: user, team_id: slack.teamId }, trigger_id: randomBytes(6).toString('hex'),
        channel: { id: body.channel }, container: { type: 'message', message_ts: message?.ts, channel_id: body.channel }, message: { ts: message?.ts, text: body.text, blocks: body.blocks },
        actions: [{ type: 'button', action_id: button.action_id, block_id: 'b', value: button.value, action_ts: '1.1' }] };
      return fetch(`${origin}/slack/interactions`, slack.sign(new URLSearchParams({ payload: JSON.stringify(payload) }).toString(), 'application/x-www-form-urlencoded'));
    },

    browser: () => createBrowser(origin),
    /** Opens the link archie sent and signs in as the person it was for. */
    async openLink(browser, text, { workspace = slack.teamId, user, to }) {
      const { url } = await browser.post('/api/connect', { token: tokenIn(text) });
      const state = new URL(url).searchParams.get('state');
      const back = await browser.get(`/auth/callback?code=code.${workspace}.${user}&state=${encodeURIComponent(state)}`);
      assert.equal(back.headers.get('location'), to ?? `/#in=${state}`, 'signed in');
      return url;
    },
    /** From a first Slack message to a machine that is signed in to Claude. @returns {Promise<Browser>} */
    async signUp(user) {
      const browser = world.browser();
      const hello = await world.say(user, 'hi', /#connect=/);
      await world.openLink(browser, hello.text, { user });
      await browser.post('/api/provision', {});
      await until(async () => (await browser.state()).machine === 'ready', async () => `a machine: ${JSON.stringify(await browser.state())}`);
      assert.equal((await browser.signInToClaude(CODE)).check.ok, true);
      assert.equal((await browser.state()).claude.signedIn, true);
      return browser;
    },
    async newBot(user, name, job) {
      const from = slack.messages.length;
      await world.command(user, `new ${name} "${job}"`);
      await world.heard(`D${user}`, new RegExp(`${name} is ready`), { from });
    },
    /** A person's disks: { home, profile, bots: { name: folder } } */
    async disks(user) {
      const [box] = await world.boxes(user);
      const at = (p) => archil.folder(box.mounts.find((m) => m.path === p).diskId);
      const { rows } = await db.query('SELECT b.id, b.name FROM bots b JOIN identities i USING (user_id) WHERE i.external_user_id = $1 AND b.deleted_at IS NULL', [user]);
      return { home: at('/mnt/archil/home'), profile: at('/mnt/archil/user'), bots: Object.fromEntries(rows.map((b) => [b.name, at(`/mnt/archil/bots/${b.id}`)])) };
    },
    async boxes(user) {
      const { rows } = await db.query('SELECT u.sandbox_id AS id FROM users u JOIN identities i ON i.user_id = u.id WHERE i.external_user_id = $1', [user]);
      return rows.map((r) => archil.fake.sandboxes.get(r.id)).filter(Boolean);
    },
  };
  try {
    await world.start();
  } catch (err) {
    await world.close().catch(() => {});
    throw err;
  }
  return world;
}

/** A person's browser on archie's page, without the page: the same requests, cookies and terminal connection. */
function createBrowser(origin) {
  const cookies = new Map();
  const cookie = () => [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  async function send(method, at, body, from = origin) {
    const r = await fetch(origin + at, { method, redirect: 'manual', headers: { cookie: cookie(), ...(body ? { origin: from, 'content-type': body instanceof Blob ? 'application/octet-stream' : 'application/json' } : {}) }, body: body instanceof Blob ? body : body && JSON.stringify(body) });
    for (const line of r.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(line);
      if (value && !/max-age=0/i.test(line)) cookies.set(name, value); else cookies.delete(name);
    }
    return r;
  }
  const browser = {
    get: (at) => send('GET', at),
    /** A DELETE whose answer may be a refusal. */
    del: async (at, body) => { const r = await send('DELETE', at, body); return { status: r.status, body: await r.json().catch(() => null) }; },
    /** A POST whose answer may be a refusal. */
    try: async (at, body, from) => { const r = await send('POST', at, body, from); return { status: r.status, body: await r.json().catch(() => null) }; },
    async post(at, body) {
      const r = await browser.try(at, body);
      assert.equal(r.status, 200, `${at}: HTTP ${r.status} ${JSON.stringify(r.body)}`);
      return r.body;
    },
    state: async () => (await send('GET', '/api/state')).json(),
    /** Claude's sign-in in the page's terminal: types the code when asked. @returns {Promise<object[]>} what the page was told */
    terminal: (code) => new Promise((resolve, reject) => {
      const told = [];
      let seen = '';
      const ws = new WebSocket(`${origin.replace('http', 'ws')}/api/terminal`, { headers: { cookie: cookie(), origin } });
      const late = setTimeout(() => { ws.terminate(); reject(new Error(`the sign-in terminal did not end; it showed: ${seen}`)); }, 30_000);
      ws.on('open', () => ws.send(JSON.stringify({ cols: 80, rows: 24 })));
      ws.on('error', reject);
      ws.on('close', () => { clearTimeout(late); resolve(told); });
      ws.on('message', (data, binary) => {
        if (!binary) { told.push(JSON.parse(data)); return; }
        const asked = seen.includes('Paste code:');
        seen += data;
        if (!asked && seen.includes('Paste code:')) for (const c of `${code}\r`) ws.send(Buffer.from(c));
      });
    }),
    /**
     * Signs in to Claude as the page does: the terminal, then a check, also after a wrong code. Refused as too soon
     * after another check, it waits and presses "Check", as the page asks.
     * @returns {Promise<{ ok: boolean, check: object }>}  ok: what the terminal said; check: Claude's answer
     */
    async signInToClaude(code) {
      const last = (await browser.terminal(code)).at(-1);
      assert.equal(last.ended, true, `the sign-in broke off: ${JSON.stringify(last)}`);
      const r = await browser.try('/api/claude/check', {}); // at once, as the page does
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return { ok: last.ok, check: r.body };
    },
  };
  return browser;
}

/** The one-time token in a link archie sent. */
export const tokenIn = (text) => /#connect=(\S+)/.exec(text)?.[1] ?? assert.fail(`no link: ${text}`);

/** Every file under a folder that has one of these texts in it. */
export async function filesWith(folder, texts) {
  const found = [];
  for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    const content = await readFile(file, 'utf8');
    if (texts.some((t) => content.includes(t))) found.push(path.relative(folder, file));
  }
  return found;
}
