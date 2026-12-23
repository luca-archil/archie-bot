// Own Discord apps are a setting of the release (ARCHIE_OWN_APPS). This plays them on, off and on again over the same database and
// token file (and on without the Discord key, as a release starts before the key's own step): off, nothing connects, is sent or taken, and a saved token stays sealed; and an account can still be deleted, tokens and all.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before } from 'node:test';
import { CODE, startWorld, until } from './app.js';
import { missing, playIn, scenario, wording } from './pieces.js';

const OWNER = '300000000000009001';
const DM = `9${OWNER}`;
const needs = ['G', 'D', 'DA'];
const [DELETE, yes] = wording.deleteAccount;

let w;
let owner;
let owl;
let fox;

playIn(() => w);
before(async () => {
  if (missing(needs).length) return;
  w = await startWorld({ machines: 4, people: [`discord:${OWNER}`] });
  owner = await discordPerson(OWNER);
  await bot(OWNER, 'owl', 'Answer about owls');
  await bot(OWNER, 'fox', 'Answer about foxes');
  owl = w.discord.addApp({ appId: '731000000000001', botUserId: '741000000000001', name: 'Owl app' });
  fox = w.discord.addApp({ appId: '732000000000002', botUserId: '742000000000002', name: 'Fox app' });
}, { timeout: 240_000 });
after(() => w?.close(), { timeout: 60_000 });

/** Somebody who only uses Discord: says hi, signs in, gets a machine and Claude. */
async function discordPerson(user) {
  await until(() => w.discord.connected, 'the live connection to Discord');
  const from = w.discord.messages.length;
  w.discord.dmFrom(user, 'hi');
  const link = await until(() => w.discord.messages.slice(from).find((m) => m.channel === `9${user}` && /#connect=/.test(m.text)), 'a link');
  const browser = w.browser();
  await w.openLink(browser, link.text, { workspace: '', user });
  await browser.post('/api/provision', {});
  await until(async () => (await browser.state()).machine === 'ready', 'a machine');
  assert.equal((await browser.signInToClaude(CODE)).check.ok, true);
  return browser;
}
async function bot(user, name, job) {
  const from = w.discord.messages.length;
  await fetch(`${w.origin}/discord/interactions`, w.discord.command(user, `new ${name} "${job}"`));
  await until(() => w.discord.messages.slice(from).find((m) => /is ready/.test(m.text) && m.text.includes(name)), `${name} to be ready`);
}


const link = (name, app) => owner.try('/api/bots/discord-app', { bot: name, token: app.token });
const vaultText = () => readFileSync(`${w.base}/discord-vault.json`, 'utf8');
const saved = async () => (await w.db.query('SELECT ref FROM discord_secrets')).rows.length;
const settle = (ms = 7000) => new Promise((r) => { setTimeout(r, ms); }); // longer than the gateway's look at the apps
const again = async (value, settings) => { await w.stop(); await until(() => !owl.connected, 'the app to be let go'); await w.start(undefined, { ARCHIE_OWN_APPS: value, ...settings }); await until(() => w.discord.connected, 'the shared archie to connect'); };
const answers = async (app) => {
  await until(() => app.connected, `the connection of ${app.name}`, 60_000);
  const from = app.messages.length;
  app.dmFrom(OWNER, 'what is your job');
  await until(() => app.messages.slice(from).find((m) => m.channel === DM && /owls/.test(m.text)), `${app.name} to answer`);
};

/** A linked app and a saved token, then a start in which own apps can't be used: nothing connects, is sent or taken, and the token stays. */
async function inert(settings) {
  assert.equal(owl.connected, true);
  const file = vaultText();
  await w.stop();
  await until(() => !owl.connected, 'the app to be let go');
  // Work that was waiting for an answer through the app when the release changed.
  const { rows: [waiting] } = await w.db.query(`INSERT INTO runs (user_id, bot_id, trigger_kind, event, reply_to)
    SELECT user_id, bot_id, trigger_kind, event, reply_to FROM runs WHERE reply_to->>'via' IS NOT NULL AND status = 'succeeded' ORDER BY created_at DESC LIMIT 1 RETURNING id`);
  assert.ok(waiting, 'there was an answer through the app to repeat');
  const [had, shared] = [owl.messages.length, w.discord.messages.length];
  await w.start(undefined, settings);
  await until(() => w.discord.connected, 'the shared archie to connect');
  const status = async () => (await w.db.query('SELECT status FROM runs WHERE id = $1', [waiting.id])).rows[0].status;
  await until(async () => (await status()) === 'cancelled', 'the waiting work to end');
  await settle();
  assert.equal(owl.connected, false, 'the app does not connect');
  assert.equal(owl.messages.length, had, 'nothing is sent through it');
  assert.equal(w.discord.messages.length, shared, 'nor through the shared archie instead');
  const refused = await link('fox', fox);
  assert.equal(refused.body?.error, 'discord_off');
  assert.equal(fox.connected, false);
  assert.equal(await saved(), 1);
  assert.equal(vaultText(), file, 'the token file is as it was');
  // The shared archie still answers for the bot.
  const from = w.discord.messages.length;
  w.discord.dmFrom(OWNER, 'owl what is your job');
  await until(() => w.discord.messages.slice(from).find((m) => m.channel === DM && /owls/.test(m.text)), 'the shared archie to answer');
}

scenario('OA1 off: a linked app does not connect, a waiting answer is not sent, a new one is refused, and the token stays sealed', { needs }, async () => {
  assert.equal((await link('owl', owl)).status, 200);
  await answers(owl); // the control: on, it works
  await inert({ ARCHIE_OWN_APPS: 'off' });
});

scenario('OA2 on again: the same app answers with the token it had', { needs }, async () => {
  await again('on');
  await answers(owl);
});

scenario('OA3 on, but the Discord key is not there: the same as off, until the key is back', { needs }, async () => {
  await inert({ ARCHIE_OWN_APPS: 'on', ARCHIE_DISCORD_KEY: undefined });
  await again('on', { ARCHIE_DISCORD_KEY: w.secrets.discordVault });
  await answers(owl);
});

scenario('OA4 off again: deleting the account still deletes the saved token', { needs }, async () => {
  await again('off');
  assert.equal(await saved(), 1);
  const r = await owner.try(DELETE, yes((await owner.state()).chats));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await until(async () => (await w.db.query('SELECT 1 FROM identities WHERE external_user_id = $1', [OWNER])).rows.length === 0, 'the account to be gone', 180_000);
  assert.equal(await saved(), 0);
  assert.ok(!vaultText().includes('discord/'), 'no token is left in the file');
  assert.equal(owl.connected, false);
});
