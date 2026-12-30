// The settings form, from the command to the job, through the real gateway, router and adapters, with the rights the gateway has.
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
import { asService, openTestDb } from '../../../packages/db/test/helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());
const id = () => String(BigInt(`0x${randomBytes(6).toString('hex')}`) + 10_000_000n);
const until = async (ok) => { for (let i = 0; i < 300; i++) { if (await ok()) return; await new Promise((r) => { setTimeout(r, 10); }); } assert.fail('never happened'); };

async function start(t, o = {}) {
  const [slack, discord] = [createFakeSlack(), createFakeDiscord()];
  const surfaces = { slack: createSlack({ ...slack, allowed: () => true }), discord: createDiscord(discord) };
  const logged = [];
  const route = createRouter({ db: asService(db, 'gateway'), surfaces, origin: 'https://archie.example.com', botsOn: true, allowed: () => true, toolsAllowed: () => true, ...o });
  const server = createGateway({ missing: [] }, { surfaces, route, log: (...x) => logged.push(JSON.stringify(x)) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const to = (path) => async (r) => { const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, r); assert.equal(res.status, 200); return res.json(); };
  return { slack, discord, logged, command: to('/slack/commands'), interact: to('/slack/interactions'), toDiscord: to('/discord/interactions') };
}
async function person(surface, who, bots = ['notes']) {
  const { rows: [user] } = await db.query('INSERT INTO users (claude_signed_in, sandbox_id) VALUES (true, $1) RETURNING id', [`s-${id()}`]);
  await db.query('INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, $2, $3, $4)', [user.id, surface, surface === 'slack' ? 'T1' : '', who]);
  for (const name of bots) await db.query("INSERT INTO bots (user_id, name, job, personality, greeting, ready_at) VALUES ($1, $2, 'be notes', 'Calm & kind 🎉', NULL, now())", [user.id, name]);
  return user.id;
}
const chores = async (user) => (await db.query('SELECT kind, args, tell FROM chores WHERE user_id = $1 ORDER BY created_at', [user])).rows;
const shown = (form) => Object.fromEntries(form.components.map((c) => [c.component.custom_id, c.component.value ?? '']));

test('Discord: the command is answered with the form, and what is sent becomes one job and a private answer', async (t) => {
  const w = await start(t);
  const who = id();
  const user = await person('discord', who);
  const { rows: [{ id: botId }] } = await db.query('SELECT id FROM bots WHERE user_id = $1', [user]);
  const { type, data } = await w.toDiscord(w.discord.command(who, 'settings'));
  assert.equal(type, 9);
  assert.ok(data.title === 'Settings of notes' && data.custom_id.length <= 100 && data.components.length <= 5);
  assert.ok(data.components.every((c) => c.label.length <= 45 && c.description.length <= 100));
  assert.deepEqual(shown(data), { name: 'notes', personality: 'Calm & kind 🎉', greeting: '', instructions: 'be notes' });
  const r = w.discord.submit(who, data, { name: 'Fox', instructions: 'be a fox\r\nalways ' });
  assert.deepEqual(await w.toDiscord(r), { type: 5, data: { flags: 64 } });
  await until(() => w.discord.answerTo(r));
  assert.equal(w.discord.answerTo(r), "Changing notes's name and instructions. I'll message you when it's done.");
  await w.toDiscord(r); // delivered twice
  const want = [{ kind: 'edit_bot', args: { name: 'notes', botId, changes: { displayName: 'Fox', instructions: 'be a fox\nalways' }, was: { displayName: null, instructions: 'be notes' } }, tell: { surface: 'discord', workspaceId: '', externalUserId: who } }];
  assert.deepEqual(await chores(user), want);
  const same = w.discord.submit(who, data);
  await w.toDiscord(same);
  await until(() => w.discord.answerTo(same));
  assert.equal(w.discord.answerTo(same), 'Nothing was changed.');
  const emoji = w.discord.submit(who, data, { personality: 'Calm & kind 🦊' });
  await w.toDiscord(emoji);
  await until(() => w.discord.answerTo(emoji));
  assert.match(w.discord.answerTo(emoji), /personality/, 'one emoji for another is a change');
  const literal = w.discord.submit(who, data, { personality: 'Calm &amp; kind 🎉' });
  await w.toDiscord(literal);
  await until(() => w.discord.answerTo(literal));
  assert.match(w.discord.answerTo(literal), /personality/, 'and so is a literal &amp;: Discord gives back what was typed');
  assert.equal((await chores(user)).length, 3);
});

test('Slack: errors are shown at their fields and nothing is saved; put right, it is', async (t) => {
  const w = await start(t);
  const who = `U${id()}`;
  const user = await person('slack', who, ['notes', 'owl']);
  assert.match((await w.command(w.slack.command(who, 'settings'))).text, /Which bot\? .*notes/);
  assert.deepEqual(await w.command(w.slack.command(who, 'settings notes')), {});
  const view = w.slack.views.at(-1);
  assert.equal(view.title.text, 'Settings of notes');
  const wrong = await w.interact(w.slack.submit(who, view, { name: 'owl', greeting: 'a\nb', instructions: 'new' }));
  assert.deepEqual([wrong.response_action, Object.keys(wrong.errors)], ['errors', ['name', 'greeting']]);
  assert.deepEqual(await chores(user), []);
  const done = await w.interact(w.slack.submit(who, view, { personality: 'playful', greeting: 'Hi' }));
  assert.equal(done.response_action, 'update');
  assert.match(JSON.stringify(done.view), /Changing notes's personality and greeting/);
  const [{ args }] = await chores(user);
  assert.ok(args.changes.personality.length > 20, 'a ready-made one by its name');
  assert.deepEqual(Object.keys(args.changes).sort(), ['greeting', 'personality']);
});

test('Slack: a text that comes back with an emoji as its name, or escaped, was not touched', async (t) => {
  const w = await start(t);
  const who = `U${id()}`;
  const user = await person('slack', who);
  await w.command(w.slack.command(who, 'settings'));
  for (const personality of ['Calm & kind :tada:', 'Calm &amp; kind :tada:']) {
    assert.match(JSON.stringify(await w.interact(w.slack.submit(who, w.slack.views.at(-1), { personality }))), /Nothing was changed/);
  }
  assert.deepEqual(await chores(user), []);
  for (const personality of ['Calm & kind', 'Calm & :tada: kind', 'Very calm & kind :tada:']) await w.interact(w.slack.submit(who, w.slack.views.at(-1), { personality }));
  assert.equal((await chores(user)).length, 3, 'anything else is a change');
});

test('Slack: a text that does not fit is left out and stays; a form that does not open is told', async (t) => {
  const w = await start(t);
  const who = `U${id()}`;
  const user = await person('slack', who);
  await db.query('UPDATE bots SET job = $2 WHERE user_id = $1', [user, 'x'.repeat(3500)]);
  await w.command(w.slack.command(who, 'settings'));
  const view = w.slack.views.at(-1);
  assert.deepEqual(view.blocks.filter((b) => b.type === 'input').map((b) => b.block_id), ['name', 'personality', 'greeting']);
  assert.match(JSON.stringify(view.blocks.at(-1)), /Instructions: too long/);
  await w.interact(w.slack.submit(who, view, { greeting: 'Hi' }));
  assert.deepEqual((await chores(user))[0].args.changes, { greeting: 'Hi' });
  const late = w.slack.command(who, 'settings');
  w.slack.triggers.clear();
  assert.match((await w.command(late)).text, /couldn't open the form/);
  assert.ok(w.logged.some((l) => l.includes('could not open a form')) && !w.logged.some((l) => l.includes('Calm')));
});

test('what was changed elsewhere since is not written over, and what was left alone is no conflict', async (t) => {
  const w = await start(t);
  const who = `U${id()}`;
  const user = await person('slack', who);
  await w.command(w.slack.command(who, 'settings'));
  await db.query("UPDATE bots SET job = 'from the page' WHERE user_id = $1", [user]);
  const view = w.slack.views.at(-1);
  assert.match((await w.interact(w.slack.submit(who, view, { instructions: 'mine' }))).errors.instructions, /changed somewhere else/);
  await w.interact(w.slack.submit(who, view, { greeting: 'Hi' }));
  assert.deepEqual((await chores(user)).map((c) => c.args.changes), [{ greeting: 'Hi' }]);
});

test('nobody but its owner can open or send the form of a bot', async (t) => {
  const refused = new Set();
  const w = await start(t, { allowed: ({ externalUserId }) => !refused.has(externalUserId) });
  const [owner, other, stranger] = [id(), id(), id()];
  const user = await person('discord', owner);
  const otherUser = await person('discord', other, ['owl']);
  const { data } = await w.toDiscord(w.discord.command(owner, 'settings notes'));
  const said = async (who, text) => { const x = await w.toDiscord(w.discord.command(who, text)); assert.notEqual(x.type, 9); return x.data.content; };
  assert.match(await said(other, 'settings notes'), /Which bot\? owl/);
  assert.ok(await said(stranger, 'settings notes'));
  const send = async (who, form = data) => { const r = w.discord.submit(who, form, { name: 'Mine' }); await w.toDiscord(r); await until(() => w.discord.answerTo(r)); return w.discord.answerTo(r); };
  assert.match(await send(other), /isn't there any more/);
  assert.match(await send(stranger), /can't use that form/);
  assert.match(await send(owner, { ...data, custom_id: 'settings:1:x' }), /can't use that form/);
  refused.add(owner);
  assert.match(await send(owner), /invit|list|allowed/i);
  assert.doesNotMatch(await said(owner, 'settings'), /Calm/);
  assert.deepEqual([await chores(user), await chores(otherUser)], [[], []]);
});

const apps = async (user, ...which) => {
  const { rows: [{ id: bot }] } = await db.query('SELECT id FROM bots WHERE user_id = $1', [user]);
  if (which.includes('slack')) await db.query("INSERT INTO bot_slack_apps (bot_id, user_id, app_id, team_id, bot_user_id, app_name, version) VALUES ($1, $2, $3, 'T1', 'UBOT', 'App', 1)", [bot, user, `A${id()}`]);
  if (which.includes('discord')) await db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version) VALUES ($1, $2, $3, $3, 'App', 1)", [bot, user, id()]);
  return async () => (await db.query('SELECT bot_switches($1, $2) AS x', [user, bot])).rows[0].x;
};
const picked = (form) => Object.fromEntries(form.components.map((c) => [c.component.custom_id, c.component.options.find((o) => o.default).value]));

test('Discord: the switches of a bot open in a form and are saved at once', async (t) => {
  const w = await start(t);
  const who = id();
  const user = await person('discord', who);
  const now = await apps(user, 'slack', 'discord');
  const send = async (form, values) => { const r = w.discord.submit(who, form, values); await w.toDiscord(r); await until(() => w.discord.answerTo(r)); return w.discord.answerTo(r); };
  const { type, data } = await w.toDiscord(w.discord.command(who, 'behaviour'));
  assert.deepEqual([type, data.title], [9, 'notes in Discord']);
  assert.ok(data.custom_id.length <= 100 && data.components.every((c) => c.label.length <= 45 && c.description.length <= 100 && c.component.options.every((o) => o.label.length <= 75)));
  assert.deepEqual(picked(data), { guests: 'off', joins: 'off', read_channels: 'off', web_search: 'off' });
  assert.equal(await send(data, {}), 'Nothing was changed.');
  assert.equal(await send(data, { guests: 'everything' }), 'I can\'t read that form. Nothing was changed. Open it again.');
  const said = await send(data, { guests: 'less', joins: 'quiet', web_search: 'on' });
  assert.match(said, /^Saved for notes in Discord:\n• Others can talk to it: Less: up to \d+ times an hour, \d+ a day\n• Joins in on its own: Quiet[^\n]+\n• Searches the web for others: On\nTo join in, .*Message Content Intent/);
  assert.deepEqual([(await now()).discord, (await now()).web_search], [{ gen: 1, guests: 'less', joins: 'quiet' }, 'on']);
  assert.match(await send(data, { guests: 'more' }), /changed somewhere else/, 'the form of before');
  assert.equal((await now()).discord.guests, 'less');
  assert.deepEqual(picked((await w.toDiscord(w.discord.command(who, 'behaviour notes discord'))).data), { guests: 'less', joins: 'quiet', read_channels: 'off', web_search: 'on' });
  assert.equal((await w.toDiscord(w.discord.command(who, 'behaviour slack'))).data.title, 'notes in Slack');
  assert.deepEqual(await chores(user), []);
});

test('switches are saved with the delivery and the last look at who may, or not at all', async (t) => {
  const gw = asService(db, 'gateway');
  let before = null; // runs in the saving transaction, just before the delivery is kept
  const watched = { ...gw, transaction: (fn) => gw.transaction((tx) => fn({ query: async (sql, args) => { if (before && /INSERT INTO surface_events/.test(sql)) await before(tx, args); return tx.query(sql, args); } })) };
  let removed = false;
  const asked = [];
  const w = await start(t, { db: watched, allowed: (m, tx) => { asked.push(!!tx); return !(tx && removed); } });
  const who = id();
  const user = await person('discord', who);
  const now = await apps(user, 'discord');
  const { data } = await w.toDiscord(w.discord.command(who, 'behaviour'));
  const kept = async () => (await db.query('SELECT answer FROM surface_events WHERE user_id = $1', [user])).rows.length;
  const deliver = async (r) => { await w.toDiscord(r); await until(() => w.discord.answerTo(r)); return w.discord.answerTo(r); };
  const events = await kept();
  // Taken off the list after the first look, while the save waited.
  removed = true;
  assert.match(await deliver(w.discord.submit(who, data, { web_search: 'on' })), /only for people who were invited/);
  assert.ok(asked.includes(true), 'asked in the transaction that saves');
  assert.deepEqual([(await now()).web_search, await kept()], ['off', events]);
  removed = false;
  // Stopped between the change and keeping the delivery: neither is there, and the next try does both.
  before = async () => { throw new Error('stopped'); };
  const r = w.discord.submit(who, data, { web_search: 'on' });
  await deliver(r);
  assert.deepEqual([(await now()).web_search, await kept()], ['off', events]);
  before = null;
  const again = { ...r };
  await w.toDiscord(again);
  await until(async () => (await now()).web_search === 'on');
  assert.equal(await kept(), events + 1);
  // Turned off on the page, and the same delivery comes once more: it stays off.
  await db.query("UPDATE bots SET guest_tools = '{}' WHERE user_id = $1", [user]);
  await w.toDiscord(again);
  await new Promise((done) => { setTimeout(done, 100); });
  assert.deepEqual([(await now()).web_search, await kept()], ['off', events + 1]);
  // Two deliveries at once: the one that is second to be kept saves nothing.
  before = (tx, [key, , owner]) => tx.query('INSERT INTO surface_events (dedupe_key, answer, user_id) VALUES ($1, $2, $3)', [key, 'the first one', owner]);
  await deliver(w.discord.submit(who, data, { web_search: 'on' }));
  assert.equal((await now()).web_search, 'off');
});

test('Slack: others and joining in take channels with them, and go off with them', async (t) => {
  const w = await start(t);
  const who = `U${id()}`;
  const user = await person('slack', who);
  const now = await apps(user, 'slack');
  assert.match((await w.command(w.slack.command(who, 'behaviour notes discord'))).text, /no app of its own in Discord/);
  const open = async () => { assert.deepEqual(await w.command(w.slack.command(who, 'behaviour notes')), {}); return w.slack.views.at(-1); };
  const send = async (view, values) => JSON.stringify(await w.interact(w.slack.submit(who, view, values)));
  const first = await open();
  assert.deepEqual(first.blocks.filter((b) => b.type === 'input').map((b) => [b.block_id, b.element.initial_option.value, b.optional]), ['channels', 'guests', 'joins', 'read_channels', 'web_search'].map((x) => [x, 'off', false]));
  assert.match(await send(first, { guests: 'normal' }), /Answers you in channels: On.*Others can talk to it: Normal.*channels:read/);
  assert.deepEqual((await now()).slack, { gen: 1, channels: 'on', guests: 'normal', joins: 'off' });
  const second = await open();
  assert.match(await send(second, { channels: 'off', joins: 'quiet' }), /"response_action":"errors","errors":\{"channels"/);
  assert.equal((await now()).slack.channels, 'on');
  assert.match(await send(second, { channels: 'off' }), /channels: Off.*talk to it: Off/);
  assert.deepEqual((await now()).slack, { gen: 1, channels: 'off', guests: 'off', joins: 'off' });
});

test('a bot without an app of its own has the two switches that count everywhere; nobody else can open or send them', async (t) => {
  const w = await start(t);
  const [owner, other] = [id(), id()];
  const now = await apps(await person('discord', owner));
  await person('discord', other, ['owl']);
  const { data } = await w.toDiscord(w.discord.command(owner, 'behaviour notes'));
  assert.deepEqual([data.title, Object.keys(picked(data))], ['notes', ['read_channels', 'web_search']]);
  assert.match((await w.toDiscord(w.discord.command(other, 'behaviour notes'))).data.content, /Which bot\? owl/);
  const send = async (who, form) => { const r = w.discord.submit(who, form, { read_channels: 'on' }); await w.toDiscord(r); await until(() => w.discord.answerTo(r)); return w.discord.answerTo(r); };
  assert.match(await send(other, data), /isn't there any more/);
  assert.match(await send(owner, { ...data, custom_id: data.custom_id.replace(':none:', ':discord:') }), /can't read that form/);
  assert.equal((await now()).read_channels, 'off');
  assert.match(await send(owner, data), /^Saved for notes:\n• Reads other channels when asked: On$/);
  assert.equal((await now()).read_channels, 'on');
});

/** A call that waits for them, with its card where archie sent it. */
async function asks(user, surface, who, args) {
  const { rows: [bot] } = await db.query('SELECT id FROM bots WHERE user_id = $1', [user]);
  const { rows: [run] } = await db.query("INSERT INTO runs (user_id, bot_id, trigger_kind, status) VALUES ($1, $2, 'message', 'queued') RETURNING id", [user, bot.id]);
  const { rows: [c] } = await db.query("INSERT INTO connections (user_id, provider, name, url, host, auth, secret_ref) VALUES ($1, 'mcp:x', 'x', 'https://mcp.linear.app/mcp', 'mcp.linear.app', 'none', 'r') RETURNING id", [user]);
  const [workspace, channel] = [surface === 'slack' ? 'T1' : '', `D${who}`];
  const { rows: [dm] } = await db.query("INSERT INTO owner_dms (user_id, surface, workspace_id, external_user_id, channel_id, app) VALUES ($1, $2, $3, $4, $5, 'A') RETURNING verif", [user, surface, workspace, who, channel]);
  const { rows: [a] } = await db.query(`INSERT INTO tool_approvals (user_id, bot_id, run_id, connection_id, tool, args_json, digest, expires_at, shown, card_surface, card_workspace, card_actor, card_dm, card_ref)
    VALUES ($1, $2, $3, $4, 'save_issue', $5, 'd', now() + interval '5 minutes', '{"name":"x","host":"mcp.linear.app","url":"https://mcp.linear.app/mcp"}', $6, $7, $8, $9, $10) RETURNING id`, [user, bot.id, run.id, c.id, JSON.stringify(args), surface, workspace, who, dm.verif, JSON.stringify({ channelId: channel, messageId: '2.2' })]);
  return { id: a.id, channel };
}
const waitingOf = async (user) => (await db.query("SELECT id, args_json FROM tool_approvals WHERE user_id = $1 AND status = 'pending'", [user])).rows;

test('Discord: Edit on a card opens a form with its text; what is sent puts another request in its place, and nothing is kept of a press that changes nothing', async (t) => {
  const w = await start(t);
  const who = id();
  const user = await person('discord', who);
  const { id: asked, channel } = await asks(user, 'discord', who, { title: 'Old', description: 'one\ntwo', n: 1 });
  const card = { id: '2.2', channel };
  const press = (by, c = card, action = `tool:edit:${asked}`) => w.toDiscord(w.discord.press(by, action, c));
  const { type, data } = await press(who);
  assert.equal(type, 9);
  assert.ok(data.custom_id === `approval:${asked}` && data.title.length <= 45 && data.components.every((c) => c.label.length <= 45 && (c.description ?? '').length <= 100));
  assert.deepEqual(shown(data), { a: 'Old', b: 'one\ntwo' });
  const other = id();
  await person('discord', other);
  for (const [by, c] of [[other, card], [who, { ...card, id: '3.3' }]]) assert.deepEqual(await press(by, c), { type: 6 }, 'somebody else, or a copy of the card: nothing opens');
  const send = async (by, values, more) => { const r = w.discord.submit(by, data, values, more); await w.toDiscord(r); await until(() => w.discord.answerTo(r)); return w.discord.answerTo(r); };
  assert.match(await send(who, { b: ' ' }), /^Nothing was changed\. .*be empty.*Press Edit on the card/);
  assert.match(await send(who, {}), /changed nothing/);
  assert.match(await send(other, { a: 'New' }), /^That request is over/);
  assert.deepEqual((await waitingOf(user)).map((a) => a.id), [asked]);
  assert.match(await send(who, { a: 'New' }), /^Changed\. Nothing is sent yet: a new card/);
  const [now, ...rest] = await waitingOf(user);
  assert.deepEqual([JSON.parse(now.args_json), rest, now.id === asked], [{ title: 'New', description: 'one\ntwo', n: 1 }, [], false]);
  assert.match(await send(who, { a: 'Newer' }), /^That request is over/, 'the old form changes nothing more');
  assert.deepEqual(await press(who), { type: 6 });
  assert.ok(!w.logged.some((l) => /Old|New/.test(l)), 'what it says is in no log');
});

test('Slack and Discord: "Don\'t ask again" says what will not be asked; only sending that makes the rule, and it allows the request', async (t) => {
  const w = await start(t);
  for (const surface of ['discord', 'slack']) {
    const who = surface === 'slack' ? `U${id()}` : id();
    const user = await person(surface, who);
    const { id: asked, channel } = await asks(user, surface, who, { title: 'Old', n: 1 });
    await db.query(`WITH c AS (SELECT * FROM connections WHERE user_id = $1), bc AS (INSERT INTO bot_connections (bot_id, connection_id, user_id) SELECT (SELECT id FROM bots WHERE user_id = $1), id, user_id FROM c RETURNING *),
      g AS (INSERT INTO relay_grants (user_id, bot_id, run_id, connection_id, token_hash, url, access_gen, conn_gen, expires_at, secret_ref, claim_id) SELECT $1, bc.bot_id, a.run_id, c.id, gen_random_uuid(), c.url, bc.access_gen, c.conn_gen, now() + interval '1 hour', c.secret_ref, $1 FROM bc, c, tool_approvals a WHERE a.id = $2 RETURNING id)
      UPDATE tool_approvals SET grant_id = (SELECT id FROM g) WHERE id = $2`, [user, asked]);
    await db.query("UPDATE runs SET reply_to = $2, status = 'running', claim_id = $1, lease_until = now() + interval '1 hour' WHERE user_id = $1", [user, JSON.stringify({ surface, channelId: channel, private: true })]);
    const action = `tool:always:${asked}`;
    const rules = async () => (await db.query('SELECT covers, expires_at FROM standing_approvals WHERE user_id = $1', [user])).rows;
    if (surface === 'discord') {
      const { type, data } = await w.toDiscord(w.discord.press(who, action, { id: '2.2', channel }));
      assert.equal(type, 9);
      assert.equal(data.custom_id, `always:words:${asked}`);
      assert.match(JSON.stringify(data), /any text in title[^]*At most 20 times a day/);
      assert.deepEqual([await rules(), (await waitingOf(user)).length], [[], 1], 'nothing yet');
      const other = id();
      await person('discord', other);
      const send = async (by) => { const r = w.discord.submit(by, data, { days: '7' }); await w.toDiscord(r); await until(() => w.discord.answerTo(r)); return w.discord.answerTo(r); };
      assert.match(await send(other), /^That request is over/);
      assert.deepEqual(await rules(), []);
      assert.match(await send(who), /^Allowed\. It won't ask about this again/);
      assert.match(await send(who), /^That request is over/);
    } else {
      const card = { channel, ts: '2.2', thread: null, text: 'Allow?', edits: [], blocks: [{}] };
      w.slack.messages.push(card);
      await w.interact(w.slack.press(who, action, card));
      await until(() => w.slack.views.length);
      const view = w.slack.views.at(-1);
      assert.ok(view.title.text.length <= 24 && /any text in title/.test(JSON.stringify(view)));
      await w.interact(w.slack.submit(who, view, { days: '7' }));
    }
    const [rule, ...rest] = await rules();
    assert.deepEqual([rule.covers, rest.length, Math.round((rule.expires_at - Date.now()) / 86400_000)], ['words', 0, 7]);
    assert.equal((await db.query('SELECT status FROM tool_approvals WHERE id = $1', [asked])).rows[0].status, 'approved');
  }
});

test('Slack: Edit on a card opens the same form, errors are shown at their fields, and a form that does not open is told', async (t) => {
  const w = await start(t);
  const who = `U${id()}`;
  const user = await person('slack', who);
  const { id: asked, channel } = await asks(user, 'slack', who, { title: 'Old' });
  const card = { channel, ts: '2.2', thread: null, text: 'Allow?', edits: [], blocks: [{}] };
  w.slack.messages.push(card);
  await w.interact(w.slack.press(who, `tool:edit:${asked}`, card));
  await until(() => w.slack.views.length);
  const view = w.slack.views.at(-1);
  assert.equal(view.callback_id, `approval:${asked}`);
  assert.ok(view.title.text.length <= 24);
  const wrong = await w.interact(w.slack.submit(who, view, { a: 'x'.repeat(601) }));
  assert.match(Object.values(wrong.errors)[0], /at most 600/);
  await w.interact(w.slack.submit(who, view, { a: 'A & B' }));
  assert.deepEqual((await waitingOf(user)).map((a) => JSON.parse(a.args_json)), [{ title: 'A & B' }]);

  await db.query("UPDATE tool_approvals SET card_surface = 'slack', card_workspace = 'T1', card_actor = $2, card_dm = (SELECT verif FROM owner_dms WHERE user_id = $1), card_ref = $3 WHERE user_id = $1 AND status = 'pending'", [user, who, JSON.stringify({ channelId: channel, messageId: '2.2' })]);
  const [{ id: next }] = await waitingOf(user);
  const late = w.slack.press(who, `tool:edit:${next}`, card);
  w.slack.triggers.clear();
  const before = w.slack.messages.length;
  await w.interact(late);
  await until(() => w.slack.messages.length > before);
  assert.match(w.slack.messages.at(-1).text, /went wrong|try again/i);
  assert.equal(w.slack.views.length, 1);
  assert.deepEqual(card.edits, [], 'the card stays as it is');
});
