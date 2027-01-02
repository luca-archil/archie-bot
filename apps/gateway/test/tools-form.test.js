// The form with a bot's tools, from the command to what is saved, through the real gateway, router and adapters, with the rights the gateway has.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { migrateUp } from '@archie/db';
import { createDiscord } from '@archie/discord';
import { createFakeDiscord } from '@archie/discord/fake';
import { createConnections } from '@archie/connectors';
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

async function start(t, { word = 'everyday', ownApps = false, ...o } = {}) {
  const [slack, discord] = [createFakeSlack(), createFakeDiscord()];
  const surfaces = { slack: createSlack({ ...slack, allowed: () => true }), discord: createDiscord(discord) };
  const w = { slack, discord, logged: [], may: true, mayStill: true };
  const gw = asService(db, 'gateway');
  const route = createRouter({ db: { ...gw, transaction: (fn) => gw.transaction((tx) => fn({ query: async (sql, args) => { if (/INSERT INTO surface_events/.test(sql)) await w.beforeKept?.(tx, args); if (w.unlinked && /FROM identities/.test(sql)) return { rows: [] }; return tx.query(sql, args); } })) }, surfaces, origin: ORIGIN, botsOn: true, allowed: () => true, toolsAllowed: (m, tx) => (tx ? w.mayStill : w.may), tools: toolsFrom(word, ORIGIN, { ownApps }), ...o });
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
/** What is on for the bot: name, and whether that counts at the relay. */
const onFor = async (bot) => (await db.query('SELECT c.name, bc.with_approval AS yes FROM bot_connections bc JOIN connections c ON c.id = bc.connection_id WHERE bc.bot_id = $1 ORDER BY 1', [bot])).rows.map((r) => `${r.name}${r.yes ? '' : ' (no yes)'}`);
const mine = [['docs', 'https://docs.example.com/mcp', true], ['plans', 'https://plans.example.com/secret-path', false], ['broken', 'https://broken.example.com/mcp', true, 'error']];
const optionsOf = (form) => form.components[0].component.options;

test('Discord: tools that are connected and ones that need no key stand in one list; what was changed is saved at once, without a key or an address', async (t) => {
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
  const [note, ...rest] = data.components.map((c) => c.content).filter(Boolean);
  assert.ok(note.length <= 3500);
  assert.match(note, /waits for your Allow[\s\S]*without asking you each time[\s\S]*MET Norway/);
  assert.deepEqual(rest, []);
  assert.doesNotMatch(JSON.stringify(data), /secret-path|#connect=/);
  assert.equal(await w.send(who, data), 'Nothing was changed.');
  assert.equal(await w.send(who, data, { tools: `${ids.plans} +weather` }), 'Done: plans and Weather are on and docs is off for notes.');
  assert.deepEqual(await onFor(bot), ['broken', 'plans', 'weather']);
  assert.deepEqual(await chores(user), [{ kind: 'edit_bot', args: { name: 'notes', botId: bot, tools: true } }], 'for the sandbox');
  const { rows: [weather] } = await db.query("SELECT url, host, auth, status, secret_ref FROM connections WHERE user_id = $1 AND name = 'weather'", [user]);
  assert.deepEqual(weather, { url: 'https://weather.archie-look-up/', host: 'weather.archie-look-up', auth: 'none', status: 'active', secret_ref: null });
  assert.ok((await db.query('SELECT had_tools FROM bots WHERE id = $1', [bot])).rows[0].had_tools);
  assert.ok((await db.query('SELECT taken_off_at FROM connections WHERE id = $1', [ids.docs])).rows[0].taken_off_at);
  // The worker, with the rights it has, puts the sandbox right.
  const applied = [];
  await createConnections({ db: asService(db, 'worker'), vault: null, apply: async (u) => applied.push(u) }).catchUp(user);
  assert.deepEqual(applied, [user]);
  assert.match(await w.send(who, data, { tools: '' }), /changed since you opened the form/);
  assert.ok(!w.logged.some((l) => /plans|weather/.test(l)));
});

test('a form shows one state of the tools: another key for one, or one turned on or off elsewhere, and it changes nothing', async (t) => {
  const w = await start(t);
  const who = id();
  const { user, bot, ids } = await person('discord', who, mine);
  const open = async () => (await w.toDiscord(w.discord.command(who, 'tools'))).data;
  const stale = async (form, tools) => { const was = await onFor(bot); assert.match(await w.send(who, form, { tools }), /changed since you opened the form.*\/archie tools notes/); assert.deepEqual(await onFor(bot), was); };
  let form = await open();
  await db.query('INSERT INTO bot_connections (user_id, bot_id, connection_id, with_approval) VALUES ($1, $2, $3, true)', [user, bot, ids.plans]);
  await stale(form, `${ids.docs} +weather`);
  await db.query('DELETE FROM bot_connections WHERE connection_id = $1', [ids.plans]);
  form = await open();
  await db.query("UPDATE connections SET secret_ref = 'another' WHERE id = $1", [ids.plans]);
  await stale(form, `${ids.docs} ${ids.plans}`);
  // A well-known one that was connected with a key meanwhile is not the one the form offered.
  form = await open();
  await db.query("INSERT INTO connections (user_id, provider, name, url, host, auth, secret_ref) VALUES ($1, 'mcp:hotels', 'hotels', 'https://mcp.trivago.com/mcp', 'mcp.trivago.com', 'key', 'k')", [user]);
  await stale(form, `${ids.docs} +trivago`);
  const now = optionsOf(await open()).filter((o) => /trivago|hotels/.test(o.label));
  assert.deepEqual(now.map((o) => o.label), ['hotels'], 'and it is not offered a second time');
  assert.deepEqual(await chores(user), []);
});

test('Kiwi.com and the others that need no key: connected and on in one go, at the address the page uses', async (t) => {
  const w = await start(t);
  const who = id();
  const { user, bot } = await person('discord', who);
  const { data } = await w.toDiscord(w.discord.command(who, 'tools'));
  const all = optionsOf(data).map((o) => o.value);
  assert.ok(all.includes('+kiwi') && all.includes('+trivago'));
  assert.match(await w.send(who, data, { tools: all.join(' ') }), /^Done: .*Kiwi\.com.* are on for notes\.$/);
  assert.equal((await onFor(bot)).length, all.length);
  assert.equal((await db.query("SELECT url FROM connections WHERE user_id = $1 AND name = 'kiwi'", [user])).rows[0].url, new URL('https://mcp.kiwi.com').href);
  const { data: next } = await w.toDiscord(w.discord.command(who, 'tools'));
  assert.ok(optionsOf(next).every((o) => o.default && !o.value.startsWith('+')) && optionsOf(next).some((o) => /^Kiwi\.com/.test(o.label)));
});

test('saved with the delivery and the last look at who may, or not at all', async (t) => {
  const w = await start(t);
  const who = id();
  const { user, bot, ids } = await person('discord', who, mine);
  const { data } = await w.toDiscord(w.discord.command(who, 'tools'));
  const tools = `${ids.plans} +weather`;
  const nothing = async (why) => assert.deepEqual([await onFor(bot), await chores(user), (await db.query("SELECT 1 FROM connections WHERE user_id = $1 AND name = 'weather'", [user])).rows], [['broken', 'docs'], [], []], why);
  w.mayStill = false;
  assert.match(await w.send(who, data, { tools }), /isn't open yet/);
  await nothing('no longer on the list for tools');
  w.mayStill = true;
  w.unlinked = true;
  assert.match(await w.send(who, data, { tools }), /can't use that form any more/);
  await nothing('their account in the chat was unlinked meanwhile');
  w.unlinked = false;
  w.beforeKept = async () => { throw new Error('stopped'); };
  const r = w.discord.submit(who, data, { tools });
  await w.toDiscord(r);
  await until(() => w.discord.answerTo(r));
  await nothing('stopped before the delivery was kept');
  w.beforeKept = (tx, [key, , owner]) => tx.query('INSERT INTO surface_events (dedupe_key, answer, user_id) VALUES ($1, $2, $3)', [key, 'the first one', owner]);
  await w.send(who, data, { tools });
  await nothing('another delivery was first');
  w.beforeKept = null;
  await w.toDiscord(r);
  await until(async () => (await onFor(bot)).includes('weather'));
  // Turned off on the page, and the same delivery comes once more: it stays off.
  await db.query('DELETE FROM bot_connections WHERE bot_id = $1', [bot]);
  await w.toDiscord(r);
  await new Promise((done) => { setTimeout(done, 100); });
  assert.deepEqual([await onFor(bot), (await chores(user)).length], [[], 1]);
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

const linkIn = (text) => /https:\/\/archie\.example\.com\/#connect=([\w-]+)&tool=([a-z0-9-]*)&was=([a-f0-9.-]*)&bot=([a-z0-9-]+)/.exec(text);
const links = async () => (await db.query('SELECT count(*)::int AS n FROM connect_links')).rows[0].n;

test('a tool that takes a key or a sign-in is picked in the form, and the answer has one button straight to it; the link is never kept', async (t) => {
  const w = await start(t);
  const who = id();
  const { user, bot, ids } = await person('discord', who, [...mine, ['github', 'https://api.githubcopilot.com/mcp/', true]]);
  const { data } = await w.toDiscord(w.discord.command(who, 'tools notes'));
  const field = data.components[1].component;
  assert.deepEqual([field.custom_id, field.required, field.min_values], ['connect', false, 0]);
  const names = field.options.map((o) => o.value);
  assert.ok(names.length <= 25 && field.options.every((o) => o.label.length <= 100 && !o.default));
  assert.ok(names.includes('linear') && !names.includes('github') && !names.includes('weather'), 'neither what is connected nor what needs nothing');
  assert.deepEqual([names[0], names.at(-1)], ['broken', '+'], 'first the one that needs them again');
  const before = await links();
  /** What is said, and the one button with it. */
  const pick = async (values) => {
    const r = w.discord.submit(who, data, values);
    await w.toDiscord(r);
    await until(() => w.discord.answerTo(r));
    const buttons = (w.discord.buttonsOf(r) ?? []).flatMap((row) => row.components);
    return { said: w.discord.answerTo(r), buttons, link: buttons.length ? linkIn(buttons[0].url) : null, again: r };
  };
  const linear = await pick({ connect: 'linear' });
  assert.match(linear.said, /^The button takes you to Linear's own page to sign in\. Then notes can use it\.[\s\S]*15 minutes\.$/);
  assert.doesNotMatch(linear.said, /https?:/);
  assert.deepEqual([linear.buttons.length, linear.buttons[0].style, linear.link.slice(2)], [1, 5, ['linear', '', bot]]);
  assert.deepEqual((await pick({ connect: '+' })).link.slice(2), ['', '', bot]);
  const broken = await pick({ connect: 'broken' });
  assert.match(broken.said, /sign in again or give a new key, never here/);
  const { rows: [{ id: brokenId, conn_gen: gen }] } = await db.query("SELECT id, conn_gen FROM connections WHERE user_id = $1 AND name = 'broken'", [user]);
  assert.deepEqual(broken.link.slice(2), ['broken', `${brokenId}.${gen}`, bot]);
  assert.equal((await pick({ connect: 'somebody-elses' })).link, null, 'only what the form offers');
  assert.equal(await links(), before + 3);
  const key = await w.toDiscord(w.discord.command(who, 'tools notes')).then((r) => r.data.components[1].component.options.find((o) => /Takes a key/.test(o.description)));
  assert.match((await pick({ connect: key.value })).said, /needs a key\. The button opens your private page right where you paste it\. Never send a key in a chat\./);
  // With a change: that is saved as well. The very same delivery again gets a link of its own, and saves nothing twice.
  const both = await pick({ tools: `${ids.docs} ${ids.github} ${ids.plans}`, connect: 'linear' });
  assert.match(both.said, /^Done: plans is on for notes\.\n\nThe button takes you to Linear/);
  assert.deepEqual(await onFor(bot), ['broken', 'docs', 'github', 'plans']);
  await w.toDiscord(both.again);
  let second;
  await until(() => { second = linkIn(w.discord.buttonsOf(both.again)?.[0]?.components[0].url); return second && second[1] !== both.link[1]; });
  // The form is an old one by now: nothing is done, and there is no button.
  const old = await pick({ connect: 'linear' });
  assert.match(old.said, /Nothing was changed now/);
  assert.deepEqual(old.buttons, []);
  // So it is when only what can be connected is another one: that name at another address, or signed in to again meanwhile.
  const { data: fresh } = await w.toDiscord(w.discord.command(who, 'tools notes'));
  await db.query("UPDATE connections SET secret_ref = 'x' WHERE id = $1", [brokenId]);
  const late = w.discord.submit(who, fresh, { connect: 'broken' });
  await w.toDiscord(late);
  await until(() => w.discord.answerTo(late));
  assert.match(w.discord.answerTo(late), /Nothing was changed now/);
  assert.deepEqual(w.discord.buttonsOf(late) ?? [], []);
  const { rows } = await db.query('SELECT answer FROM surface_events WHERE answer IS NOT NULL');
  assert.ok(rows.length && !rows.some((r) => /#connect=/.test(r.answer)));
  assert.ok(!w.logged.some((l) => /#connect=/.test(l)));
});

test('Slack: the same list, with a button to the tool that was picked', async (t) => {
  const w = await start(t);
  const who = `U${id()}`;
  const { user, bot, ids } = await person('slack', who, mine);
  await w.command(w.slack.command(who, 'tools notes'));
  await until(() => w.slack.views?.length);
  const view = w.slack.views.at(-1);
  const [field, connect] = view.blocks.filter((b) => b.type === 'input');
  assert.ok(field.optional && field.element.options.every((o) => o.text.text.length <= 75 && o.value.length <= 75 && o.description.text.length <= 75));
  assert.deepEqual(field.element.initial_options.map((o) => o.value), [ids.docs]);
  const buttonsIn = (blocks) => blocks.filter((b) => b.type === 'actions').flatMap((b) => b.elements);
  assert.deepEqual([connect.optional, connect.element.initial_option, buttonsIn(view.blocks)], [true, undefined, []]);
  assert.ok(connect.element.options.every((o) => o.text.text.length <= 75 && (o.description?.text.length ?? 0) <= 75));
  const { view: said } = await w.interact(w.slack.submit(who, view, { connect: 'linear' }));
  assert.equal(buttonsIn(said.blocks).length, 1);
  assert.deepEqual(linkIn(buttonsIn(said.blocks)[0].url).slice(2), ['linear', '', bot]);
  await w.interact(w.slack.submit(who, view, { tools: `${ids.docs} +wikipedia` }));
  await until(async () => (await onFor(bot)).includes('wikipedia'));
  assert.deepEqual([await onFor(bot), await chores(user)], [['broken', 'docs', 'wikipedia'], []]);
});

test('without the relay no look-up is offered and nothing says it asks first; with the relay switched off there is no form', async (t) => {
  const who = id();
  await person('discord', who, mine);
  const plain = await start(t, { word: null });
  const { data } = await plain.toDiscord(plain.discord.command(who, 'tools'));
  assert.ok(!optionsOf(data).some((o) => o.value === '+weather'));
  assert.doesNotMatch(JSON.stringify(data), /waits for your Allow/);
  assert.match(await plain.send(who, data, { tools: '' }), /docs.* off for notes\. I'm taking (it|them) out of your sandbox now\. Until that's done, work already under way may still reach/);
  const off = await start(t, { word: 'clean' });
  const said = await off.toDiscord(off.discord.command(who, 'tools'));
  assert.notEqual(said.type, 9);
  assert.match(JSON.stringify(said), /switched off/);
});

test('what a bot does in Discord or Slack itself is offered only for one with its own app there, and said apart from the look-ups', async (t) => {
  const w = await start(t, { ownApps: true });
  const who = id();
  const { user, bot } = await person('discord', who);
  const open = async (from = w) => (await from.toDiscord(from.discord.command(who, 'tools notes'))).data;
  const acts = (form) => optionsOf(form).filter((o) => /^(Discord|Slack)$/.test(o.label)).map((o) => [o.label, o.default]);
  const note = (form) => form.components.map((c) => c.content).filter(Boolean)[0];
  let form = await open();
  assert.deepEqual(acts(form), []);
  assert.doesNotMatch(note(form), /its own app/);
  const app = id();
  await db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version) VALUES ($1, $2, $3, $3, 'App', 1)", [bot, user, app]);
  form = await open();
  assert.deepEqual(acts(form), [['Discord', false]], 'not Slack, where it has none');
  assert.match(note(form), /\n\nThe bot does these with its own app\. Each change waits for your Allow, unless you let the bot work on its own\. Looking something up there asks you only where others can read the answer:\nDiscord: .*Each change waits for your Allow\./);
  assert.doesNotMatch(note(form).split('The bot does these')[0], /Discord:/);
  assert.ok(optionsOf(form).find((o) => o.label === 'Discord').description.endsWith('.'), 'not cut off');
  assert.deepEqual(acts(await open(await start(t))), [], 'no own apps here');
  // Its app stopped working while the form was open.
  await db.query("UPDATE bot_discord_apps SET status = 'broken' WHERE bot_id = $1", [bot]);
  assert.match(await w.send(who, form, { tools: '+discord' }), /changed since you opened the form/);
  assert.deepEqual(await onFor(bot), []);
  await db.query("UPDATE bot_discord_apps SET status = 'ok' WHERE bot_id = $1", [bot]);
  assert.equal(await w.send(who, await open(), { tools: '+discord' }), 'Done: Discord is on for notes.');
  assert.deepEqual(await onFor(bot), ['discord']);
  // On and without its app: still there, to be turned off; then it is gone.
  await db.query("UPDATE bot_discord_apps SET status = 'broken' WHERE bot_id = $1", [bot]);
  form = await open();
  assert.deepEqual(acts(form), [['Discord', true]]);
  assert.match(await w.send(who, form, { tools: '' }), /^Done: Discord is off for notes\./);
  assert.deepEqual([await onFor(bot), acts(await open())], [[], []]);
});
