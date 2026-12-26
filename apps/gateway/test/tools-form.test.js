// The form with a bot's tools, from the command to the job, through the real gateway, router and adapters, with the rights the gateway has.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { migrateUp } from '@archie/db';
import { createDiscord } from '@archie/discord';
import { createFakeDiscord } from '@archie/discord/fake';
import { createGateway } from '@archie/gateway';
import { createRouter } from '@archie/gateway/router';
import { createSlack } from '@archie/slack';
import { createFakeSlack } from '@archie/slack/fake';
import { toolsFrom } from '@archie/web/tools-here';
import { asService, openTestDb } from '../../../packages/db/test/helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());
const id = () => String(BigInt(`0x${randomBytes(6).toString('hex')}`) + 10_000_000n);
const until = async (ok) => { for (let i = 0; i < 300; i++) { if (await ok()) return; await new Promise((r) => { setTimeout(r, 10); }); } assert.fail('never happened'); };
const ORIGIN = 'https://archie.example.com';

async function start(t, { word = 'everyday', ...o } = {}) {
  const [slack, discord] = [createFakeSlack(), createFakeDiscord()];
  const surfaces = { slack: createSlack({ ...slack, allowed: () => true }), discord: createDiscord(discord) };
  const w = { slack, discord, logged: [], may: true };
  const route = createRouter({ db: asService(db, 'gateway'), surfaces, origin: ORIGIN, botsOn: true, allowed: () => true, toolsAllowed: () => w.may, tools: toolsFrom(word, ORIGIN), ...o });
  const server = createGateway({ missing: [] }, { surfaces, route, log: (...x) => w.logged.push(JSON.stringify(x)) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const to = (path) => async (r) => { const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, r); assert.equal(res.status, 200); return res.json(); };
  Object.assign(w, { command: to('/slack/commands'), interact: to('/slack/interactions'), toDiscord: to('/discord/interactions') });
  /** What is sent in Discord, and what archie answers. */
  w.send = async (who, form, values) => {
    const r = discord.submit(who, form, values);
    await w.toDiscord(r);
    await until(() => discord.answerTo(r));
    return discord.answerTo(r);
  };
  return w;
}
async function person(surface, who, tools = []) {
  const { rows: [user] } = await db.query('INSERT INTO users (claude_signed_in, sandbox_id) VALUES (true, $1) RETURNING id', [`s-${id()}`]);
  await db.query('INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, $2, $3, $4)', [user.id, surface, surface === 'slack' ? 'T1' : '', who]);
  const { rows: [bot] } = await db.query("INSERT INTO bots (user_id, name, job, ready_at) VALUES ($1, 'notes', 'be notes', now()) RETURNING id", [user.id]);
  const ids = {};
  for (const [name, url, on, status = 'active'] of tools) {
    ids[name] = (await db.query("INSERT INTO connections (user_id, provider, name, url, host, auth, status, secret_ref) VALUES ($1, 'mcp:' || $2, $2, $3, $4, 'key', $5, 'ref') RETURNING id", [user.id, name, url, new URL(url).hostname, status])).rows[0].id;
    if (on) await db.query('INSERT INTO bot_connections (user_id, bot_id, connection_id, with_approval) VALUES ($1, $2, $3, true)', [user.id, bot.id, ids[name]]);
  }
  return { user: user.id, bot: bot.id, ids };
}
const chores = async (user) => (await db.query('SELECT kind, args FROM chores WHERE user_id = $1 ORDER BY created_at', [user])).rows;
const mine = [['docs', 'https://docs.example.com/mcp', true], ['plans', 'https://plans.example.com/secret-path', false], ['broken', 'https://broken.example.com/mcp', true, 'error']];
const optionsOf = (form) => form.components[0].component.options;

test('Discord: tools that are connected and ones that need no key stand in one list; what was changed becomes one job, without a key or an address', async (t) => {
  const w = await start(t);
  const who = id();
  const { user, bot, ids } = await person('discord', who, mine);
  const { type, data } = await w.toDiscord(w.discord.command(who, 'tools notes'));
  assert.equal(type, 9);
  assert.ok(data.custom_id.length <= 100 && data.title.length <= 45 && data.components.length <= 5);
  const options = optionsOf(data);
  assert.ok(options.length <= 25 && options.every((o) => o.label.length <= 100 && o.description.length <= 100));
  assert.deepEqual(options.slice(0, 2).map((o) => [o.value, o.label, o.default]), [[ids.docs, 'docs', true], [ids.plans, 'plans', false]]);
  assert.ok(options.slice(2).every((o) => o.value.startsWith('+') && !o.default));
  assert.ok(options.some((o) => o.value === '+weather') && options.some((o) => o.value === '+wikipedia'));
  const [note, link] = data.components.slice(1).map((c) => c.content);
  assert.ok(note.length <= 3500);
  assert.match(note, /waits for your Allow[\s\S]*without asking you each time[\s\S]*MET Norway[\s\S]*private page: broken\./);
  assert.match(link, /^\[Connect another tool\]\(https:\/\/archie\.example\.com\/#connect=/);
  assert.doesNotMatch(JSON.stringify(data), /secret-path/);
  assert.equal(await w.send(who, data), 'Nothing was changed.');
  assert.equal(await w.send(who, data, { tools: `${ids.plans} +weather` }), "Turning on plans and Weather and turning off docs for notes. I'll message you when it's done.");
  assert.deepEqual(await chores(user), [{ kind: 'edit_bot', args: { name: 'notes', botId: bot, tools: { on: [ids.plans], off: [ids.docs], add: ['weather'] } } }]);
  assert.match(await w.send(who, data, { tools: '' }), /^Turning off docs for notes/);
  assert.ok(!w.logged.some((l) => /plans|weather/.test(l)));
});

test('Discord: what was turned on or connected elsewhere since the form opened is left alone', async (t) => {
  const w = await start(t);
  const who = id();
  const { user, bot, ids } = await person('discord', who, mine);
  const { data } = await w.toDiscord(w.discord.command(who, 'tools'));
  await db.query('INSERT INTO bot_connections (user_id, bot_id, connection_id, with_approval) VALUES ($1, $2, $3, true)', [user, bot, ids.plans]);
  assert.match(await w.send(who, data, { tools: `${ids.docs} +weather` }), /^Turning on Weather for notes/, 'plans was off in the form, and nobody touched it there');
  assert.deepEqual((await chores(user))[0].args.tools, { on: [], off: [], add: ['weather'] });
  await db.query("UPDATE connections SET status = 'revoked' WHERE id = $1", [ids.docs]);
  assert.match(await w.send(who, data, { tools: '' }), /changed since you opened the form.*\/archie tools notes/);
  assert.equal((await chores(user)).length, 1);
});

test('only for whoever may connect tools, and only their own bot', async (t) => {
  const w = await start(t);
  const [who, other] = [id(), id()];
  const { user } = await person('discord', who, mine);
  const { user: them } = await person('discord', other);
  const { data } = await w.toDiscord(w.discord.command(who, 'tools'));
  assert.match(await w.send(other, data, { tools: '+weather' }), /Nothing was changed/);
  w.may = false;
  assert.match(await w.send(who, data, { tools: '+weather' }), /isn't open yet/);
  const said = await w.toDiscord(w.discord.command(who, 'tools'));
  assert.notEqual(said.type, 9);
  assert.match(JSON.stringify(said), /isn't open yet/);
  assert.deepEqual([await chores(user), await chores(them)], [[], []]);
});

test('Slack: the same list, with one button to the private page', async (t) => {
  const w = await start(t);
  const who = `U${id()}`;
  const { user, bot, ids } = await person('slack', who, mine);
  await w.command(w.slack.command(who, 'tools notes'));
  await until(() => w.slack.views?.length);
  const view = w.slack.views.at(-1);
  const [field] = view.blocks.filter((b) => b.type === 'input');
  assert.ok(field.optional && field.element.options.every((o) => o.text.text.length <= 75 && o.value.length <= 75 && o.description.text.length <= 75));
  assert.deepEqual(field.element.initial_options.map((o) => o.value), [ids.docs]);
  const buttons = view.blocks.filter((b) => b.type === 'actions').flatMap((b) => b.elements);
  assert.equal(buttons.length, 1);
  assert.match(buttons[0].url, /^https:\/\/archie\.example\.com\/#connect=/);
  await w.interact(w.slack.submit(who, view, { tools: `${ids.docs} +wikipedia` }));
  assert.deepEqual(await chores(user), [{ kind: 'edit_bot', args: { name: 'notes', botId: bot, tools: { on: [], off: [], add: ['wikipedia'] } } }]);
});

test('without the relay no look-up is offered and nothing says it asks first; with the relay switched off there is no form', async (t) => {
  const who = id();
  await person('discord', who, mine);
  const plain = await start(t, { word: null });
  const { data } = await plain.toDiscord(plain.discord.command(who, 'tools'));
  assert.ok(!optionsOf(data).some((o) => o.value === '+weather'));
  assert.doesNotMatch(JSON.stringify(data), /waits for your Allow/);
  const off = await start(t, { word: 'clean' });
  const said = await off.toDiscord(off.discord.command(who, 'tools'));
  assert.notEqual(said.type, 9);
  assert.match(JSON.stringify(said), /switched off/);
});
