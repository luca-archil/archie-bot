// The gateway with the real router and database, and fakes for the chat services.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { allowList, assertImplements, loadConfig, NotFromSurface, SURFACE_METHODS } from '@archie/core';
import { connect, migrateUp } from '@archie/db';
import { createGateway } from '@archie/gateway';
import { createRouter, MAX_QUEUED } from '@archie/gateway/router';
import { createSlack } from '@archie/slack';
import { createFakeSlack } from '@archie/slack/fake';
import { toolPress } from '../src/presses/tool.js';
import { asService, openTestDb } from '../../../packages/db/test/helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());
const id = () => String(BigInt(`0x${randomBytes(6).toString('hex')}`) + 10_000_000n);

/** A chat service that isn't Slack: its own paths, signature, answers and size of messages. */
function fakeDiscord() {
  const posted = [];
  const put = (how) => async (to, text) => { posted.push({ how, to, text }); return { channelId: to.channelId ?? `dm-${to.externalUserId}`, messageId: String(posted.length) }; };
  return assertImplements('Surface', {
    name: 'discord', posted, paths: ['/discord/interactions'],
    async receive({ headers, raw }) {
      if (headers['x-fake-signature'] !== 'ok') throw new NotFromSurface();
      const m = JSON.parse(raw);
      return m.ping ? { type: 1 } : m.ignore ? null : { surface: 'discord', workspaceId: '', ...m };
    },
    answer: (text, incoming) => (text ? { type: 4, data: text } : { type: incoming?.kind === 'press' ? 6 : 5 }),
    parts: (x) => [x], reply: put('reply'), post: put('post'), card: put('card'), whisper: put('whisper'), dm: put('dm'), edit: put('edit'),
  }, SURFACE_METHODS);
}

async function start(t, o = {}) {
  const fake = createFakeSlack();
  const discord = fakeDiscord();
  const surfaces = { slack: createSlack({ ...fake, fetch: fake.fetch }), discord };
  const logged = [];
  const route = createRouter({ db: asService(db, 'gateway'), surfaces, origin: 'https://archie.example.com', botsOn: true, allowed: () => true, toolsAllowed: () => true, ...o });
  const server = createGateway(loadConfig({}), { surfaces, route, log: (...x) => logged.push(JSON.stringify(x)) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const toDiscord = async (body, signature = 'ok') => {
    const res = await fetch(`${base}/discord/interactions`, { method: 'POST', headers: { 'x-fake-signature': signature }, body: JSON.stringify(body) });
    return [res.status, await res.json()];
  };
  const toSlack = async (r, path = 'interactions') => { const res = await fetch(`${base}/slack/${path}`, r); return [res.status, await res.json()]; };
  return { fake, discord, toDiscord, toSlack, logged };
}
/** Someone with an account and a finished bot. */
async function person(surface, externalUserId, workspaceId = surface === 'slack' ? 'T1' : '') {
  const { rows: [user] } = await db.query("INSERT INTO users (claude_signed_in, sandbox_id) VALUES (true, $1) RETURNING id", [`s-${id()}`]);
  await db.query('INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, $2, $3, $4)', [user.id, surface, workspaceId, externalUserId]);
  await db.query("INSERT INTO bots (user_id, name, job, ready_at) VALUES ($1, 'notes', 'be notes', now())", [user.id]);
  return user.id;
}
const count = async (table, where = 'true', params = []) => (await db.query(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`, params)).rows[0].n;
const until = async (ok) => { for (let i = 0; i < 300; i++) { if (await ok()) return; await new Promise((r) => { setTimeout(r, 10); }); } assert.fail('never happened'); };

test('every command there is runs with the rights the gateway has', async () => {
  const who = id();
  await person('discord', who);
  const route = createRouter({ db: asService(db, 'gateway'), surfaces: { discord: fakeDiscord() }, origin: 'https://archie.example.com', botsOn: true, allowed: () => true, toolsAllowed: () => true, watchAllowed: () => true });
  let n = 0;
  const say = async (text) => { const r = await route({ kind: 'command', dedupeKey: `d:${who}:all:${n += 1}`, surface: 'discord', workspaceId: '', externalUserId: who, text }); assert.ok(r?.answer, text); return r.answer; };
  const used = new Set();
  const all = async (...texts) => { for (const t of texts) { used.add(t.split(' ')[0]); answers[t] = await say(t); } };
  const answers = {};
  await all('list', 'connect', 'sign-in', 'new extra "be extra"', 'edit notes name Fox', 'settings', 'undo notes', 'behaviour', 'tools', 'memory', 'forget 12345678');
  assert.match(answers['undo notes'], /https:\/\/archie\.example\.com\/#undo=notes$/);
  assert.match(await say('undo nobody'), /^Which bot\? [^]*notes/);
  for (const [kind, add] of [['schedule', 'every 3h | look'], ['task', `${new Date(Date.now() + 86_400_000).toISOString()} | look`], ['watch', 'https://example.com/ | look']]) {
    await all(`${kind} list`, `${kind} add notes ${add}`);
    const trigger = /[\da-f-]{36}/.exec(answers[`${kind} add notes ${add}`])?.[0];
    assert.ok(trigger, answers[`${kind} add notes ${add}`]);
    await all(`${kind} list notes`, `${kind} pause ${trigger}`, `${kind} resume ${trigger}`, `${kind} delete ${trigger}`);
    for (const [did, said] of [['pause', 'paused'], ['resume', 'resumed'], ['delete', 'deleted']]) assert.match(answers[`${kind} ${did} ${trigger}`], new RegExp(`${said}\\.$`));
  }
  await all('alone notes', 'suggestions', 'suggestions on', 'suggestions off', 'stop notes', 'delete notes', 'delete notes yes', 'delete-account');
  assert.equal(answers['stop notes'], "notes isn't working on anything.");
  const { COMMANDS } = await import('../src/commands/index.js');
  assert.deepEqual([...used].sort(), COMMANDS.map((c) => c.name).sort(), 'a new command is added here');
});

test('/archie alone: says what it does and the risk first, and only its owner\'s own yes turns it on', async () => {
  const [who, other] = [id(), id()];
  await person('discord', who);
  await person('discord', other);
  const route = createRouter({ db: asService(db, 'gateway'), surfaces: { discord: fakeDiscord() }, origin: 'https://archie.example.com', botsOn: true, allowed: () => true });
  let n = 0;
  const say = async (text, from = who, key = n += 1) => (await route({ kind: 'command', dedupeKey: `d:${from}:alone:${key}`, surface: 'discord', workspaceId: '', externalUserId: from, text })).answer;
  const on = () => count('bot_alone');
  const before = await on();
  assert.match(await say('alone'), /^Which bot\? notes/);
  assert.match(await say('alone notes'), /^notes asks you before it uses your tools/);
  const warned = await say('alone @Notes on');
  for (const said of [/without asking you first/, /Stop and Send now/, /goes by itself after about a minute/, /The risk:/, /publishing an announcement/, /a Slack message that only one person sees/, /still waits for your Allow for what can't be undone/, /Gmail/, /\/archie alone notes on yes$/]) assert.match(warned, said);
  for (const odd of ['alone notes yes', 'alone notes on please', 'alone notes on yes please', 'alone notes off now', 'alone nobody on yes']) assert.match(await say(odd), /Use: \/archie alone/, odd);
  assert.equal(await on(), before, 'nothing was turned on yet');
  assert.match(await say('alone notes on yes', who, 'yes'), /^notes works on its own now/);
  assert.equal(await on(), before + 1);
  assert.match(await say('alone notes'), /^It works on its own[^]*off$/);
  assert.match(await say('alone notes', other), /^notes asks you/, 'their own bot of that name');
  await say('alone notes off', other);
  assert.equal(await on(), before + 1);
  assert.match(await say('alone notes off'), /^notes asks you first again/);
  assert.equal(await on(), before);
  assert.match(await say('alone notes on yes', who, 'yes'), /^notes works on its own now/, 'the same delivery, come again');
  assert.equal(await on(), before, 'doesn\'t turn it back on');
});

test('/archie suggestions: says what it does and costs, and turns it on and off for who typed it', async () => {
  const [who, other] = [id(), id()];
  const mine = await person('discord', who);
  await person('discord', other);
  const route = createRouter({ db: asService(db, 'gateway'), surfaces: { discord: fakeDiscord() }, origin: 'https://archie.example.com', botsOn: true, allowed: () => true });
  let n = 0;
  const say = async (text) => (await route({ kind: 'command', dedupeKey: `d:${who}:suggestions:${n += 1}`, surface: 'discord', workspaceId: '', externalUserId: who, text })).answer;
  const on = async () => (await db.query('SELECT user_id FROM suggestions WHERE enabled AND user_id = ANY(SELECT user_id FROM identities WHERE external_user_id = ANY($1))', [[who, other]])).rows.map((r) => r.user_id);
  for (const text of [/nothing is added without your Yes/, /direct messages in Slack or Discord or on your page/, /Text you pasted/, /one short request from your Claude plan, at most once a day/, /at least 3 days/, /suggestions off/]) assert.match(await say('suggestions'), text);
  for (const odd of ['suggestions yes', 'suggestions on notes', 'suggestions o']) assert.match(await say(odd), /^Use: \/archie suggestions/, odd);
  assert.deepEqual(await on(), [], 'asking turns nothing on');
  assert.match(await say('suggestions ON'), /^Suggestions are on\.[^]*Claude plan[^]*suggestions off$/);
  assert.deepEqual(await on(), [mine], 'theirs only');
  assert.match(await say('suggestions off'), /^Suggestions are off/);
  assert.deepEqual(await on(), []);
});

test('a second chat service works with no change to the gateway or the router', async (t) => {
  const w = await start(t);
  const who = id();
  const user = await person('discord', who);
  assert.deepEqual(await w.toDiscord({ ping: true }), [200, { type: 1 }]);
  assert.deepEqual(await w.toDiscord({ ignore: true }), [200, { type: 5 }]);
  assert.deepEqual(await w.toDiscord({ ping: true }, 'bad'), [401, { ok: false, error: 'not from discord' }]);
  const m = { kind: 'message', dedupeKey: `d:${who}:1`, externalUserId: who, channelId: 'c', threadId: 't', private: true, text: 'hello' };
  await Promise.all([w.toDiscord(m), w.toDiscord(m)]);
  const { rows } = await db.query('SELECT event, reply_to FROM runs WHERE user_id = $1', [user]);
  assert.deepEqual(rows, [{ event: { kind: 'message', text: 'hello' }, reply_to: { surface: 'discord', workspaceId: '', channelId: 'c', threadId: 't', externalUserId: who, private: true } }]);
  assert.deepEqual(await w.toDiscord({ kind: 'command', dedupeKey: `d:${who}:2`, externalUserId: who, text: 'list' }), [200, { type: 4, data: 'notes: be notes' }]);
});

test('commands: a new one is a line in a list; it gets the person, their bots and the id of the request', async (t) => {
  const got = [];
  const extra = { name: 'remind', aliases: ['reminder'], help: '/archie remind <when>', run: async (o) => { got.push(o); return { answer: `ok ${o.args}` }; } };
  const w = await start(t, { commands: [extra] });
  const who = id();
  const user = await person('discord', who);
  const command = async (n, text) => (await w.toDiscord({ kind: 'command', dedupeKey: `d:${who}:${n}`, externalUserId: who, text }))[1].data;
  assert.equal(await command(1, 'reminder at 9 "x"'), 'ok at 9 "x"');
  assert.equal(await command(1, 'reminder at 9 "x"'), 'ok at 9 "x"');
  assert.equal(got.length, 1, 'one that comes again gets the answer there is');
  assert.deepEqual([got[0].user.id, got[0].bots.map((b) => b.name), got[0].requestId], [user, ['notes'], `d:${who}:1`]);
  assert.match(await command(2, ''), /\/archie remind <when>/);
});

test('/archie connect gives a private link to the page, where the key is typed', async (t) => {
  const w = await start(t);
  const who = id();
  await person('discord', who);
  const connect = async (n) => (await w.toDiscord({ kind: 'command', dedupeKey: `d:${who}:${n}`, externalUserId: who, text: 'connect' }))[1].data;
  const first = await connect(1);
  assert.match(first, /^Connect a tool .*\nhttps:\/\/archie\.example\.com\/#connect=/);
  assert.equal(await count('surface_events', "dedupe_key = $1 AND answer LIKE '%#connect=%'", [`d:${who}:1`]), 0, 'the link is not kept');
});

test('a bot the person picked where they wrote gets the message as it is: no name is looked for in it', async () => {
  const user = await person('discord', id());
  await db.query("INSERT INTO identities (user_id, surface, external_user_id) VALUES ($1, 'web', $1::uuid::text)", [user]);
  const { rows: [other] } = await db.query("INSERT INTO bots (user_id, name, job, ready_at) VALUES ($1, 'chef', 'cook', now()) RETURNING id", [user]);
  const { rows: [unready] } = await db.query("INSERT INTO bots (user_id, name, job) VALUES ($1, 'late', 'be late') RETURNING id", [user]);
  const told = [];
  const web = { ...fakeDiscord(), name: 'web', reply: async (to, text) => { told.push(text); } };
  const route = createRouter({ db: asService(db, 'gateway'), surfaces: { web }, origin: 'https://archie.example.com', botsOn: true, allowed: () => true, toolsAllowed: () => true });
  const say = async (n, bot, text) => { const r = await route({ kind: 'message', dedupeKey: `web:${user}:${n}`, surface: 'web', workspaceId: '', externalUserId: user, channelId: user, threadId: bot, private: true, bot, text }); await r?.later?.({}); };
  await say(1, other.id, 'notes: what did we eat?');
  assert.deepEqual((await db.query('SELECT bot_id, event FROM runs WHERE user_id = $1', [user])).rows, [{ bot_id: other.id, event: { kind: 'message', text: 'notes: what did we eat?' } }]);
  await say(2, unready.id, 'notes: hello');
  const stranger = await person('discord', id());
  const { rows: [theirs] } = await db.query('SELECT id FROM bots WHERE user_id = $1', [stranger]);
  await say(3, theirs.id, 'hello');
  assert.equal(await count('runs', 'user_id = ANY($1)', [[user, stranger]]), 1, 'neither one that is not ready nor somebody else\'s');
  assert.equal(told.length, 2);
  for (const text of told) assert.match(text, /isn't ready yet/);
});

test('on its own page archie says where to do it instead of making a link', async () => {
  const links = await count('connect_links');
  const user = await person('discord', id());
  await db.query("INSERT INTO identities (user_id, surface, external_user_id) VALUES ($1, 'web', $1::uuid::text)", [user]);
  const told = [];
  const web = { ...fakeDiscord(), name: 'web', reply: async (to, text) => { told.push(text); } };
  const route = createRouter({ db: asService(db, 'gateway'), surfaces: { web }, origin: 'https://archie.example.com', botsOn: true, allowed: () => true, toolsAllowed: () => true });
  let n = 0;
  const m = (kind, text) => ({ kind, dedupeKey: `web:${user}:${n += 1}`, surface: 'web', workspaceId: '', externalUserId: user, text, channelId: user, threadId: user, private: true });
  for (const text of ['connect', 'sign-in', 'delete-account']) assert.equal((await route(m('command', text))).answer, "You do that on archie's page: https://archie.example.com", text);
  assert.match((await route(m('command', 'list'))).answer, /notes/);
  await route(m('message', 'hello'));
  assert.equal(await count('runs', 'user_id = $1', [user]), 1, 'a bot answers there');
  await db.query('UPDATE users SET claude_signed_in = false WHERE id = $1', [user]);
  await (await route(m('message', 'hello again'))).later();
  assert.deepEqual(told, ["Your bots need something from you first. Open archie's page: https://archie.example.com"]);
  const form = { handles: () => true, connects: true, submit: async () => ({ answer: 'Next.' }), link: async () => ({ label: 'Connect it', tool: { name: 'x', was: '', bot: 'b' } }) };
  const formed = createRouter({ db: asService(db, 'gateway'), surfaces: { web }, origin: 'https://archie.example.com', botsOn: true, allowed: () => true, toolsAllowed: () => true, forms: [form] });
  const sent = await formed({ ...m('form'), form: 'x', values: {} });
  assert.deepEqual([sent.answer, sent.link], ['Next.', { label: 'Connect it', url: 'https://archie.example.com' }], 'the button under a form too');
  assert.equal(await count('connect_links'), links);
  const closed = createRouter({ db: asService(db, 'gateway'), surfaces: { web }, origin: 'https://archie.example.com', botsOn: true });
  assert.equal((await closed(m('command', 'list'))).answer, 'Here archie only answers its owner.', 'nobody can be added there');
});

test('in a one-to-one direct message on Discord, connect and sign-in can be typed, and the link comes back there only', async (t) => {
  const w = await start(t);
  const who = id();
  const user = await person('discord', who);
  const say = async (n, text, extra = {}) => {
    const before = w.discord.posted.length;
    const [status] = await w.toDiscord({ kind: 'message', dedupeKey: `d:${who}:dm${n}`, externalUserId: who, channelId: 'dm1', threadId: 'dm1', private: true, text, ...extra });
    assert.equal(status, 200);
    for (let i = 0; i < 50 && w.discord.posted.length === before; i++) await new Promise((r) => setTimeout(r, 20));
    return w.discord.posted.slice(before);
  };
  const [connect] = await say(1, 'connect');
  assert.equal(connect.how, 'reply');
  assert.match(connect.text, /^Connect a tool .*\nhttps:\/\/archie\.example\.com\/#connect=/);
  assert.match((await say(2, '/archie sign-in'))[0].text, /^Open this private sign-in link.*\nhttps:\/\/archie\.example\.com\//);
  assert.match((await say(3, 'archie signin'))[0].text, /sign-in link/);
  assert.match((await say(4, '/archie connect'))[0].text, /#connect=/);
  assert.equal(await count('surface_events', "dedupe_key = $1 AND answer LIKE '%#connect=%'", [`d:${who}:dm1`]), 0, 'the link is not kept');
  // Other text, and anything not one-to-one, stays an ordinary message: no link, a run for the bot.
  assert.deepEqual(await say(5, 'connect the dots please', { private: false }), []);
  assert.deepEqual(await say(6, 'connect', { private: false }), []);
  assert.equal(await count('runs', 'user_id = $1', [user]), 2);
});

test('in a channel, a message that names no bot goes to the one they last used there within ten minutes, unless it is a reply or names another', async (t) => {
  const w = await start(t);
  const who = id();
  const user = await person('discord', who);
  await db.query("INSERT INTO bots (user_id, name, job, ready_at) VALUES ($1, 'ideas', 'be ideas', now())", [user]);
  const botOf = async (text) => (await db.query("SELECT b.name FROM runs r JOIN bots b ON b.id = r.bot_id WHERE r.user_id = $1 AND r.event->>'text' = $2", [user, text])).rows.map((r) => r.name);
  let n = 0;
  const say = async (text, extra = {}) => {
    n++;
    await w.toDiscord({ kind: 'message', dedupeKey: `d:${who}:ch${n}`, externalUserId: who, channelId: 'chan', threadId: `m${n}`, private: false, text, ...extra });
  };
  await say('ideas: first');
  assert.deepEqual(await botOf('first'), ['ideas']);
  await say('second');
  assert.deepEqual(await botOf('second'), ['ideas'], 'the same bot, no name needed');
  await say('third', { inReply: true });
  assert.deepEqual(await botOf('third'), [], 'a reply to some other message is not carried over');
  await say('notes: fourth');
  assert.deepEqual(await botOf('fourth'), ['notes'], 'a name always wins');
  await say('fifth');
  assert.deepEqual(await botOf('fifth'), ['notes'], 'and becomes the last one');
  await db.query("UPDATE runs SET created_at = created_at - interval '11 minutes' WHERE user_id = $1", [user]);
  await say('sixth');
  assert.deepEqual(await botOf('sixth'), [], 'after ten minutes it asks which');
  // A slow answer finishing does not change or renew the choice; a name that is still being set up is not "no name".
  await db.query("UPDATE threads SET updated_at = now() WHERE user_id = $1 AND bot_id = (SELECT id FROM bots WHERE user_id = $1 AND name = 'ideas')", [user]);
  await say('ninth');
  assert.deepEqual(await botOf('ninth'), [], 'a finished answer is not a message: the choice is still ten minutes old');
  await db.query("INSERT INTO bots (user_id, name, job) VALUES ($1, 'later', 'be later')", [user]);
  await say('notes: tenth');
  await say('later: eleventh');
  assert.deepEqual(await botOf('eleventh'), [], 'not sent to another bot');
  assert.ok(w.discord.posted.some((p) => /later isn't ready yet/.test(p.text)));
  // In a direct message the words are the words: "later this afternoon" is for not a missing "later" bot (it is asked which bot, as before).
  await w.toDiscord({ kind: 'message', dedupeKey: `d:${who}:dmx`, externalUserId: who, channelId: 'dmc', threadId: 'dmc', private: true, text: 'later this afternoon' });
  await new Promise((r) => { setTimeout(r, 200); });
  assert.ok(!w.discord.posted.some((p) => p.how === 'reply' && /^later isn't ready/.test(p.text) && p.to.channelId === 'dmc'));
  // Another channel and another person do not share it.
  await say('ideas: seventh');
  await w.toDiscord({ kind: 'message', dedupeKey: `d:${who}:other`, externalUserId: who, channelId: 'chan2', threadId: 'x1', private: false, text: 'eighth' });
  assert.deepEqual(await botOf('eighth'), []);
});

test('a press reaches its handler once even when sent twice, and an unsigned one is refused', async (t) => {
  const got = [];
  const keep = { name: 'keep', handles: (a) => a.startsWith('keep:'), run: async (o) => { got.push(o); return 'Kept.'; } };
  const w = await start(t, { presses: [keep] });
  const who = `U${id()}`;
  const user = await person('slack', who);
  const card = { channel: `D${who}`, ts: '1.1', thread: null, text: 'Keep?', edits: [], blocks: [{}] };
  w.fake.messages.push(card);
  const press = w.fake.press(who, 'keep:1', card);
  assert.deepEqual(await Promise.all([w.toSlack(press), w.toSlack(press)]), [[200, {}], [200, {}]]);
  assert.deepEqual(await w.toSlack(press), [200, {}]);
  await until(() => card.text === 'Kept.');
  assert.deepEqual([got.length, got[0].user.id, got[0].action, card.edits, card.blocks], [1, user, 'keep:1', ['Kept.'], []]);
  assert.equal((await w.toSlack({ ...press, headers: { 'content-type': press.headers['content-type'] } }))[0], 401);
  assert.equal((await w.toSlack(createFakeSlack().press(who, 'keep:1', card)))[0], 401);
  assert.deepEqual(await w.toSlack(w.fake.press(who, 'other:1', card)), [200, {}], 'a button nobody knows does nothing');
  assert.deepEqual(await w.toSlack(w.fake.press(`U${id()}`, 'keep:1', card)), [200, {}], 'nor does someone without an account');
  assert.equal(got.length, 1);
});

test('someone who isn\'t on the list gets no bot, no run and no link, and their presses do nothing; with no list that is everyone', async (t) => {
  const pressed = [];
  const presses = [{ name: 'any', handles: () => true, run: async () => { pressed.push(1); return null; } }];
  const who = `U${id()}`;
  const user = await person('slack', who); // has an account, so only the list stands in the way
  for (const [why, allowed] of [['others listed', allowList(['slack:UOTHER', `discord:${who.slice(1)}`])], ['empty list', allowList([])], ['nothing said', undefined]]) {
    const w = await start(t, { allowed, presses });
    const before = [await count('users'), await count('connect_links')];
    const invited = new RegExp(`only for people who were invited.*slack:${who}`);
    assert.match((await w.toSlack(w.fake.command(who, 'new extra "be extra"'), 'commands'))[1].text, invited, why);
    assert.match((await w.toSlack(w.fake.command(who, 'list'), 'commands'))[1].text, invited, why);
    await w.toSlack(w.fake.dmFrom(who, 'hello'), 'events');
    await w.toSlack(w.fake.mention(who, 'hello'), 'events');
    await until(() => w.fake.messages.length === 2);
    for (const m of w.fake.messages) assert.match(m.text, invited, why);
    assert.equal(w.fake.messages.find((m) => m.channel === 'C1').only, who, 'in a channel only they see it');
    await w.toSlack(w.fake.press(who, 'x', { channel: 'C1', ts: '1.1' }));
    assert.deepEqual([await count('runs', 'user_id = $1', [user]), await count('chores', 'user_id = $1', [user]), pressed.length], [0, 0, 0], why);
    assert.deepEqual([await count('users'), await count('connect_links')], before, why);
  }
  const w = await start(t, { allowed: allowList([`slack:${who}`]), presses });
  await w.toSlack(w.fake.dmFrom(who, 'hello'), 'events');
  await w.toSlack(w.fake.press(who, 'x', { channel: 'C1', ts: '1.1' }));
  await until(() => pressed.length === 1);
  assert.equal(await count('runs', 'user_id = $1', [user]), 1, 'control: listed');
});

test('a command sent again after its person was taken off the list gets neither the old answer nor a link', async (t) => {
  const who = id();
  const user = await person('discord', who);
  const stranger = id(); // no account: was answered with a link
  const list = { kind: 'command', dedupeKey: `d:${who}:list`, externalUserId: who, text: 'list' };
  const make = { ...list, dedupeKey: `d:${who}:new`, text: 'new extra "be extra"' };
  const hello = { ...list, dedupeKey: `d:${stranger}:list`, externalUserId: stranger };
  const open = await start(t);
  const said = async (w, m) => (await w.toDiscord(m))[1].data;
  const first = [await said(open, list), await said(open, make), await said(open, hello)];
  assert.equal(first[0], 'notes: be notes');
  assert.match(first[2], /https:/);
  const before = await count('connect_links');
  const removed = await start(t, { allowed: allowList([]) });
  for (const m of [list, make, hello]) assert.match(await said(removed, m), /only for people who were invited/);
  const closed = await start(t, { allowed: allowList([]), botsOn: false });
  for (const m of [list, make, hello]) assert.match(await said(closed, m), /isn't open yet/);
  assert.deepEqual([await count('connect_links'), await count('chores', 'user_id = $1', [user])], [before, 1]);
  assert.deepEqual([await said(open, list), await said(open, make)], first.slice(0, 2), 'control: still on the list, the same answers');
  assert.equal(await count('chores', 'user_id = $1', [user]), 1);
});

test('without an Archil key archie says it isn\'t open yet', async (t) => {
  const env = { ARCHIL_REGION: 'r', ARCHIE_SANDBOX_IMAGE_ID: 'i', ARCHIE_GATE_PASSED_IMAGE_ID: 'i' };
  const who = `U${id()}`;
  await person('slack', who);
  const closed = await start(t, { botsOn: loadConfig(env).archil.ready });
  assert.match((await closed.toSlack(closed.fake.command(who, 'list'), 'commands'))[1].text, /isn't open yet/);
  const open = await start(t, { botsOn: loadConfig({ ...env, ARCHIL_API_KEY: 'fake' }).archil.ready });
  assert.equal((await open.toSlack(open.fake.command(who, 'list'), 'commands'))[1].text, 'notes: be notes');
});

test('watch commands respect the separate rollout allowlist before contacting the database', async () => {
  const config = loadConfig({ ARCHIE_ALLOWED_PEOPLE: 'slack:U123' });
  const route = createRouter({
    db: { query() { assert.fail('a disabled watch must not write or look up an account'); } },
    botsOn: true,
    allowed: allowList(config.allowed),
    watchAllowed: allowList(config.watchPeople ?? config.allowed),
  });
  assert.equal((await route({
    kind: 'command', surface: 'slack', externalUserId: 'U123', text: 'watch list',
  })).answer, "Watches aren't open yet.");
  assert.deepEqual(loadConfig({ ARCHIE_WATCH_PEOPLE: 'slack:U123' }).watchPeople, ['slack:U123']);
  assert.equal(loadConfig({ ARCHIE_WATCH_PEOPLE: 'all' }).watchPeople, null);
});

test('connecting tools is open only to those listed for it, and cannot be opened to all', async () => {
  const config = loadConfig({ ARCHIE_ALLOWED_PEOPLE: 'slack:U123' });
  const ask = (toolsAllowed) => createRouter({
    db: { query() { assert.fail('refused before any lookup'); } }, botsOn: true, allowed: allowList(config.allowed), toolsAllowed,
  })({ kind: 'command', surface: 'slack', externalUserId: 'U123', text: 'connect' });
  const no = "Connecting your own tools isn't open yet.";
  assert.deepEqual([(await ask(allowList(config.toolsPeople))).answer, (await ask(undefined)).answer], [no, no]);
  assert.deepEqual(loadConfig({ ARCHIE_TOOLS_PEOPLE: 'slack:U123' }).toolsPeople, ['slack:U123']);
  assert.throws(() => loadConfig({ ARCHIE_TOOLS_PEOPLE: 'all' }), /ARCHIE_TOOLS_PEOPLE/);
});

test('a two-day-old Slack event is still deduplicated after pruning', async (t) => {
  const w = await start(t);
  const who = `U${id()}`;
  const user = await person('slack', who);
  const eventId = `Ev${id()}`;
  const staleId = `slack:event:Ev${id()}`;
  const otherId = `discord:event:${id()}`;
  await db.query(`INSERT INTO surface_events (user_id, dedupe_key, created_at)
    VALUES ($1, $2, now() - interval '2 days'), ($1, $3, now() - interval '4 days'),
      ($1, $4, now() - interval '2 days')`, [user, `slack:event:${eventId}`, staleId, otherId]);

  await w.toSlack(w.fake.command(who, 'list'), 'commands');
  const event = w.fake.event({ type: 'message', channel_type: 'im', channel: `D${who}`, user: who, text: 'hello' }, { event_id: eventId });
  assert.equal((await w.toSlack(event, 'events'))[0], 200);
  assert.equal(await count('runs', 'user_id = $1', [user]), 0);
  assert.equal(await count('surface_events', 'dedupe_key = ANY($1)', [[staleId, otherId]]), 0);
});

test('a bot\'s own Discord app: no name needed, answers come back through it, and others get nothing in a server', async () => {
  const via = 'discord:777000000000000001';
  const said = [];
  const own = { whisper: async (to, text) => said.push(['whisper', text]), reply: async (to, text) => said.push(['reply', text]), dm: async (to, text) => said.push(['dm', text]) };
  const route = createRouter({ db: asService(db, 'gateway'), surfaces: { discord: own, [via]: own }, origin: 'https://archie.example.com', botsOn: true, allowed: () => true, toolsAllowed: () => true });
  const who = id();
  const user = await person('discord', who);
  const [{ id: other }] = (await db.query("INSERT INTO bots (user_id, name, job, ready_at) VALUES ($1, 'second', 'be second', now()) RETURNING id", [user])).rows;
  const msg = (extra) => ({ kind: 'message', dedupeKey: `${via}:message:${id()}`, surface: 'discord', workspaceId: '', externalUserId: who, channelId: 'c', threadId: 't', private: true, text: 'hello there', botId: other, via, ...extra });
  const { later } = await route(msg());
  await later?.();
  const { rows } = await db.query('SELECT bot_id, event, reply_to FROM runs WHERE user_id = $1', [user]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].bot_id, other, 'its own bot, though there are two and no name was written');
  assert.equal(rows[0].event.text, 'hello there');
  assert.equal(rows[0].reply_to.via, via);

  const stranger = id();
  await person('discord', stranger);
  assert.deepEqual(await route(msg({ externalUserId: stranger, private: false })), {}, 'in a server: nothing');
  const dm = await route(msg({ externalUserId: stranger }));
  assert.deepEqual(dm, {}, 'in a direct message too: nothing');
  assert.deepEqual(said, []);
  assert.equal(await count('runs', 'bot_id = $1', [other]), 1);
});

test('a conversation belongs to one installation: the shared app, an own app and each generation of it never share a thread', async (t) => {
  const w = await start(t);
  const who = id();
  const user = await person('discord', who);
  const { rows: [bot] } = await db.query('SELECT id FROM bots WHERE user_id = $1', [user]);
  const base = { kind: 'message', externalUserId: who, channelId: 'c', threadId: 't', private: true, text: 'hello' };
  await w.toDiscord({ ...base, dedupeKey: `d:${who}:a` }); // the shared app
  await w.toDiscord({ ...base, dedupeKey: `d:${who}:b`, via: 'discord:888', botId: bot.id, gen: 1, userId: user });
  await w.toDiscord({ ...base, dedupeKey: `d:${who}:c`, via: 'discord:888', botId: bot.id, gen: 2, userId: user });
  const { rows } = await db.query("SELECT workspace_id FROM threads WHERE user_id = $1 AND surface = 'discord' ORDER BY workspace_id", [user]);
  assert.deepEqual(rows.map((r) => r.workspace_id), ['', 'discord:888#1', 'discord:888#2']);
});

test('a bot\'s own Discord app in a server: its owner starts a run there without a name, each conversation is its own, and the last bot spoken to in the channel plays no part', async (t) => {
  const w = await start(t);
  const who = id();
  const user = await person('discord', who);
  const { rows: [first] } = await db.query('SELECT id FROM bots WHERE user_id = $1', [user]);
  const { rows: [second] } = await db.query("INSERT INTO bots (user_id, name, job, ready_at) VALUES ($1, 'second', 'be second', now()) RETURNING id", [user]);
  const base = { kind: 'message', externalUserId: who, channelId: 'c', private: false };
  const own = { via: 'discord:889', botId: second.id, gen: 1, userId: user };
  await w.toDiscord({ ...base, dedupeKey: `d:${who}:a`, threadId: 'm1', text: 'notes hello' }); // the shared app, by name
  await w.toDiscord({ ...base, ...own, dedupeKey: `d:${who}:b`, threadId: 'm2', text: 'notes are what I need', react: { channelId: 'c', messageId: 'm2' } });
  await w.toDiscord({ ...base, ...own, dedupeKey: `d:${who}:c`, threadId: 'm3', text: 'and more' });
  await w.toDiscord({ ...base, dedupeKey: `d:${who}:d`, threadId: 'm4', text: 'who are you' }); // the shared app: still the one it was talking to
  const { rows } = await db.query("SELECT bot_id, event->>'text' AS text, reply_to->>'via' AS via, reply_to->>'threadId' AS thread, reply_to->'react'->>'messageId' AS react FROM runs WHERE user_id = $1 ORDER BY created_at, id", [user]);
  assert.deepEqual(rows.map((r) => [r.bot_id, r.text, r.via, r.thread, r.react]), [
    [first.id, 'hello', null, 'm1', null],
    [second.id, 'notes are what I need', 'discord:889', 'm2', 'm2'], // its words are not taken for a bot's name
    [second.id, 'and more', 'discord:889', 'm3', null],
    [first.id, 'who are you', null, 'm4', null],
  ]);
  const { rows: threads } = await db.query("SELECT workspace_id, thread_id FROM threads WHERE user_id = $1 AND channel_id = 'c' ORDER BY thread_id", [user]);
  assert.deepEqual(threads.map((r) => [r.workspace_id, r.thread_id]), [['', 'm1'], ['discord:889#1', 'm2'], ['discord:889#1', 'm3'], ['', 'm4']]);
});

/** A tool call waiting for its owner, with its card already sent to `ref` on `surface`. */
async function waiting(userId, surface, ref, actor) {
  const { rows: [bot] } = await db.query('SELECT id FROM bots WHERE user_id = $1', [userId]);
  const { rows: [run] } = await db.query("INSERT INTO runs (user_id, bot_id, trigger_kind, status) VALUES ($1, $2, 'message', 'queued') RETURNING id", [userId, bot.id]);
  const { rows: [c] } = await db.query("INSERT INTO connections (user_id, provider, secret_ref) VALUES ($1, $2, 'x') RETURNING id", [userId, `p${id()}`]);
  const { rows: [a] } = await db.query(`INSERT INTO tool_approvals (user_id, bot_id, run_id, connection_id, tool, args_json, digest, expires_at, card_surface, card_workspace, card_actor, card_ref)
    VALUES ($1, $2, $3, $4, 'write', '{}', 'd', now() + interval '5 minutes', $5, $6, $7, $8) RETURNING id`, [userId, bot.id, run.id, c.id, surface, surface === 'slack' ? 'T1' : '', actor, JSON.stringify(ref)]);
  await db.query(`INSERT INTO owner_dms (user_id, surface, workspace_id, external_user_id, channel_id, app) SELECT user_id, surface, workspace_id, external_user_id, $3, '' FROM identities WHERE user_id = $1 AND surface = $2 AND external_user_id = $4
    ON CONFLICT (user_id, surface, workspace_id) DO UPDATE SET channel_id = excluded.channel_id, external_user_id = excluded.external_user_id`, [userId, surface, ref.channelId, actor]);
  await db.query('UPDATE tool_approvals SET card_dm = (SELECT verif FROM owner_dms WHERE user_id = $2 AND surface = $3) WHERE id = $1', [a.id, userId, surface]);
  return a.id;
}
const status = async (aid) => (await db.query('SELECT status FROM tool_approvals WHERE id = $1', [aid])).rows[0].status;

test('Stop on a call that was let through already says so, and not that it was allowed; in time, it stops it', async () => {
  const who = id();
  const user = await person('discord', who);
  const ref = { channelId: `dm-${who}`, messageId: '7' };
  const at = { db, user: { id: user }, surface: 'discord', workspaceId: '', actor: who, message: ref };
  for (const [now, press, says] of [['pending', 'no', /^Declined|Nothing was sent/], ['approved', 'no', /^Too late to stop it/], ['approved', 'ok', /^Allowed/]]) {
    const aid = await waiting(user, 'discord', ref, who);
    await db.query('UPDATE tool_approvals SET status = $2 WHERE id = $1', [aid, now]);
    assert.match(await toolPress.run({ ...at, action: `tool:${press}:${aid}` }), says, `${press} on ${now}`);
    assert.equal(await status(aid), now === 'pending' ? 'declined' : 'approved');
  }
});

test('Allow once on a tool card: only the owner, on that card, on that service; once (Slack and Discord)', async (t) => {
  const w = await start(t, { presses: [toolPress] });
  // Slack
  const who = `U${id()}`;
  const user = await person('slack', who);
  const card = { channel: `D${who}`, ts: '2.2', thread: null, text: 'Allow?', edits: [], blocks: [{}] };
  w.fake.messages.push(card);
  const aid = await waiting(user, 'slack', { channelId: card.channel, messageId: card.ts }, who);
  const other = `U${id()}`;
  await person('slack', other);
  await w.toSlack(w.fake.press(other, `tool:ok:${aid}`, card));
  await new Promise((r) => { setTimeout(r, 100); });
  assert.equal(await status(aid), 'pending', 'someone else pressing the owner\'s card changes nothing');
  const elsewhere = { ...card, ts: '9.9' };
  w.fake.messages.push(elsewhere);
  await w.toSlack(w.fake.press(who, `tool:ok:${aid}`, elsewhere));
  await new Promise((r) => { setTimeout(r, 100); });
  assert.equal(await status(aid), 'pending', 'the owner pressing a copy of the card changes nothing');
  await w.toSlack(w.fake.press(who, `tool:ok:${aid}`, card));
  await until(async () => await status(aid) === 'approved');
  await w.toSlack(w.fake.press(who, `tool:no:${aid}`, card));
  await new Promise((r) => { setTimeout(r, 100); });
  assert.equal(await status(aid), 'approved', 'a later press does not change it');
  // Discord: the same card, pressed as Slack
  const dwho = id();
  const duser = await person('discord', dwho);
  const did = await waiting(duser, 'discord', { channelId: `dm-${dwho}`, messageId: '7' }, dwho);
  const press = (action, message) => ({ kind: 'press', dedupeKey: `d:${id()}`, externalUserId: dwho, action, message });
  await w.toDiscord(press(`tool:ok:${did}`, { channelId: `dm-${dwho}`, messageId: '8' }));
  await new Promise((r) => { setTimeout(r, 100); });
  assert.equal(await status(did), 'pending', 'not that message');
  await w.toDiscord(press(`tool:no:${did}`, { channelId: `dm-${dwho}`, messageId: '7' }));
  await until(async () => await status(did) === 'declined');
  // A Slack card id pressed on Discord, or the other way, does nothing
  const sid = await waiting(user, 'slack', { channelId: 'DX', messageId: '1' }, who);
  await w.toDiscord({ kind: 'press', dedupeKey: `d:${id()}`, externalUserId: dwho, action: `tool:ok:${sid}`, message: { channelId: 'DX', messageId: '1' } });
  await new Promise((r) => { setTimeout(r, 100); });
  assert.equal(await status(sid), 'pending');
});

test('the owner\'s one-to-one DM is remembered as where approval cards may go; a channel, a group DM or a stranger leave nothing', async (t) => {
  const w = await start(t, { presses: [toolPress] });
  const who = `U${id()}`;
  const user = await person('slack', who);
  const rowsOf = async () => (await db.query('SELECT surface, workspace_id, external_user_id, channel_id FROM owner_dms WHERE user_id = $1', [user])).rows;
  await w.toSlack(w.fake.mention(who, 'hello'), 'events');
  await w.toSlack(w.fake.event({ type: 'message', channel_type: 'mpim', channel: 'G1', user: who, text: 'hello' }), 'events');
  await w.toSlack(w.fake.event({ type: 'message', channel_type: 'channel', channel: 'C1', user: who, text: 'hello' }), 'events');
  await new Promise((r) => { setTimeout(r, 150); });
  assert.deepEqual(await rowsOf(), [], 'a channel or a group DM is no place for an approval card');
  const stranger = `U${id()}`;
  await w.toSlack(w.fake.dmFrom(stranger, 'hello'), 'events');
  await new Promise((r) => { setTimeout(r, 150); });
  assert.equal((await db.query('SELECT count(*)::int AS n FROM owner_dms WHERE external_user_id = $1', [stranger])).rows[0].n, 0, 'someone not linked leaves nothing');
  await w.toSlack(w.fake.dmFrom(who, 'hello'), 'events');
  await until(async () => (await rowsOf()).length === 1);
  assert.deepEqual(await rowsOf(), [{ surface: 'slack', workspace_id: 'T1', external_user_id: who, channel_id: `D${who}` }]);
});

test('concurrent messages compete for one remaining queue slot without leaving a thread for the refusal', async () => {
  const who = id();
  const user = await person('discord', who);
  await db.query(`INSERT INTO runs (user_id, bot_id, trigger_kind, event)
    SELECT user_id, id, 'message', '{}'::jsonb FROM bots CROSS JOIN generate_series(1, $2::int) WHERE user_id = $1`,
  [user, MAX_QUEUED - 1]);
  const surface = fakeDiscord();
  const route = createRouter({ db: asService(db, 'gateway'), surfaces: { discord: surface }, botsOn: true, allowed: () => true });
  const message = (n) => ({
    kind: 'message', surface: 'discord', workspaceId: '', externalUserId: who, channelId: 'c',
    threadId: `t${n}`, dedupeKey: `d:${who}:${n}`, private: false, text: 'hello',
  });
  // Both gateway operations run together. With native PostgreSQL each transaction uses its own connection.
  const results = await Promise.all([route(message(1)), route(message(2))]);
  const refused = results.filter((result) => result.later);
  assert.equal(refused.length, 1);
  await refused[0].later();
  assert.match(surface.posted[0].text, /a lot waiting/);
  assert.equal(await count('runs', "user_id = $1 AND status = 'queued'", [user]), MAX_QUEUED);
  assert.equal(await count('surface_events', 'user_id = $1', [user]), 2);
  assert.equal(await count('threads', 'user_id = $1', [user]), 1);
  assert.deepEqual(await route(message(1)), {});
  assert.deepEqual(await route(message(2)), {});
});

test('a message with only a file starts a run, which has what it is called and nothing of what is in it', async (t) => {
  const w = await start(t);
  const who = id();
  const user = await person('discord', who);
  const m = { kind: 'message', dedupeKey: `d:${who}:1`, externalUserId: who, channelId: 'c', threadId: 't', private: true, text: '' };
  const files = [{ id: '1', name: 'cat.png', type: 'image/png', size: 3 }];
  await w.toDiscord({ ...m, files });
  await w.toDiscord({ ...m, dedupeKey: `d:${who}:2` });
  const { rows } = await db.query('SELECT event FROM runs WHERE user_id = $1', [user]);
  assert.deepEqual(rows, [{ event: { kind: 'message', text: '', files } }], 'and with nothing at all there is none');
});

test('while their bots are paused a message is answered with that and starts nothing; commands go on', async () => {
  const who = id();
  const user = await person('discord', who);
  const page = 'https://archie.example.com';
  const discord = fakeDiscord();
  const route = createRouter({ db: asService(db, 'gateway'), surfaces: { discord }, origin: page, botsOn: true, allowed: () => true, toolsAllowed: () => true });
  let n = 0;
  const say = async (text, kind = 'message') => { n += 1; const r = await route({ kind, dedupeKey: `d:${who}:p${n}`, surface: 'discord', workspaceId: '', externalUserId: who, channelId: 'c', threadId: 't', private: true, text }); await r?.later?.({}); return r; };
  const runs = () => count('runs', 'user_id = $1', [user]);
  await db.query('UPDATE users SET paused_at = now() WHERE id = $1', [user]);
  await say('notes: hello');
  assert.equal(discord.posted.length, 1);
  assert.match(discord.posted[0].text, /Your bots are paused/);
  assert.ok(discord.posted[0].text.includes(page), 'and where to turn them back on');
  assert.equal(await runs(), 0);
  assert.doesNotMatch((await say('list', 'command')).answer, /paused/);
  await db.query('UPDATE users SET paused_at = NULL WHERE id = $1', [user]);
  await say('notes: hello');
  assert.equal(await runs(), 1);
});

test('a message that comes in just as their bots are being paused starts nothing', { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  const who = id();
  const user = await person('discord', who);
  const discord = fakeDiscord();
  const route = createRouter({ db: asService(db, 'gateway'), surfaces: { discord }, origin: 'https://archie.example.com', botsOn: true, allowed: () => true, toolsAllowed: () => true });
  const other = await connect(process.env.TEST_DATABASE_URL);
  t.after(() => other.close());
  await other.exec(`SET search_path TO ${db.schema}`);
  await other.exec('BEGIN');
  await other.query('UPDATE users SET paused_at = now() WHERE id = $1', [user]);
  const said = route({ kind: 'message', dedupeKey: `d:${who}:1`, surface: 'discord', workspaceId: '', externalUserId: who, channelId: 'c', threadId: 't', private: true, text: 'notes: hello' });
  try { await until(async () => (await other.query('SELECT 1 FROM pg_locks WHERE NOT granted')).rows.length > 0); } finally { await other.exec('COMMIT'); }
  await (await said).later({});
  assert.match(discord.posted[0].text, /Your bots are paused/);
  assert.equal(await count('runs', 'user_id = $1', [user]), 0);
});
