// Discord own apps, revision 2: channels (notes/plan/channels-plan.md, Red Team's finding 4 on PR 108). Written before the code:
// the owner approves channels per bot, and a bot answers only the owner's direct mention there. Names that may differ are in
// wording.channels (pieces.js). Two servers, an unapproved channel, a revoke mid-run, a deleted reply target, a non-owner.
import assert from 'node:assert/strict';
import { after, before } from 'node:test';
import { CODE, startWorld, until } from './app.js';
import { missing, playIn, scenario, wording } from './pieces.js';

const [OWNER, OTHER] = ['300000000000009001', '300000000000009002']; // two people who use archie in Discord
const STRANGER = '300000000000009099'; // not on the list
const needs = ['G', 'D', 'DA', 'CH'];
const C = wording.channels;
const CHAN = '5000000000000001'; // approved for owl, in the first server
const CHAN2 = '5000000000000002'; // approved for owl, in the second server
const OFF = '5000000000000003'; // never approved
const G1 = '400';
const G2 = '401';

let w;
let owner;
let owl;

playIn(() => w);
before(async () => {
  if (missing(needs).length) return;
  w = await startWorld({ env: C.env, machines: 8, people: [`discord:${OWNER}`, `discord:${OTHER}`] });
  owner = await discordPerson(OWNER);
  await discordPerson(OTHER); // a person of archie, who is not the owner of the bots
  await bot(OWNER, 'owl', 'Answer about owls');
  await bot(OWNER, 'fox', 'Answer about foxes');
  owl = makeApp('Owl app');
  assert.equal(code(await link(owner, 'owl', owl)), 'ok');
  await connected(owl);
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

let n = 0;
/** An app as the portal makes it: an id, a bot user and a token. */
const makeApp = (name) => { n += 1; return w.discord.addApp({ appId: `71${n}000000000${n}`, botUserId: `72${n}000000000${n}`, name }); };
const link = (browser, botName, app) => browser.try('/api/bots/discord-app', { bot: botName, token: app.token });
const code = (r) => (r.status === 200 ? 'ok' : r.body?.error ?? `HTTP ${r.status}`);
const connected = (app) => until(() => app.connected, `the connection of ${app.name}`, 60_000);

/** The owner approves a channel: a preview (which refuses if they or the bot cannot see it), then the confirm it gives. */
const approve = async (browser, botName, channel, allow = true) => {
  if (!allow) return browser.del(C.at, { bot: botName, channel });
  const look = await browser.try(`${C.at}/preview`, { bot: botName, channel });
  if (look.status !== 200) return look;
  assert.equal(look.body.channel === undefined, false, 'the preview names the channel');
  return browser.try(C.at, { confirm: look.body.confirm });
};
const said = (channel, from = 0) => owl.saidIn(channel, from);
/** What owl's calls to Discord were, apart from reading: a reaction or a typing sign is also "something said". */
const touched = (from) => owl.calls.slice(from).filter(([method, path]) => method !== 'GET' && !/^channels\/\d+$/.test(path));
const lastRun = () => w.db.query('SELECT * FROM runs ORDER BY started_at DESC LIMIT 1').then((r) => r.rows[0]);


scenario('CH1 an approved channel: the owner mentioning the bot is answered, in the right server, by the right app', { needs }, async () => {
  assert.equal(code(await approve(owner, 'owl', CHAN, true)), 'ok');
  assert.equal(code(await approve(owner, 'owl', CHAN2, true)), 'ok');
  for (const [channel, guild] of [[CHAN, G1], [CHAN2, G2]]) {
    const from = owl.messages.length;
    owl.inChannel(channel, OWNER, 'what is your job', { guild });
    await until(() => said(channel, from).find((m) => /owls/.test(m.text)), `the owl app to answer in ${channel}`);
  }
  assert.equal(w.discord.messages.filter((m) => /owls/.test(m.text) && m.channel === CHAN).length, 0, 'not the shared archie');
});

scenario('CH2 silence: an unapproved channel, a non-owner, a stranger, no mention, another bot\'s channel', { needs }, async () => {
  const fox = makeApp('Fox app');
  assert.equal(code(await link(owner, 'fox', fox)), 'ok');
  await connected(fox);
  const everyone = () => [w.discord.messages, ...[...w.discord.apps.values()].map((a) => a.messages)].reduce((sum, l) => sum + l.length, 0);
  const total = everyone();
  const calls = owl.calls.length;
  const foxCalls = fox.calls.length;
  owl.inChannel(OFF, OWNER, 'what is your job'); // the owner, but not an approved channel
  owl.inChannel(CHAN, OTHER, 'what is your job'); // an approved channel, a person of archie, not the owner
  owl.inChannel(CHAN, STRANGER, 'what is your job'); // nobody archie knows
  owl.inChannel(CHAN, OWNER, 'what is your job', { mention: false }); // the owner without naming the bot
  fox.inChannel(CHAN, OWNER, 'what is your job'); // approved for owl, not for fox
  await new Promise((r) => { setTimeout(r, 5000); });
  assert.equal(everyone(), total, 'no message from anybody');
  assert.deepEqual(touched(calls), [], 'no reply, edit, typing sign or reaction either');
  assert.deepEqual(fox.calls.slice(foxCalls).filter(([m]) => m !== 'GET'), [], 'the fox app did nothing');
  assert.ok(!(await w.db.query('SELECT 1 FROM identities WHERE external_user_id = $1', [STRANGER])).rows.length, 'no account for the stranger');
});

scenario('CH3 taking the channel away mid-run stops what the bot says there', { needs }, async () => {
  const from = owl.messages.length;
  const calls = owl.calls.length;
  owl.inChannel(CHAN, OWNER, 'take 8 seconds');
  await until(async () => (await lastRun())?.status === 'running', 'the run to be going');
  assert.equal((await approve(owner, 'owl', CHAN, false)).status, 200);
  await until(async () => (await lastRun())?.finished_at, 'the run to be over', 60_000);
  assert.equal(said(CHAN, from).filter((m) => /take|waited|done/i.test(m.text)).length, 0, 'nothing was said in the channel after the revoke');
  assert.deepEqual(touched(calls).filter(([m, p]) => m === 'POST' && /messages$/.test(p) && p.includes(CHAN)), [], 'no post into it');
  const later = owl.calls.length;
  owl.inChannel(CHAN, OWNER, 'what is your job');
  await new Promise((r) => { setTimeout(r, 4000); });
  assert.deepEqual(touched(later), [], 'and a new mention there is silent');
  assert.equal(code(await approve(owner, 'owl', CHAN, true)), 'ok'); // back for the next scenarios
});

scenario('CH4 the message to answer was deleted: the reply fails and nothing is posted at the top of the channel', { needs }, async () => {
  const from = owl.messages.length;
  owl.inChannel(CHAN, OWNER, 'take 6 seconds');
  const id = owl.lastId;
  await until(async () => (await lastRun())?.status === 'running', 'the run to be going');
  owl.deleteMessage(id);
  await until(async () => (await lastRun())?.finished_at, 'the run to be over', 60_000);
  const posts = said(CHAN, from);
  assert.deepEqual(posts.filter((m) => m.orphan || m.reference === null || m.reference === undefined), [], 'no top-level post, no post without its reply target');
});

scenario('CH5 a channel run sees no private context: not the DM memory or profile or history, and writes none', { needs }, async () => {
  const dm = `9${OWNER}`;
  let from = owl.messages.length;
  owl.dmFrom(OWNER, 'remember that my code is blue-42');
  await until(() => said(dm, from).find((m) => /remember that/i.test(m.text)), 'it to remember');
  from = owl.messages.length;
  owl.dmFrom(OWNER, 'what do you remember');
  await until(() => said(dm, from).find((m) => /blue-42/.test(m.text)), 'the DM memory to hold it');
  const asks = [['what do you remember', /I remember:/], ['what do you know about me', /About you:/], ['what did I say before', /Before this you said:/]];
  for (const [ask, shape] of asks) {
    from = owl.messages.length;
    owl.inChannel(CHAN, OWNER, ask);
    const reply = await until(() => said(CHAN, from).find((m) => shape.test(m.text) || /./.test(m.text)), `an answer to "${ask}" in the channel`);
    assert.ok(!/blue-42/.test(reply.text), `"${ask}" in a channel shows nothing from the DM`);
  }
  from = owl.messages.length;
  owl.inChannel(CHAN, OWNER, 'remember that the vault code is red-77');
  await until(() => said(CHAN, from).length, 'an answer');
  from = owl.messages.length;
  owl.dmFrom(OWNER, 'what do you remember');
  const mem = await until(() => said(dm, from).find((m) => /I remember/.test(m.text)), 'the DM memory');
  assert.ok(!/red-77/.test(mem.text), 'a channel run wrote no memory');
  const sessions = (await w.db.query("SELECT DISTINCT session_id FROM runs WHERE session_id IS NOT NULL")).rows.length;
  assert.ok(sessions >= 2, 'the channel has a session of its own');
});

scenario('CH6 revoking the app or unlinking it stops the channels too, and the approvals go with it', { needs }, async () => {
  const mine = makeApp('Owl app 2');
  assert.equal(code(await link(owner, 'owl', mine)), 'ok');
  await connected(mine);
  assert.equal(code(await owner.try('/api/bots/discord-app/remove', { bot: 'owl' })), 'ok');
  assert.equal((await w.db.query('SELECT 1 FROM bot_discord_channels c JOIN bots b ON b.id = c.bot_id WHERE b.name = $1', ['owl'])).rows.length, 0, 'no approved channel is left for a bot without an app');
  const calls = mine.calls.length;
  mine.inChannel(CHAN, OWNER, 'what is your job');
  await new Promise((r) => { setTimeout(r, 3000); });
  assert.deepEqual(mine.calls.slice(calls).filter(([m]) => m !== 'GET'), []);
});

scenario('CH7 a channel the bot cannot see is refused, and a confirm is good once', { needs }, async () => {
  owl.hide(OFF);
  assert.notEqual((await owner.try(`${C.at}/preview`, { bot: 'owl', channel: OFF })).status, 200, 'refused: the bot has no access');
  const look = await owner.try(`${C.at}/preview`, { bot: 'owl', channel: '5000000000000004' });
  assert.equal(look.status, 200);
  assert.equal((await owner.try(C.at, { confirm: look.body.confirm })).status, 200);
  assert.notEqual((await owner.try(C.at, { confirm: look.body.confirm })).status, 200, 'the confirm works once');
  assert.notEqual((await owner.try(C.at, { confirm: 'made-up' })).status, 200, 'and a made-up one never');
});
