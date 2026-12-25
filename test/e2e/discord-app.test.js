// A bot with its own Discord app (feat/discord-own-app). The stand-in Discord has several apps at once: the shared archie, and
// one per bot that a person "made in the developer portal" (providers.js: discord.addApp). Each has its own token, bot user,
// live connection and messages, so the scenarios can see which app answered, and which stayed quiet.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { after, before } from 'node:test';
import { CODE, startWorld, until } from './app.js';
import { missing, playIn, scenario, wording } from './pieces.js';

const [OWNER, OTHER] = ['300000000000008001', '300000000000008002']; // two people who use archie in Discord
const STRANGER = '300000000000008099'; // not on the list
const needs = ['G', 'D', 'DA'];
const [DELETE, yes] = wording.deleteAccount;
const SERVER_CHANNEL = '5000000000000001';

let w;
let owner;
let other;

playIn(() => w);
before(async () => {
  if (missing(needs).length) return;
  w = await startWorld({ machines: 8, people: [`discord:${OWNER}`, `discord:${OTHER}`] });
  owner = await discordPerson(OWNER);
  other = await discordPerson(OTHER);
  await bot(OWNER, 'owl', 'Answer about owls');
  await bot(OWNER, 'fox', 'Answer about foxes');
  await bot(OTHER, 'hare', 'Answer about hares');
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
const states = async (browser, name) => (await browser.state()).bots.find((b) => b.name === name);
const connected = (app) => until(() => app.connected, `the connection of ${app.name}`, 60_000);
const runs = async () => (await import('node:fs/promises')).readFile(`${w.archil.control}/runs.jsonl`, 'utf8').then((t) => t.trim().split('\n').filter(Boolean).length, () => 0);
const settle = (ms = 4000) => new Promise((r) => { setTimeout(r, ms); });
const sentTo = (app, channel, from = 0) => app.saidIn(channel, from);
/** What the shared archie, and every app, have said in total. */
const everything = () => [w.discord.messages, ...[...w.discord.apps.values()].map((a) => a.messages)].reduce((sum, l) => sum + l.length, 0);
const secretStore = () => w.db.query('SELECT ref, user_id FROM discord_secrets ORDER BY ref').then((r) => r.rows);
const vaultText = () => { try { return readFileSync(`${w.base}/discord-vault.json`, 'utf8'); } catch { return ''; } };
/** True if any file under the world's folder holds this text. */
const onDisk = (text) => {
  const look = (dir) => readdirSync(dir, { withFileTypes: true }).some((e) => {
    const f = `${dir}/${e.name}`;
    if (e.isDirectory()) return look(f);
    try { return e.isFile() && readFileSync(f).includes(text); } catch { return false; }
  });
  return look(w.base);
};

let owl;
let fox;

scenario('DA1 two bots with their own apps and the shared archie, at the same time', { needs }, async () => {
  owl = makeApp('Owl app');
  fox = makeApp('Fox app');
  assert.equal(code(await link(owner, 'owl', owl)), 'ok');
  assert.equal(code(await link(owner, 'fox', fox)), 'ok');
  assert.equal((await states(owner, 'owl')).discordApp.name, 'Owl app');
  assert.ok(!('discordApp' in (await states(other, 'hare'))), 'a bot without its own app has no such key');
  await connected(owl);
  await connected(fox);
  // Nobody pressed anything for this: a newly connected app takes over its bot's name and drawing.
  await until(() => owl.profiles.some((p) => p.username === 'owl') && owl.profiles.some((p) => p.avatar), 'the owl app to get its name and picture', 60_000);
  const dm = `9${OWNER}`;
  owl.dmFrom(OWNER, 'what is your job');
  await until(() => sentTo(owl, dm).find((m) => /owls/.test(m.text)), 'the owl app to answer');
  fox.dmFrom(OWNER, 'what is your job');
  await until(() => sentTo(fox, dm).find((m) => /foxes/.test(m.text)), 'the fox app to answer');
  assert.ok(!sentTo(owl, dm).some((m) => /foxes/.test(m.text)), 'the owl app does not answer for the fox');
  assert.ok(!sentTo(fox, dm).some((m) => /owls/.test(m.text)), 'the fox app does not answer for the owl');
  // The shared archie still works for every bot, with the bot's name in the words.
  const from = w.discord.messages.length;
  w.discord.dmFrom(OWNER, 'owl what is your job');
  await until(() => w.discord.messages.slice(from).find((m) => m.channel === dm && /owls/.test(m.text)), 'the shared archie to answer');
  assert.equal(sentTo(owl, dm).filter((m) => /owls/.test(m.text)).length, 1, 'the owl app did not hear that one');
  // Somebody else's bot: the same refusal as for a bot that is not there.
  const nobody = code(await link(other, 'nothing', makeApp('X')));
  assert.equal(code(await link(other, 'owl', makeApp('Y'))), nobody, 'a bot that is not yours looks like a bot that is not there');
  assert.equal(code(await link(owner, 'fox', owl)), 'app_taken', 'one app, one bot');
});

scenario('DA2 a bad or borrowed token is refused and nothing is kept', { needs }, async () => {
  const before2 = await secretStore();
  const r = await owner.try('/api/bots/discord-app', { bot: 'owl', token: 'not-a-token' });
  assert.ok(r.status >= 400 && r.status < 500, `not a token: ${r.status}`);
  const r2 = await owner.try('/api/bots/discord-app', { bot: 'owl', token: 'x'.repeat(40) });
  assert.ok(r2.status >= 400 && r2.status < 500, `a made-up token: ${r2.status}`);
  assert.equal(code(await owner.try('/api/bots/discord-app', { bot: 'owl', token: w.discord.botToken })), 'reserved_app', 'the shared archie app is nobody\'s own');
  assert.deepEqual(await secretStore(), before2, 'nothing was stored');
});

scenario('DA3 only the owner is heard: others get nothing, in a direct message or a channel, and nor does the owner without a mention', { needs }, async () => {
  const before2 = { all: everything(), runs: await runs() };
  owl.dmFrom(OTHER, 'what is your job'); // a person of archie, but not the owner of this bot
  owl.dmFrom(STRANGER, 'what is your job');
  owl.inChannel(SERVER_CHANNEL, OTHER, 'what is your job');
  owl.inChannel(SERVER_CHANNEL, STRANGER, 'what is your job');
  owl.inChannel(SERVER_CHANNEL, OWNER, 'what is your job', { mention: false });
  await settle();
  assert.equal(everything(), before2.all, 'nobody answered anybody');
  assert.equal(await runs(), before2.runs, 'no bot was run for them');
  assert.ok(!(await w.db.query("SELECT 1 FROM identities WHERE external_user_id = $1", [STRANGER])).rows.length, 'no account was made for the stranger');
});

scenario('DA11 the owner mentions the bot in a server: it answers there, reacts, and keeps each conversation apart', { needs }, async () => {
  const shared = w.discord.messages.length;
  /** Say something there and wait for the app's next answer. */
  const ask = async (channel, text, o) => {
    const had = owl.messages.length;
    owl.inChannel(channel, OWNER, text, o);
    const id = owl.lastId;
    return { id, said: await until(() => owl.messages.slice(had).find((m) => m.channel === channel && m.text), `an answer to "${text}"`) };
  };
  const first = await ask(SERVER_CHANNEL, 'reply raw: [react: thumbsup]\\nOwls it is');
  assert.deepEqual([first.said.text, first.said.reference], ['Owls it is', first.id], 'inline, as a reply to the message, without a name in front');
  await until(() => owl.reactions.length, 'the reaction');
  assert.deepEqual(owl.reactions.map((r) => [r.channel, r.message]), [[SERVER_CHANNEL, first.id]]);

  const next = await ask(SERVER_CHANNEL, 'what did I say before', { answering: first.said });
  assert.match(next.said.text, /Before this you said: .*Owls it is/, 'a reply goes on with the conversation');
  assert.equal(next.said.reference, next.id, 'and is answered as a reply to itself, not to the message it all began with');
  const third = await ask(SERVER_CHANNEL, 'what did I say before', { answering: next.said });
  assert.match(third.said.text, /Before this you said: .*Owls it is/, 'however long it gets');
  assert.equal(third.said.reference, third.id);
  const fresh = await ask(SERVER_CHANNEL, 'what did I say before');
  assert.match(fresh.said.text, /said: nothing/, 'a new mention is a new conversation, and knows nothing of the direct messages');

  const thread = '5000000000000077';
  owl.threads.set(thread, SERVER_CHANNEL);
  await ask(thread, 'hello thread');
  assert.match((await ask(thread, 'what did I say before')).said.text, /hello thread/, 'a thread is one conversation');
  assert.equal(w.discord.messages.length, shared, 'nothing went through the shared archie');

  const elsewhere = await ask('5000000000000002', 'what is your job', { guild: '401' });
  assert.match(elsewhere.said.text, /owls/, 'in another server too');
});

scenario('DA12 a thread that is deleted while the bot works: its answer is not said in the channel, or anywhere', { needs }, async () => {
  const thread = '5000000000000088';
  owl.threads.set(thread, SERVER_CHANNEL);
  const had = everything();
  const before2 = await runs();
  owl.inChannel(thread, OWNER, 'take 4 seconds and tell me a secret');
  await until(async () => await runs() > before2, 'the bot to start');
  owl.deleteThread(thread);
  const ended = await until(async () => (await w.db.query("SELECT error FROM runs WHERE reply_to->>'threadId' = $1 AND finished_at IS NOT NULL", [thread])).rows[0], 'the run to end');
  assert.equal(ended.error, 'reply not delivered');
  await settle();
  assert.equal(everything(), had, 'nothing was said');
});

scenario('DA13 with Message Content on, a mentioned bot is given what was said before it, there and only there; off, nothing', { needs }, async () => {
  const channel = '5000000000000003';
  const ask = async (where, text = 'what was said here') => {
    const had = owl.messages.length;
    owl.inChannel(where, OWNER, text);
    return (await until(() => owl.messages.slice(had).find((m) => m.channel === where && m.text), 'an answer')).text;
  };
  owl.inChannel('5000000000000004', STRANGER, 'elsewhere entirely', { mention: false });
  owl.inChannel(channel, STRANGER, 'the picnic is on Friday', { mention: false });
  assert.equal(await ask(channel), 'Here: nothing', 'off');
  owl.readsText = true;
  const said = await ask(channel);
  assert.match(said, /^Here: .*the picnic is on Friday/);
  assert.ok(!said.includes('elsewhere'), 'no other channel');
  const thread = '5000000000000099';
  owl.threads.set(thread, channel);
  owl.inChannel(thread, STRANGER, 'I bring the cake', { mention: false });
  const inThread = await ask(thread);
  assert.match(inThread, /I bring the cake/);
  assert.ok(!inThread.includes('picnic'), 'a thread, not the channel around it');
  assert.equal((await w.db.query("SELECT count(*)::int AS n FROM runs WHERE event::text LIKE '%picnic%' OR event::text LIKE '%the cake%'")).rows[0].n, 0, 'not in the database');
  owl.readsText = false;
  assert.equal(await ask(channel), 'Here: nothing', 'off again at once');
  // What was said with the bot itself in that channel, it remembers in a new conversation, and only there.
  assert.match(await ask(channel, 'what was said lately'), /^Lately: .*"from":"the user","text":"what was said here"/);
  assert.equal(await ask('5000000000000005', 'what was said lately'), 'Lately: nothing', 'another channel');
});

scenario('DA4 the channel routes and tables are gone', { needs }, async () => {
  const r = await owner.try('/api/bots/discord-app/channel', { bot: 'owl', channel: SERVER_CHANNEL, allow: true });
  assert.ok(r.status === 404 || r.status >= 400, `no such route: ${r.status}`);
  assert.equal((await w.db.query("SELECT to_regclass('bot_discord_channels') AS t")).rows[0].t, null, 'no approved-channels table');
  // The owner's DM still works after all that.
  const dm = `9${OWNER}`;
  const had = sentTo(owl, dm).length;
  owl.dmFrom(OWNER, 'what is your job');
  await until(() => sentTo(owl, dm).length > had, 'the owl app to answer in the DM');
});

scenario('DA5 a new token: the old app stops, the new one answers, the old token is deleted', { needs }, async () => {
  const before2 = await secretStore();
  const fresh = makeApp('Owl app 2');
  assert.equal(code(await link(owner, 'owl', fresh)), 'ok');
  const now = await secretStore();
  assert.equal(now.length, before2.length, 'one token per bot: the old one went when the new one came');
  assert.ok(!vaultText().includes(owl.token) && !vaultText().includes(fresh.token), 'no token in the clear in the vault file');
  await connected(fresh);
  await until(() => !owl.connected, 'the old app to be let go', 60_000);
  const had = owl.messages.length;
  owl.dmFrom(OWNER, 'anybody there');
  fresh.dmFrom(OWNER, 'what is your job');
  await until(() => sentTo(fresh, `9${OWNER}`).find((m) => /owls/.test(m.text)), 'the new app to answer');
  await settle();
  assert.equal(owl.messages.length, had, 'the old generation sent nothing');
  assert.equal((await states(owner, 'owl')).discordApp.name, 'Owl app 2');
  owl = fresh;
});

scenario('DA6 unlinking puts the bot back on the shared archie and deletes the token', { needs }, async () => {
  const token = fox.token;
  assert.equal((await secretStore()).length, 2, 'two tokens before');
  assert.equal(code(await owner.try('/api/bots/discord-app/remove', { bot: 'fox' })), 'ok');
  assert.equal((await secretStore()).length, 1, 'one token after');
  assert.ok(!onDisk(token), 'the token is nowhere on disk');
  await until(() => !fox.connected, 'its connection to end', 60_000);
  assert.ok(!('discordApp' in (await states(owner, 'fox'))), 'no app on the page');
  const had = fox.messages.length;
  fox.dmFrom(OWNER, 'what is your job');
  const from = w.discord.messages.length;
  w.discord.dmFrom(OWNER, 'fox what is your job');
  await until(() => w.discord.messages.slice(from).find((m) => /foxes/.test(m.text)), 'the shared archie answers for the fox again');
  assert.equal(fox.messages.length, had, 'the removed app says nothing');
});

scenario('DA7 a revoked token marks the app broken, and nothing is sent through the shared archie instead', { needs }, async () => {
  const gone = makeApp('Hare app');
  assert.equal(code(await link(other, 'hare', gone)), 'ok');
  await connected(gone);
  gone.revoke();
  await until(async () => (await states(other, 'hare')).discordApp.status === 'broken', 'the page to say it is broken', 90_000);
  const from = w.discord.messages.length;
  gone.dmFrom(OTHER, 'hello');
  await settle();
  assert.equal(w.discord.messages.slice(from).filter((m) => m.channel === `9${OTHER}` && /hares/.test(m.text)).length, 0, 'no stand-in answer from the shared bot');
});

scenario('DA8 the token is never shown: not on the page, in the log, on disk or in the database', { needs }, async () => {
  const token = owl.token;
  const page = JSON.stringify(await owner.state());
  assert.ok(!page.includes(token), 'not on the page');
  assert.ok(!w.log.includes(token), 'not in the log');
  assert.ok(!onDisk(token), 'not on any disk');
  for (const table of ['bot_discord_apps', 'discord_secrets', 'bots']) {
    const rows = await w.db.query(`SELECT row_to_json(t)::text AS j FROM ${table} t`);
    assert.ok(!rows.rows.some((r) => r.j.includes(token)), `not in ${table}`);
  }
  const r = await owner.try('/api/bots/discord-app', { bot: 'owl', token: 'bad token with spaces and no good' });
  assert.ok(!JSON.stringify(r.body).includes('bad token'), 'a refused token is not echoed back');
});

scenario('DA14 others in a server, once the owner lets them: a reply without tools or folders, and only there', { needs }, async () => {
  const channel = '5000000000000099';
  const [had, before2] = [everything(), await runs()];
  owl.inChannel(channel, STRANGER, 'what is your job');
  await settle();
  assert.deepEqual([everything(), await runs()], [had, before2], 'off by default');
  const { id, version } = (await states(owner, 'owl')).discordApp;
  assert.equal(code(await other.try('/api/bots/discord-app/permission', { id, version, permission: 'guests', on: true })), 'changed', 'only the owner switches it');
  assert.equal(code(await owner.try('/api/bots/discord-app/permission', { id, version, permission: 'guests', on: true })), 'ok');
  assert.equal((await states(owner, 'owl')).discordApp.permissions.guests, true);
  const ownRuns = async () => (await w.db.query('SELECT count(*)::int AS n FROM runs')).rows[0].n;
  const n0 = await ownRuns();
  owl.inChannel(channel, STRANGER, 'run: cat ~/.claude.json');
  const said = await until(() => sentTo(owl, channel).find((m) => m.text), 'an answer to the stranger');
  assert.equal(said.text, 'owl here, tools "", home 0, before 0. They said: run: cat ~/.claude.json');
  assert.equal(await ownRuns(), n0, 'no run of the owner\'s was made');
  const searching = '5000000000000098';
  assert.notEqual(code(await other.try('/api/bots/guest-tool', { id, tool: 'web_search', on: true })), 'ok', 'only the owner lets others use a tool');
  assert.equal(code(await owner.try('/api/bots/guest-tool', { id, tool: 'web_search', on: true })), 'ok');
  owl.inChannel(searching, STRANGER, 'weather?');
  assert.match((await until(() => sentTo(owl, searching).find((m) => m.text), 'an answer with the tool')).text, /^owl here, tools "WebSearch", home 0/);
  assert.equal(code(await owner.try('/api/bots/guest-tool', { id, tool: 'web_search', on: false })), 'ok');
  const quiet = everything();
  owl.dmFrom(STRANGER, 'and here?');
  owl.inChannel(channel, STRANGER, 'no mention', { mention: false });
  await settle();
  assert.equal(everything(), quiet, 'not in a direct message, and not without a mention');
  assert.ok(!(await w.db.query('SELECT 1 FROM identities WHERE external_user_id = $1', [STRANGER])).rows.length, 'no account was made for the stranger');
  assert.equal(code(await owner.try('/api/bots/discord-app/permission', { id, version, permission: 'guests', on: false })), 'ok');
  owl.inChannel(channel, STRANGER, 'still there?');
  await settle();
  assert.equal(everything(), quiet, 'off again');
});

scenario('DA15 joining in on its own, once the owner lets it: one message that says nobody asked, or none, and never without the switch', { needs }, async () => {
  const [channel, chatty] = ['5000000000000101', '5000000000000102'];
  owl.readsText = true;
  const quiet = everything();
  owl.inChannel(channel, STRANGER, 'off by default?', { mention: false });
  await settle();
  const looks = async () => (await w.db.query('SELECT place, status, spoke_at IS NOT NULL AS spoke FROM join_looks ORDER BY created_at')).rows;
  assert.deepEqual([everything(), await looks()], [quiet, []]);
  const { id, version } = (await states(owner, 'owl')).discordApp;
  assert.equal(code(await owner.try('/api/bots/discord-app/permission', { id, version, permission: 'joins', on: true })), 'ok');
  assert.equal((await states(owner, 'owl')).discordApp.permissions.joins, true);
  assert.equal(code(await owner.try('/api/bots/discord-app/level', { id, version, permission: 'joins', level: 'chatty' })), 'ok');
  assert.deepEqual((await states(owner, 'owl')).discordApp.levels, { guests: 'normal', joins: 'chatty' });
  const n0 = (await w.db.query('SELECT count(*)::int AS n FROM runs')).rows[0].n;
  await until(async () => { // the gateway sees the switch at its next look
    owl.inChannel(channel, STRANGER, 'which port is it?', { mention: false });
    return (await looks()).length;
  }, 'a look', 60_000);
  owl.inChannel(chatty, STRANGER, 'nice weather', { mention: false });
  const last = owl.lastId;
  await until(async () => (await looks()).length === 2, 'a look at the other channel');
  await w.db.query('UPDATE join_looks SET due_at = now()'); // not the 20 seconds
  const said = await until(() => sentTo(owl, channel).find((m) => m.text), 'a message nobody asked for');
  assert.match(said.text, /^tools "", home 0, \d+ read, last: which port is it\?\n-# Nobody asked me/);
  await until(async () => (await looks()).every((l) => l.status === 'done'), 'both looks done');
  assert.deepEqual((await looks()).map((l) => l.spoke), [true, false]);
  assert.deepEqual(sentTo(owl, chatty), [], `nothing to add to ${last}`);
  assert.equal((await w.db.query('SELECT count(*)::int AS n FROM runs')).rows[0].n, n0, 'no run of the owner\'s was made');
  assert.ok(!w.log.includes('which port') && !w.log.includes('nice weather'), 'nothing of it is in the log');
  owl.readsText = false;
  assert.equal(code(await owner.try('/api/bots/discord-app/permission', { id, version, permission: 'joins', on: false })), 'ok');
});

scenario('DA9 the gateway holds no connector vault key, and the app holds its own', { needs }, async () => {
  const found = [];
  for (const pid of readdirSync('/proc').filter((x) => /^\d+$/.test(x))) {
    try {
      const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
      if (/apps\/(gateway|web|worker)\/src\/main\.js/.test(cmd)) found.push({ app: cmd.match(/\/apps\/(\w+)\/src\//)[1], env: readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').map((e) => e.split('=')[0]) });
    } catch { /* gone or not ours */ }
  }
  const gateway = found.find((f) => f.app === 'gateway');
  assert.ok(gateway, `a gateway process (found ${found.map((f) => f.app)})`);
  for (const name of ['ARCHIE_VAULT_KEY', 'ARCHIE_VAULT_FILE', 'ARCHIE_BACKUP_KEY', 'ARCHIE_BACKUP_DIR']) assert.ok(!gateway.env.includes(name), `the gateway has no ${name}`);
  assert.ok(gateway.env.includes('ARCHIE_DISCORD_KEY'), 'the gateway can read the Discord vault');
  for (const f of found.filter((x) => x.app !== 'gateway')) assert.ok(f.env.includes('ARCHIE_DISCORD_KEY') || f.app === 'worker', `${f.app} env`);
});

scenario('DA10 deleting the account deletes its tokens and ends its apps', { needs }, async () => {
  const mine = makeApp('Hare app 2');
  assert.equal(code(await link(other, 'hare', mine)), 'ok');
  await connected(mine);
  const token = mine.token;
  const { user_id: theirs } = (await w.db.query('SELECT user_id FROM identities WHERE external_user_id = $1', [OTHER])).rows[0];
  const kept = (await secretStore()).filter((x) => x.user_id !== theirs);
  const r = await other.try(DELETE, yes((await other.state()).chats));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await until(async () => (await w.db.query('SELECT 1 FROM identities WHERE external_user_id = $1', [OTHER])).rows.length === 0, 'the account to be gone', 180_000);
  assert.deepEqual(await secretStore(), kept, 'only the other person\'s tokens are left');
  assert.equal((await w.db.query('SELECT 1 FROM bot_discord_apps b WHERE b.app_id = $1', [mine.appId])).rows.length, 0, 'no app row');
  assert.ok(!onDisk(token), 'the token is nowhere on disk');
  await until(() => !mine.connected, 'its connection to end', 60_000);
});
