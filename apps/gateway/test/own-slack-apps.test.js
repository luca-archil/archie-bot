// Bots with their own Slack app, with the real adapter on a fake Slack: connections follow the table, only the owner is heard, and tokens
// that stopped working are marked.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { migrateUp } from '@archie/db';
import { OWN_SCOPES, ownTokenName, packTokens } from '@archie/slack';
import { createFakeSlack } from '@archie/slack/fake';
import { createFakeSocket } from '@archie/slack/fake-socket';
import { asService, openTestDb } from '../../../packages/db/test/helpers.js';
import { manageOwnSlackApps } from '../src/own-slack-apps.js';
import { createRouter, NOT_YOURS } from '../src/router.js';
import { toolPress } from '../src/presses/tool.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());
const until = async (ok, what) => { for (let i = 0; i < 300; i++) { if (await ok()) return; await new Promise((r) => { setTimeout(r, 10); }); } assert.fail(`never: ${what}`); };
let n = 0;
async function world(t, { routed = false } = {}) {
  n += 1;
  await db.query('DELETE FROM bot_slack_apps');
  const slack = createFakeSlack({ appId: `AOWN${n}`, teamId: 'T1' });
  slack.scopes = [...OWN_SCOPES];
  const socket = await createFakeSocket(slack).start();
  const { rows: [user] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
  await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'slack', 'T1', $2)", [user.id, `UME${n}`]);
  const { rows: [bot] } = await db.query("INSERT INTO bots (user_id, name, job, ready_at) VALUES ($1, 'notes', 'x', now()) RETURNING id", [user.id]);
  const auth = await (await socket.fetch('https://slack.com/api/auth.test', { headers: { authorization: `Bearer ${slack.botToken}` }, body: '' })).json();
  await db.query("INSERT INTO bot_slack_apps (bot_id, user_id, app_id, team_id, bot_user_id, app_name, version) VALUES ($1, $2, $3, 'T1', $4, 'Notes', 1)", [bot.id, user.id, slack.appId, auth.user_id]);
  const w = { user, bot, me: `UME${n}`, slack, socket, dms: [], heard: [], logged: [], gen: 1, wait: false };
  w.via = `slack:${slack.appId}`;
  w.surfaces = { slack: { dm: async (to, text, { check }) => { await check(); w.dms.push([to.workspaceId, to.externalUserId, text]); } } };
  w.vault = { get: async (k) => {
    if (w.wait) throw Object.assign(new Error('wait'), { name: 'ProjectionUnavailable' });
    return k === ownTokenName({ userId: user.id, botId: bot.id, appId: slack.appId, gen: w.gen }) ? packTokens({ botToken: slack.botToken, appToken: socket.appToken }) : null;
  } };
  w.now = Date.now();
  w.m = manageOwnSlackApps({ db: asService(db, 'gateway'), vault: w.vault, surfaces: w.surfaces, origin: 'https://archie.example', route: routed ? createRouter({ db, surfaces: w.surfaces, allowed: () => true, botsOn: true, origin: 'https://archie.example', log: () => {}, ...(Array.isArray(routed) && { presses: routed }) }) : async (m) => { w.heard.push(m); return {}; }, log: (...a) => w.logged.push(a),
    pollMs: 3_600_000, now: () => w.now, fetch: socket.fetch, live: { trusted: socket.trusted, waitMs: 5 } });
  w.status = async () => (await db.query('SELECT status FROM bot_slack_apps WHERE bot_id = $1', [bot.id])).rows[0];
  t.after(async () => { await w.m.stop(); await socket.stop(); });
  return w;
}

const switchOn = async (w, on) => assert.equal((await asService(db, 'web').query('SELECT slack_app_channels($1, $2, 1, $3) AS n', [w.user.id, w.bot.id, on])).rows[0].n, 1);

test('own Slack app: connected once, hears only its owner, and closes when it is unlinked', async (t) => {
  const w = await world(t);
  await w.m.tick();
  await w.m.tick();
  await until(() => w.socket.connections() === 1, 'connected');
  assert.ok(w.surfaces[w.via]);
  w.socket.deliver(w.slack.dmFrom('USTRANGER', 'let me in'));
  w.socket.deliver(w.slack.dmFrom(w.me, 'hello'));
  await until(() => w.heard.length && !w.socket.pending.size, 'heard');
  assert.deepEqual(w.heard.map((m) => [m.text, m.via, m.botId, m.userId, m.gen, m.workspaceId]), [['hello', w.via, w.bot.id, w.user.id, 1, 'T1']]);
  assert.equal(w.socket.opened, 1, 'one connection, however often it looks');
  await db.query('SELECT slack_bot_unlink($1, $2)', [w.user.id, w.bot.id]);
  w.socket.deliver(w.slack.dmFrom(w.me, 'still there?'));
  await w.m.tick();
  await until(() => w.socket.connections() === 0, 'closed');
  assert.equal(w.surfaces[w.via], undefined);
  assert.equal(w.heard.length, 1, 'nothing is heard after the unlink');
  assert.equal(w.dms.length, 0);
});

test('own Slack app: an owner who has to sign in gets the link in their own messages with that bot, never in the channel they mentioned it in', async (t) => {
  const w = await world(t, { routed: true });
  await w.m.tick();
  await until(() => w.socket.connections() === 1, 'connected');
  const links = () => w.slack.messages.filter((m) => /https:\/\/archie\.example\//.test(m.text));
  w.socket.deliver(w.slack.dmFrom(w.me, 'hello'));
  await until(() => links().length === 1, 'the first link');
  await switchOn(w, true);
  w.socket.deliver(w.slack.mention(w.me, 'hello'));
  await until(() => links().length === 2, 'the second link');
  assert.ok(links().every((m) => m.channel.startsWith('D')));
  assert.equal(w.dms.length, 0, 'not through the shared archie');
});

test('own Slack app: what the gateway says through it comes with the bot\'s picture too, also when only one person sees it', async (t) => {
  const w = await world(t, { routed: true });
  const picture = 'ab'.repeat(16);
  await db.query('UPDATE bots SET avatar_id = $2, avatar_png = $3 WHERE id = $1', [w.bot.id, picture, Buffer.from('png')]);
  await w.m.tick();
  await until(() => w.socket.connections() === 1, 'connected');
  await switchOn(w, true);
  w.socket.deliver(w.slack.mention(w.me, 'hello'));
  await until(() => w.slack.messages.length === 2, 'the link, and a word in the channel');
  const posts = w.slack.calls.filter(([m]) => m.startsWith('chat.post'));
  assert.deepEqual(posts.map(([m]) => m), ['chat.postMessage', 'chat.postEphemeral']);
  for (const [, b] of posts) assert.deepEqual([b.icon_url, b.username], [`https://archie.example/avatar/${picture}.png`, undefined]);
  assert.equal(posts[1][1].user, w.me);
});

test('own Slack app: a mention in a channel counts only while its owner has channels switched on, for that installation, and only from them', async (t) => {
  const w = await world(t);
  await w.m.tick();
  await until(() => w.socket.connections() === 1, 'connected');
  const mention = async (who, text) => { w.socket.deliver(w.slack.mention(who, text)); await until(() => !w.socket.pending.size, `given back: ${text}`); };
  await mention(w.me, 'off');
  assert.equal(w.heard.length, 0, 'off at first');
  await switchOn(w, true);
  await mention('USTRANGER', 'let me in');
  await mention(w.me, 'on');
  assert.deepEqual(w.heard.map((m) => [m.text, m.private]), [['on', false]], 'at once, on the connection there is');
  await switchOn(w, false);
  await mention(w.me, 'off again');
  assert.equal(w.heard.length, 1);
});

test('own Slack app: with channels off and every other switch on, a mention by its owner or somebody else is not heard, and nothing is kept or looked at', async (t) => {
  const w = await world(t);
  await db.query("UPDATE bots SET read_channels = true, guest_tools = '{web_search,linear}' WHERE id = $1", [w.bot.id]);
  await db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version, guests, joins) VALUES ($1, $2, $3, $3, 'App', 1, true, true)", [w.bot.id, w.user.id, String(777777777777777000n + BigInt(n))]);
  await w.m.tick();
  await until(() => w.socket.connections() === 1, 'connected');
  const mention = async (who, text) => { w.socket.deliver(w.slack.mention(who, text)); await until(() => !w.socket.pending.size, `given back: ${text}`); };
  await switchOn(w, true);
  await db.query('UPDATE bot_slack_apps SET guests = true, joins = true WHERE bot_id = $1', [w.bot.id]);
  await mention(w.me, 'on');
  assert.deepEqual(w.heard.map((m) => m.text), ['on']);
  await switchOn(w, false);
  await db.query('UPDATE bot_slack_apps SET guests = true, joins = true WHERE bot_id = $1', [w.bot.id]); // even then
  await mention(w.me, 'off');
  await mention('USTRANGER', 'off');
  assert.equal(w.heard.length, 1);
  for (const table of ['guest_messages', 'join_looks']) assert.equal((await db.query(`SELECT count(*)::int AS n FROM ${table} WHERE bot_id = $1`, [w.bot.id])).rows[0].n, 0, table);
});

test('own Slack app: others are heard in a channel once the owner lets them, and only the database gets their message', async (t) => {
  const w = await world(t);
  await db.query('UPDATE users SET claude_signed_in = true WHERE id = $1', [w.user.id]);
  await w.m.tick();
  await until(() => w.socket.connections() === 1, 'connected');
  const deliver = async (e) => { w.socket.deliver(e); await until(() => !w.socket.pending.size, 'given back'); };
  const kept = async () => (await db.query('SELECT guest, text, gen, guests_rev, reply_to FROM guest_messages WHERE bot_id = $1 ORDER BY created_at', [w.bot.id])).rows;
  const others = async (on) => assert.equal((await asService(db, 'web').query('SELECT slack_app_guests($1, $2, 1, $3) AS n', [w.user.id, w.bot.id, on])).rows[0].n, 1);
  await switchOn(w, true);
  await deliver(w.slack.mention('UOTHER', 'not yet'));
  assert.equal((await kept()).length, 0, 'channels alone are not enough');
  await others(true);
  w.slack.scopes.push('channels:read');
  await deliver(w.slack.dmFrom('UOTHER', 'in private'));
  await deliver(w.slack.mention('UOTHER', 'hello', { thread_ts: '1.5' }));
  await deliver(w.slack.mention(w.me, 'mine'));
  const [g, ...more] = await kept();
  assert.equal(more.length, 0);
  assert.deepEqual([g.guest, g.text, g.gen, g.guests_rev], ['UOTHER', 'hello', 1, 1]);
  assert.deepEqual(g.reply_to, { surface: 'slack', workspaceId: 'T1', channelId: 'C1', threadId: '1.5', via: w.via, react: { channelId: 'C1', messageId: w.slack.said.find((m) => m.text.endsWith('hello')).ts }, botId: w.bot.id, userId: w.user.id, gen: 1 });
  assert.deepEqual(w.heard.map((m) => m.text), ['mine'], 'nothing of theirs reaches the router');
  assert.equal(w.dms.length + w.slack.messages.length, 0);
  await switchOn(w, false);
  await switchOn(w, true);
  await deliver(w.slack.mention('UOTHER', 'still there?'));
  assert.equal((await kept()).length, 1, 'off with channels, and not on again with them');
});

test('own Slack app: people talking are looked in on once the owner lets it join in, and none of their words are kept', async (t) => {
  const w = await world(t);
  await db.query('UPDATE users SET claude_signed_in = true WHERE id = $1', [w.user.id]);
  await switchOn(w, true);
  await w.m.tick();
  await until(() => w.socket.connections() === 1, 'connected');
  const say = async (text, more) => { w.socket.deliver(w.slack.event({ type: 'message', channel_type: 'channel', channel: 'C1', user: 'UOTHER', text, ...more })); await until(() => !w.socket.pending.size, 'given back'); };
  const looks = async () => (await db.query('SELECT place, gen, joins_rev, reply_to FROM join_looks WHERE bot_id = $1 ORDER BY created_at, place', [w.bot.id])).rows;
  const joins = async (on) => assert.equal((await asService(db, 'web').query('SELECT slack_app_joins($1, $2, 1, $3) AS n', [w.user.id, w.bot.id, on])).rows[0].n, 1);
  await say('off at first');
  await joins(true);
  await w.m.tick();
  await say('secret words', { ts: '5.1' });
  await until(async () => (await looks()).length === 1, 'a look');
  await say('and more', { ts: '5.2' });
  await say('in a thread', { ts: '5.4', thread_ts: '5.3' });
  await say('mine', { user: w.me });
  await until(async () => (await looks()).length === 2, 'one for each place');
  const [one, two] = await looks();
  assert.deepEqual(one, { place: 'C1', gen: 1, joins_rev: 1, reply_to: { surface: 'slack', workspaceId: 'T1', channelId: 'C1', threadId: '5.1', via: w.via, react: { channelId: 'C1', messageId: '5.1' }, botId: w.bot.id, userId: w.user.id, gen: 1 } });
  assert.deepEqual([two.place, two.reply_to.threadId], ['C1:5.3', '5.3']);
  assert.ok(!/secret words|in a thread/.test(JSON.stringify([await looks(), w.logged])));
  assert.deepEqual([w.heard, w.slack.messages, w.dms, w.logged.filter(([what]) => /could not/.test(what))], [[], [], [], []], 'not a message to the router');
  await joins(false); // the gateway has not looked again: the database says no
  w.now += 60_000;
  await say('elsewhere', { channel: 'C2' });
  await joins(true);
  await switchOn(w, false);
  await w.m.tick();
  await say('elsewhere', { channel: 'C3' });
  assert.equal((await looks()).length, 2, 'off, and off with channels');
});

test('own Slack app: let in as somebody else, a message never reaches the router, also when its sender has just become the owner', async (t) => {
  const w = await world(t);
  await db.query('UPDATE users SET claude_signed_in = true WHERE id = $1', [w.user.id]);
  await switchOn(w, true);
  await asService(db, 'web').query('SELECT slack_app_guests($1, $2, 1, true)', [w.user.id, w.bot.id]);
  w.slack.scopes.push('channels:read');
  await w.m.tick();
  await until(() => w.socket.connections() === 1, 'connected');
  const kept = async () => (await db.query('SELECT count(*)::int AS n FROM guest_messages WHERE bot_id = $1', [w.bot.id])).rows[0].n;
  const { fetch } = w.slack;
  let linked = 0;
  w.slack.fetch = async (url, init) => {
    // After it was let in as somebody else, and before the gateway looks at who it is from.
    if (url.endsWith('/conversations.info') && !linked++) await db.query("UPDATE identities SET external_user_id = $2 WHERE user_id = $1 AND surface = 'slack'", [w.user.id, `UNEW${w.me}`]);
    return fetch(url, init);
  };
  w.socket.deliver(w.slack.mention(`UNEW${w.me}`, 'in between'));
  await until(() => linked && !w.socket.pending.size, 'given back');
  assert.deepEqual([w.heard.length, await kept()], [0, 0]);
  w.socket.deliver(w.slack.mention(`UNEW${w.me}`, 'now mine'));
  await until(() => w.heard.length === 1, 'heard as the owner');
  assert.deepEqual([w.heard[0].text, w.heard[0].guest, await kept(), linked], ['now mine', undefined, 0, 1]);
});

test('own Slack app: new tokens replace the connection', async (t) => {
  const w = await world(t);
  await w.m.tick();
  await until(() => w.socket.connections() === 1, 'connected');
  const old = w.surfaces[w.via];
  w.gen = 2;
  await db.query('UPDATE bot_slack_apps SET version = 2 WHERE bot_id = $1', [w.bot.id]);
  await w.m.tick();
  await until(() => w.socket.opened === 2 && w.socket.connections() === 1, 'connected again');
  assert.notEqual(w.surfaces[w.via], old);
  assert.equal((await w.status()).status, 'ok');
});

test('own Slack app: tokens Slack refuses are marked, and nobody is written to', async (t) => {
  const w = await world(t);
  w.socket.errors['auth.test'] = 'token_revoked';
  await w.m.tick();
  await until(async () => (await w.status()).status === 'broken', 'broken');
  await w.m.tick();
  assert.deepEqual([w.dms.length, w.slack.messages.length], [0, 0]);
  assert.equal(w.surfaces[w.via], undefined);
});

test('own Slack app: a copy of the tokens that is not there yet is waited for, never called broken', async (t) => {
  const w = await world(t);
  w.wait = true;
  await w.m.tick();
  assert.equal((await w.status()).status, 'ok');
  w.wait = false;
  await w.m.tick();
  assert.equal(w.surfaces[w.via], undefined, 'not at once');
  w.now += 6_000;
  await w.m.tick();
  await until(() => w.socket.connections() === 1, 'connected');
});

test('own Slack app: a rule is set off by whoever mentions the bot, once for each message, and lets nobody in', async (t) => {
  const w = await world(t);
  await db.query(`UPDATE bots SET home_channel = '{"surface":"slack"}' WHERE id = $1`, [w.bot.id]);
  await w.m.tick();
  await until(() => w.socket.connections() === 1, 'connected');
  const deliver = async (e) => { w.socket.deliver(e); await until(() => !w.socket.pending.size, 'given back'); };
  const add = async (words, who = 'anyone') => (await db.query("INSERT INTO triggers (bot_id, kind, spec) VALUES ($1, 'rule', $2) RETURNING id", [w.bot.id, JSON.stringify({ on: 'mention', who, words, do: 'message' })])).rows[0].id;
  const runs = async () => (await db.query("SELECT * FROM runs WHERE user_id = $1 AND trigger_kind = 'rule' ORDER BY created_at", [w.user.id])).rows;
  const guests = async () => (await db.query('SELECT 1 FROM guest_messages WHERE bot_id = $1', [w.bot.id])).rows.length;
  await switchOn(w, true);
  w.slack.scopes.push('channels:read');
  await deliver(w.slack.mention('UOTHER', 'a refund before there is a rule'));
  const id = await add(['refund']);
  const event = w.slack.mention('UOTHER', 'can I get a Refund?');
  await deliver(event);
  await deliver(event); // Slack sends it again
  await deliver(w.slack.mention('UOTHER', 'nothing to refunds here'));
  await deliver(w.slack.dmFrom('UOTHER', 'refund, in private'));
  const [run, ...more] = await runs();
  assert.equal(more.length, 0);
  assert.equal(run.trigger_id, id);
  assert.deepEqual([run.event.news.text, run.event.news.own, run.event.news.to.via, run.event.news.to.channelId], ['can I get a Refund?', false, w.via, 'C1']);
  assert.equal(await guests(), 0, 'who set it off isn\'t let in');
  assert.equal(w.heard.length + w.dms.length + w.slack.messages.length, 0, 'and gets no answer');
  await add([], 'others');
  await deliver(w.slack.mention(w.me, 'my own refund'));
  assert.deepEqual((await runs()).map((r) => r.event.news.own), [false, true], 'the owner\'s own counts, where the rule says anyone');
  assert.deepEqual(w.heard.map((m) => m.text), ['my own refund'], 'and is answered as ever');
  await db.query('UPDATE users SET claude_signed_in = true WHERE id = $1', [w.user.id]); // a rule went without
  assert.equal((await asService(db, 'web').query('SELECT slack_app_guests($1, $2, 1, true) AS n', [w.user.id, w.bot.id])).rows[0].n, 1);
  await deliver(w.slack.mention('UOTHER', 'hello'));
  assert.equal(await guests(), 1, 'let in, they are heard as well');
  assert.equal((await runs()).length, 3);
  await switchOn(w, false);
  await deliver(w.slack.mention('UOTHER', 'refund'));
  assert.equal((await runs()).length, 3, 'with channels off no rule reads one');
});

test('own Slack app: a rule on every message is set off once by each, also when Slack sends it again or the database was away, and by nothing else', async (t) => {
  const w = await world(t);
  await db.query(`UPDATE bots SET home_channel = '{"surface":"slack"}' WHERE id = $1`, [w.bot.id]);
  await switchOn(w, true);
  w.slack.scopes.push('channels:read');
  await w.m.tick();
  await until(() => w.socket.connections() === 1, 'connected');
  const deliver = async (e) => { w.socket.deliver(e); await until(() => !w.socket.pending.size, 'given back'); };
  const say = (user, text, more) => w.slack.event({ type: 'message', channel_type: 'channel', channel: 'C1', user, text, ts: w.slack.ts(), ...more });
  const add = async (spec) => (await db.query("INSERT INTO triggers (bot_id, kind, spec) VALUES ($1, 'rule', $2) RETURNING id", [w.bot.id, JSON.stringify({ who: 'anyone', words: ['refund'], do: 'message', ...spec })])).rows[0].id;
  const runs = async () => (await db.query("SELECT trigger_id, event FROM runs WHERE user_id = $1 AND trigger_kind = 'rule' ORDER BY created_at", [w.user.id])).rows;
  const mention = await add({ on: 'mention' });
  await w.m.tick();
  await deliver(say('UOTHER', 'a refund'));
  assert.equal((await runs()).length, 0, 'a rule on what is written to the bot is not for this');
  // By a topic as well: heard the same, and set apart until that is judged.
  const topic = await add({ on: 'channel-about', app: 'slack', about: 'late parcels' });
  await w.m.tick();
  await deliver(say('UOTHER', 'a refund for my parcel'));
  assert.deepEqual((await runs()).map((r) => [r.trigger_id, r.event.news.text, r.event.news.unjudged.text]), [[topic, undefined, 'a refund for my parcel']]);
  await db.query("DELETE FROM runs WHERE user_id = $1 AND trigger_kind = 'rule'", [w.user.id]);
  await db.query('DELETE FROM triggers WHERE id = $1', [topic]);
  // One that passes it on: the same, in a place of its own.
  const on = await add({ on: 'channel-pass', app: 'slack', do: 'pass', bot: { id: w.bot.id, name: 'x' } });
  await w.m.tick();
  await deliver(say('UOTHER', 'a refund for her'));
  assert.deepEqual((await runs()).map((r) => [r.trigger_id, r.event.news.text, r.event.news.passing.text]), [[on, undefined, 'a refund for her']]);
  await db.query("DELETE FROM runs WHERE user_id = $1 AND trigger_kind = 'rule'", [w.user.id]);
  await db.query('DELETE FROM triggers WHERE id = $1', [on]);
  const every = await add({ on: 'channel', app: 'slack' });
  await w.m.tick();
  const one = say('UOTHER', 'a refund, please');
  await deliver(one);
  await deliver(one);
  await deliver(say('UOTHER', 'refunds'));
  await deliver(say('UOTHER', 'refund', { channel_type: 'mpim', channel: 'G2' }));
  assert.deepEqual((await runs()).map((r) => [r.trigger_id, r.event.news.text, r.event.news.own, r.event.news.to.channelId]), [[every, 'a refund, please', false, 'C1']]);
  await deliver(say(w.me, 'my refund'));
  assert.equal((await runs())[1].event.news.own, true, 'the owner is known by who wrote it');
  // While the database can't take it, it isn't given back to Slack, which sends it again.
  await db.query('ALTER FUNCTION rule_fire RENAME TO rule_fire_away');
  const late = say('UOTHER', 'a late refund');
  try {
    w.socket.deliver(late);
    await until(() => w.logged.some(([what]) => what === 'rule not carried out'), 'tried');
  } finally { await db.query('ALTER FUNCTION rule_fire_away RENAME TO rule_fire'); }
  assert.deepEqual([w.socket.pending.size, (await runs()).length], [1, 2]);
  w.socket.pending.clear();
  await deliver(late);
  assert.equal((await runs())[2].event.news.text, 'a late refund');
  // A mention comes as two events: as one to the bot, and as a message like any other.
  const ts = w.slack.ts();
  await deliver(w.slack.event({ type: 'app_mention', channel: 'C1', user: 'UOTHER', user_team: 'T1', text: '<@UOWN> refund', ts }));
  await deliver(say('UOTHER', '<@UOWN> refund', { ts }));
  assert.deepEqual((await runs()).slice(3).map((r) => r.trigger_id).sort(), [mention, every].sort(), 'each rule once');
  // A name is found the same, whoever wrote it and whether or not the bot is mentioned as well.
  const kim = await add({ on: 'channel', app: 'slack', words: ['Kim'] });
  w.slack.names.U9 = 'Kim';
  for (const [user, text] of [[w.me, '<@UOWN> ask <@U9>'], ['UOTHER', '<@UOWN> ask <@U9>'], [w.me, 'ask <@U9>']]) {
    const e = { channel: 'C1', user, user_team: 'T1', text, ts: w.slack.ts() };
    const n = (await runs()).length;
    if (text.startsWith('<@UOWN>')) await deliver(w.slack.event({ type: 'app_mention', ...e }));
    await deliver(w.slack.event({ type: 'message', channel_type: 'channel', ...e }));
    const [run, ...more] = (await runs()).slice(n);
    assert.deepEqual([run?.trigger_id, more.length], [kim, 0], `${user} ${text}`);
    assert.match(run.event.news.text, /ask @Kim$/);
  }
  assert.ok(w.heard.every((m) => !('whole' in m)) && w.heard.length === 1, 'the bot hears its owner as ever');
  w.heard.length = 0;
  await db.query('DELETE FROM runs WHERE trigger_id = $1', [kim]);
  await db.query('DELETE FROM triggers WHERE id = $1', [kim]);
  // In a channel shared with another company neither way of hearing it sets this one off; the rule on what is written to the bot is as before, and a set reply is never sent there.
  const { rows: [{ id: answers }] } = await db.query("INSERT INTO triggers (bot_id, kind, spec) VALUES ($1, 'rule', $2) RETURNING id", [w.bot.id, { on: 'mention', who: 'anyone', words: ['refund'], do: 'reply', reply: 'Write to Ana' }]);
  const [shared, before] = [w.slack.ts(), (await runs()).length];
  const inShared = (e) => w.slack.event({ channel: 'C1', user: 'UOTHER', user_team: 'T1', text: '<@UOWN> refund', ts: shared, ...e }, { is_ext_shared_channel: true });
  await deliver(inShared({ type: 'message', channel_type: 'channel', text: 'refund' }));
  assert.equal((await runs()).length, before);
  await deliver(inShared({ type: 'app_mention' }));
  assert.deepEqual((await runs()).slice(before).map((r) => r.trigger_id), [mention]);
  await db.query('DELETE FROM triggers WHERE id = $1', [answers]);
  assert.equal(w.heard.length + w.dms.length + w.slack.messages.length, 0, 'nobody is let in or answered');
  assert.equal((await db.query('SELECT 1 FROM guest_messages WHERE bot_id = $1', [w.bot.id])).rows.length, 0);
  await switchOn(w, false); // before the next look
  await deliver(say('UOTHER', 'refund'));
  assert.equal((await runs()).length, 6, 'with channels off no rule reads one');
});

test('own Slack app: its owner answers a waiting request on the card only they see in the channel; nobody else, no other button, and nothing once the app is gone', async (t) => {
  const w = await world(t, { routed: [toolPress] });
  await switchOn(w, true);
  await w.m.tick();
  await until(() => w.socket.connections() === 1, 'connected');
  const one = async (sql, p) => (await db.query(sql, p)).rows[0];
  await db.query("INSERT INTO owner_dms (user_id, surface, workspace_id, external_user_id, channel_id, app) VALUES ($1, 'slack', 'T1', $2, 'D1', 'A')", [w.user.id, w.me]);
  const place = { surface: 'slack', workspaceId: 'T1', externalUserId: w.me, channelId: 'C1', threadId: '1.0', via: w.via, gen: 1, botId: w.bot.id, userId: w.user.id };
  const waiting = async () => {
    const run = await one("INSERT INTO runs (user_id, bot_id, trigger_kind, status, reply_to) VALUES ($1, $2, 'message', 'queued', $3) RETURNING id", [w.user.id, w.bot.id, JSON.stringify(place)]);
    const c = await one("INSERT INTO connections (user_id, provider, secret_ref) VALUES ($1, $2, 'x') RETURNING id", [w.user.id, `p${Math.random().toString(36).slice(2)}`]);
    const a = await one(`INSERT INTO tool_approvals (user_id, bot_id, run_id, connection_id, tool, args_json, digest, expires_at, card_surface, card_workspace, card_actor, card_ref, card_dm, shown)
      SELECT $1, $2, $3, $4, 'write_note', '{"title":"Fix it"}', 'd', now() + interval '5 minutes', 'slack', 'T1', $5, '{"channelId":"D1","messageId":"1"}', d.verif, '{"name":"keyed","host":"notes.example.com"}'
      FROM owner_dms d WHERE d.user_id = $1 RETURNING id`, [w.user.id, w.bot.id, run.id, c.id, w.me]);
    const { key } = await one('INSERT INTO tool_notes (approval_id, user_id, place) VALUES ($1, $2, $3) RETURNING key', [a.id, w.user.id, JSON.stringify(place)]);
    await w.surfaces[w.via].cardAlone(place, 'Fix it?', [{ action: `tool:in-ok:${a.id}:${key}`, label: 'Allow once' }, { action: `tool:in-no:${a.id}:${key}`, label: 'Decline' }]);
    const card = w.slack.messages.at(-1);
    return { id: a.id, card, press: (who, what, text) => { w.socket.press(w.slack.press(who, card.blocks.at(-1).elements?.[what === 'ok' ? 0 : 1].action_id ?? what, card)); return until(() => text.test(card.text), `${what}: ${card.text}`); } };
  };
  const status = async (id) => (await one('SELECT status FROM tool_approvals WHERE id = $1', [id])).status;
  for (const [what, is] of [['ok', 'approved'], ['no', 'declined']]) {
    const a = await waiting();
    await a.press(w.me, what, /^(?!Fix|One moment)/);
    assert.equal(await status(a.id), is);
  }
  // Somebody else with archie in the same workspace.
  const kim = `UKIM${n}`;
  await db.query("WITH u AS (INSERT INTO users DEFAULT VALUES RETURNING id) INSERT INTO identities (user_id, surface, workspace_id, external_user_id) SELECT id, 'slack', 'T1', $1 FROM u", [kim]);
  w.slack.press(w.me, 'x', { channel: 'C1', ts: '1' });
  const b = await waiting();
  await b.press(kim, 'ok', new RegExp(NOT_YOURS.slice(0, 12)));
  assert.equal(await status(b.id), 'pending');
  const c = await waiting();
  w.socket.press(w.slack.press(w.me, `tool:ok:${c.id}`, c.card));
  await until(() => !w.socket.pending.size, 'given back');
  await new Promise((r) => { setTimeout(r, 50); });
  assert.deepEqual([await status(c.id), c.card.text], ['pending', 'Fix it?'], 'a card of the shared archie is not answered through somebody\'s own app');
  const d = await waiting();
  await switchOn(w, false);
  await d.press(w.me, 'ok', /^(?!Fix|One moment)/);
  assert.equal(await status(d.id), 'pending', 'it doesn\'t answer in channels any more');
  await switchOn(w, true);
  await db.query('UPDATE bot_slack_apps SET version = 2 WHERE bot_id = $1', [w.bot.id]);
  w.socket.press(w.slack.press(w.me, c.card.blocks.at(-1).elements[0].action_id, c.card));
  await new Promise((r) => { setTimeout(r, 200); });
  assert.deepEqual([await status(c.id), c.card.text], ['pending', 'Fix it?'], 'the app was changed');
  assert.equal(w.heard.length, 0);
});

test('own Slack app: in a channel it is silent in nobody is heard, its owner neither; elsewhere and in their own messages it goes on', async (t) => {
  const w = await world(t);
  await w.m.tick();
  await until(() => w.socket.connections() === 1, 'connected');
  await switchOn(w, true);
  w.slack.scopes.push('channels:read');
  await db.query('UPDATE users SET claude_signed_in = true WHERE id = $1', [w.user.id]);
  await db.query(`UPDATE bots SET home_channel = '{"surface":"slack"}' WHERE id = $1`, [w.bot.id]);
  await asService(db, 'web').query('SELECT slack_app_guests($1, $2, 1, true)', [w.user.id, w.bot.id]);
  await db.query("INSERT INTO triggers (bot_id, kind, spec) VALUES ($1, 'rule', $2)", [w.bot.id, { on: 'mention', who: 'anyone', words: ['refund'], do: 'message' }]);
  const mention = async (who, text) => { const e = w.slack.mention(who, text); w.socket.deliver(e); await until(() => !w.socket.pending.size, `given back: ${text}`); return 'C1'; };
  const kept = async () => (await db.query("SELECT (SELECT count(*)::int FROM runs WHERE bot_id = $1) AS runs, (SELECT count(*)::int FROM guest_messages WHERE bot_id = $1) AS guests", [w.bot.id])).rows[0];
  const channel = await mention(w.me, 'before');
  await mention('UANY', 'a refund');
  const before = await kept();
  assert.deepEqual([w.heard.length, before], [1, { runs: 1, guests: 1 }], 'control: all of them are heard');
  await db.query("INSERT INTO quiet_channels (bot_id, surface, channel_id, name) VALUES ($1, 'slack', $2, 'general')", [w.bot.id, channel]);
  await mention(w.me, 'my refund');
  await mention('UANY', 'another refund');
  assert.deepEqual([w.heard.length, await kept()], [1, before]);
  w.socket.deliver(w.slack.dmFrom(w.me, 'in private'));
  await until(() => w.heard.length === 2, 'direct messages');
  await db.query('DELETE FROM quiet_channels WHERE bot_id = $1', [w.bot.id]);
  await mention(w.me, 'after');
  assert.equal(w.heard.length, 3);
  // Silent in new ones: the same, until its owner lets it into that one.
  await db.query("INSERT INTO quiet_new (bot_id, surface, known) VALUES ($1, 'slack', '{C77}')", [w.bot.id]);
  const then = await kept();
  await mention(w.me, 'a new channel');
  await mention('UANY', 'a refund in a new channel');
  assert.deepEqual([w.heard.length, await kept()], [3, then]);
  w.socket.deliver(w.slack.dmFrom(w.me, 'in private again'));
  await until(() => w.heard.length === 4, 'direct messages');
  await db.query('UPDATE quiet_new SET known = known || $2::text WHERE bot_id = $1', [w.bot.id, channel]);
  await mention(w.me, 'let in');
  assert.equal(w.heard.length, 5);
});
