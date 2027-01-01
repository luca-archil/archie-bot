// Bots with their own Discord app: connections follow the table, a refused token is marked and told once, the profile follows the bot.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { defaultPictureId, migrateUp, startPeople } from '@archie/db';
import { createDiscord, tokenName } from '@archie/discord';
import { createFakeDiscord } from '../../../packages/discord/src/fake-discord.js';
import { createRouter, NOT_YOURS } from '../src/router.js';
import { toolPress } from '../src/presses/tool.js';
import { wakesPress } from '../src/presses/wakes.js';
import { manageOwnApps } from '../src/own-apps.js';
import { asService, openTestDb } from '../../../packages/db/test/helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());
let n = 0;
async function world({ withApp = true } = {}) {
  n += 1;
  await db.query('DELETE FROM bot_discord_apps'); // the manager looks at them all
  const { rows: [user] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
  await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'discord', '', $2)", [user.id, `90000${n}`]);
  const { rows: [bot] } = await db.query("INSERT INTO bots (user_id, name, job, display_name, ready_at) VALUES ($1, $2, 'x', 'Scout Bot', now()) RETURNING id", [user.id, `scout${n}`]);
  const appId = `55500000000000${String(n).padStart(4, '0')}`;
  const ref = tokenName({ userId: user.id, botId: bot.id, appId, gen: 1 });
  if (withApp) await db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, sync_profile, version) VALUES ($1, $2, $3, $4, 'App', true, 1)", [bot.id, user.id, appId, `66${appId}`]);
  const w = { user, bot, appId, ref, made: [], stopped: [], profiles: [], dms: [], surfaces: {}, logged: [], token: 'sekret-value-1', nameError: null };
  w.vault = { get: async (k) => (k === tokenName({ userId: user.id, botId: bot.id, appId, gen: w.gen ?? 1 }) ? w.token : null) };
  w.make = (o) => {
    const surface = { opts: o, listen: async (hear) => { w.made.push({ ...o, hear }); return async () => { w.stopped.push(o.appId); }; }, profile: async (p) => { if (w.nameError && p.name) throw w.nameError; w.profiles.push(p); }, hasPicture: async () => w.hasPicture };
    return surface;
  };
  w.surfaces.discord = { dm: async (to, text) => { w.dms.push([to.externalUserId, text]); } };
  w.db = asService(db, 'gateway');
  w.manager = () => manageOwnApps({ db: w.db, vault: w.vault, surfaces: w.surfaces, route: async () => ({}), log: (...a) => w.logged.push(a), make: w.make, pollMs: 3_600_000, allowed: (who) => w.allowed?.(who) ?? true });
  return w;
}

test('an app is connected once, its surface is found by discord:<id>, and removing or changing its token follows', async (t) => {
  const w = await world();
  const m = w.manager();
  t.after(() => m.stop());
  await m.tick();
  await m.tick();
  assert.equal(w.made.length, 1, 'one connection, however often it looks');
  assert.deepEqual([w.made[0].own.botId, w.made[0].own.userId, w.made[0].own.gen, typeof w.made[0].own.fence], [w.bot.id, w.user.id, 1, 'function']);
  assert.ok(w.surfaces[`discord:${w.appId}`]);
  w.gen = 2;
  await db.query('UPDATE bot_discord_apps SET version = version + 1 WHERE bot_id = $1', [w.bot.id]);
  await m.tick();
  assert.equal(w.made.length, 2, 'a new token starts a new connection');
  assert.deepEqual(w.stopped, [w.appId], 'the old one was closed');
  await db.query('DELETE FROM bot_discord_apps WHERE bot_id = $1', [w.bot.id]);
  await m.tick();
  assert.equal(w.surfaces[`discord:${w.appId}`], undefined);
  assert.equal(w.stopped.length, 2);
});

test('the bot\'s name is set on the app once, and again only when it changes', async (t) => {
  const w = await world();
  const m = w.manager();
  t.after(() => m.stop());
  await m.tick();
  await m.tick();
  assert.deepEqual(w.profiles, [{ name: 'Scout Bot' }]);
  assert.equal((await db.query('SELECT synced_name FROM bot_discord_apps WHERE bot_id = $1', [w.bot.id])).rows[0].synced_name, 'Scout Bot');
  await db.query("UPDATE bots SET display_name = 'Scout Two' WHERE id = $1", [w.bot.id]);
  await m.tick();
  assert.deepEqual(w.profiles.at(-1), { name: 'Scout Two' });
  assert.equal(w.profiles.length, 2);
});

test('a drawing archie gave a bot goes only to an app without a picture; one somebody chose always does', async (t) => {
  const w = await world();
  const png = (name) => Buffer.from(name);
  const give = (id, name) => db.query('UPDATE bots SET avatar_id = $2, avatar_png = $3 WHERE id = $1', [w.bot.id, id, png(name)]);
  await give(defaultPictureId(), 'given');
  const m = w.manager();
  t.after(() => m.stop());
  const pictures = () => w.profiles.filter((p) => p.png).map((p) => Buffer.from(p.png).toString());
  w.hasPicture = true;
  await m.tick();
  await m.tick();
  assert.deepEqual(pictures(), [], 'the owner set one in Discord');
  await give('a'.repeat(32), 'chosen');
  await m.tick();
  assert.deepEqual(pictures(), ['chosen']);
  w.hasPicture = false;
  await give(defaultPictureId(), 'given');
  await m.tick();
  await m.tick();
  assert.deepEqual(pictures(), ['chosen', 'given']);
});

test('when Discord limits name changes, the old name stays, the page is told, and it is not asked again at once', async (t) => {
  const w = await world();
  w.nameError = Object.assign(new Error('slow'), { slow: true });
  const m = w.manager();
  t.after(() => m.stop());
  await m.tick();
  await m.tick();
  const { rows: [row] } = await db.query('SELECT synced_name, sync_note FROM bot_discord_apps WHERE bot_id = $1', [w.bot.id]);
  assert.equal(row.synced_name, null);
  assert.equal(row.sync_note, 'name_rate_limited');
  assert.equal(w.logged.filter((l) => l[0] === 'could not set the app profile').length, 1);
});

test('a token Discord refuses marks the app broken, stops it, and tells the owner once', async (t) => {
  const w = await world();
  const m = w.manager();
  t.after(() => m.stop());
  await m.tick();
  w.made[0].live.onHopeless(4004); // does its work on its own: wait until all of it is there
  const look = async () => (await db.query('SELECT status, told FROM bot_discord_apps WHERE bot_id = $1', [w.bot.id])).rows[0];
  let row = await look();
  for (const end = Date.now() + 15_000; !(row.told && w.dms.length) && Date.now() < end; row = await look()) await new Promise((r) => { setTimeout(r, 10); });
  assert.deepEqual(row, { status: 'broken', told: true });
  assert.equal(w.surfaces[`discord:${w.appId}`], undefined);
  assert.equal(w.dms.length, 1);
  assert.ok(!w.dms[0][1].includes('sekret-value-1'));
  await m.tick();
  assert.equal(w.made.length, 1, 'a broken app is not started again');
  assert.equal(w.dms.length, 1);
});

test('a token missing from the vault marks it broken instead of connecting', async (t) => {
  const w = await world();
  w.token = null;
  const m = w.manager();
  t.after(() => m.stop());
  await m.tick();
  assert.equal(w.made.length, 0);
  assert.equal((await db.query('SELECT status FROM bot_discord_apps WHERE bot_id = $1', [w.bot.id])).rows[0].status, 'broken');
});

test('a copy of the tokens that is not there yet or is out of date is waited for: the app is not marked broken, and connects when the copy comes', async (t) => {
  const w = await world();
  const { ProjectionUnavailable } = await import('@archie/web/projection');
  let ready = false;
  const get = w.vault.get;
  w.vault = { get: async (k) => { if (!ready) throw new ProjectionUnavailable('not published yet'); return get(k); } };
  const m = w.manager();
  t.after(() => m.stop());
  await m.tick();
  assert.equal(w.made.length, 0);
  assert.equal((await db.query('SELECT status FROM bot_discord_apps WHERE bot_id = $1', [w.bot.id])).rows[0].status, 'ok', 'still installed');
  ready = true;
  await db.query('UPDATE bot_discord_apps SET status = status WHERE bot_id = $1', [w.bot.id]);
  // The first failure backs the app off for a few seconds; a manager started after it connects at once.
  const later = w.manager();
  t.after(() => later.stop());
  await later.tick();
  assert.equal(w.made.length, 1);
});

test('the profile is left alone until the owner has agreed to it', async (t) => {
  const w = await world();
  await db.query('UPDATE bot_discord_apps SET sync_profile = false WHERE bot_id = $1', [w.bot.id]);
  const m = w.manager();
  t.after(() => m.stop());
  await m.tick();
  assert.deepEqual(w.profiles, []);
});

test('only the owner is heard, in a direct message or a server, and nothing once the installation is over', async (t) => {
  const w = await world();
  const heardBy = [];
  const m = manageOwnApps({ db: asService(db, 'gateway'), vault: w.vault, surfaces: w.surfaces, route: async (x) => { heardBy.push(x); return {}; }, log: () => {}, make: w.make, pollMs: 3_600_000 });
  t.after(() => m.stop());
  await m.tick();
  const hear = w.made[0].hear;
  const base = { botId: w.bot.id, gen: 1, via: `discord:${w.appId}`, workspaceId: '', channelId: '555', kind: 'message', text: 'hi' };
  const mine = `90000${n}`;
  await hear({ ...base, externalUserId: mine, private: true });
  await hear({ ...base, externalUserId: 'x1', private: true });
  await hear({ ...base, externalUserId: mine, private: false }); // in a server
  await hear({ ...base, externalUserId: 'x1', private: false });
  await hear({ ...base, externalUserId: mine, private: true, gen: 0 });
  await hear({ ...base, externalUserId: mine, private: false, gen: 0 });
  assert.deepEqual(heardBy.map((x) => [x.externalUserId, x.private]), [[mine, true], [mine, false]]);
  const { hears } = w.made[0].own; // what the app asks before it looks anything up in a server
  assert.deepEqual([await hears(mine), await hears('x1')], ['owner', false]);
  // Unlinked in the database: the very next message is dropped, with no waiting for a cache to run out.
  await db.query("UPDATE bot_discord_apps SET status = 'disabled' WHERE bot_id = $1", [w.bot.id]);
  await hear({ ...base, externalUserId: mine, private: true });
  await hear({ ...base, externalUserId: mine, private: false });
  assert.equal(heardBy.length, 2);
});

test('an app that will not start is tried again with a backoff, not at every look', async (t) => {
  const w = await world();
  let at = 1_000;
  let tries = 0;
  w.make = () => ({ listen: async () => { tries += 1; throw new Error('no network'); } });
  const m = manageOwnApps({ db: asService(db, 'gateway'), vault: w.vault, surfaces: w.surfaces, route: async () => ({}), log: () => {}, make: w.make, pollMs: 3_600_000, now: () => at });
  t.after(() => m.stop());
  await m.tick();
  await m.tick();
  assert.equal(tries, 1);
  at += 6_000;
  await m.tick();
  assert.equal(tries, 2);
});

test('a profile write failure logs SQLSTATE without the raw database message', async (t) => {
  const w = await world();
  const secret = 'postgres://example:private-value@db.example/archie';
  const error = Object.assign(new pg.DatabaseError(secret, 0, 'error'), { code: '23514', table: 'bot_discord_apps' });
  const query = w.db.query;
  t.mock.method(w.db, 'query', (sql, params) => {
    if (sql.includes('discord_app_synced_name')) throw error;
    return query(sql, params);
  });
  const m = w.manager();
  t.after(() => m.stop());
  await m.tick();
  const fields = w.logged.find(([event]) => event === 'could not set the app profile')[1];
  assert.equal(fields.code, '23514');
  assert.equal(fields.table, 'bot_discord_apps');
  assert.ok(!JSON.stringify(w.logged).includes(secret));
});

test('an owner who may not use archie any more is not told that the app broke', async (t) => {
  for (const told of [true, false]) {
    const w = await world();
    w.token = null;
    w.allowed = () => told;
    const m = w.manager();
    t.after(() => m.stop());
    await m.tick();
    await new Promise((r) => { setTimeout(r, 30); });
    assert.equal(w.dms.length, told ? 1 : 0);
  }
});

test('others in a server: only with the switch on, never through the router, and never in a direct message', async (t) => {
  const w = await world();
  await db.query('UPDATE users SET claude_signed_in = true WHERE id = $1', [w.user.id]);
  const routed = [];
  const m = manageOwnApps({ db: w.db, vault: w.vault, surfaces: w.surfaces, route: async (x) => { routed.push(x); return {}; }, log: (...a) => w.logged.push(a), make: w.make, pollMs: 3_600_000 });
  t.after(() => m.stop());
  await m.tick();
  const [{ hear, own: { hears } }] = w.made;
  let k = 0;
  const say = (more) => hear({ botId: w.bot.id, gen: 1, via: `discord:${w.appId}`, surface: 'discord', workspaceId: '', channelId: '555', threadId: '556', react: { channelId: '555', messageId: '556' }, kind: 'message', text: '/archie delete', externalUserId: 'x1', guest: { rev: 1 }, private: false, dedupeKey: `${w.appId}:${k += 1}`, ...more });
  const kept = async () => (await db.query('SELECT guest, text, reply_to FROM guest_messages WHERE bot_id = $1 ORDER BY created_at', [w.bot.id])).rows;
  const flip = (on) => db.query('UPDATE bot_discord_apps SET guests = $2 WHERE bot_id = $1', [w.bot.id, on]);
  await say();
  assert.deepEqual([await hears('x1'), (await kept()).length], [false, 0], 'off by default');
  await flip(true);
  assert.deepEqual([await hears('x1'), await hears(`90000${n}`)], [{ rev: 1 }, 'owner']);
  assert.equal(await say(), null);
  await say({ private: true });
  await say({ guest: undefined });
  await say({ gen: 0 });
  await say({ text: '' });
  assert.deepEqual(await kept(), [{ guest: 'x1', text: '/archie delete', reply_to: { surface: 'discord', workspaceId: '', channelId: '555', threadId: '556', react: { channelId: '555', messageId: '556' }, via: `discord:${w.appId}`, botId: w.bot.id, userId: w.user.id, gen: 1 } }]);
  await db.query('DELETE FROM guest_messages');
  await say({ answered: 'Try the blue one.' });
  assert.equal((await kept())[0].reply_to.answered, 'Try the blue one.', 'what they reply to goes along');
  await db.query('DELETE FROM guest_messages');
  await say({ threadId: '557', react: { channelId: '557', messageId: '558' } });
  // Kept as heard, so the real sender knows it for a thread: when that is gone, nothing is said in the channel around it.
  const fake = await createFakeDiscord({ appId: '321' }).start();
  t.after(() => fake.stop());
  const sender = createDiscord({ ...fake, publicKey: undefined, own: { botId: w.bot.id, userId: w.user.id, gen: 1, botUserId: '9', fence: async () => {} } });
  await assert.rejects(sender.reply((await kept())[0].reply_to, 'from the thread'), (err) => err.code === 10003);
  assert.deepEqual(fake.messages, []);
  await flip(false);
  await say();
  assert.equal((await kept()).length, 1, 'off from the next message on');
  await flip(true);
  await say();
  assert.equal((await kept()).length, 1, 'let in before it was off, and taken in after it is on again: no');
  await say({ guest: await hears('x1') });
  assert.equal((await kept()).length, 2);
  assert.deepEqual([routed, w.logged.map(([what]) => what)], [[], ['discord app connected']]);
});

test('joining in: off by default, only a place is passed on, not again for a while, and never through the router', async (t) => {
  const w = await world();
  await db.query('UPDATE users SET claude_signed_in = true WHERE id = $1', [w.user.id]);
  const routed = [];
  let time = Date.now();
  const m = manageOwnApps({ db: w.db, vault: w.vault, surfaces: w.surfaces, route: async (x) => { routed.push(x); return {}; }, log: (...a) => w.logged.push(a), make: w.make, pollMs: 3_600_000, now: () => time });
  t.after(() => m.stop());
  await m.tick();
  const [{ hear, own: { joins } }] = w.made;
  const flip = (on) => db.query('UPDATE bot_discord_apps SET joins = $2 WHERE bot_id = $1', [w.bot.id, on]);
  const looks = async () => (await db.query('SELECT place, reply_to FROM join_looks WHERE bot_id = $1', [w.bot.id])).rows;
  const said = (more) => hear({ kind: 'overheard', botId: w.bot.id, gen: 1, via: `discord:${w.appId}`, surface: 'discord', workspaceId: '', channelId: '555', threadId: '556', react: { channelId: '555', messageId: '556' }, joins: { rev: 1 }, ...more });
  assert.equal(joins('555'), null);
  await said();
  assert.deepEqual(await looks(), [], 'the database has the last word');
  await flip(true);
  await m.tick();
  assert.deepEqual([joins('555'), joins('555'), joins('777')], [{ rev: 1 }, null, { rev: 1 }]);
  time += 10_000;
  assert.deepEqual(joins('555'), { rev: 1 });
  await said({ gen: 0 });
  assert.equal(await said(), null);
  assert.deepEqual(await looks(), [{ place: '555', reply_to: { surface: 'discord', workspaceId: '', channelId: '555', threadId: '556', react: { channelId: '555', messageId: '556' }, via: `discord:${w.appId}`, botId: w.bot.id, userId: w.user.id, gen: 1 } }]);
  await flip(false);
  await db.query('DELETE FROM join_looks');
  await said();
  assert.deepEqual([await looks(), routed], [[], []], 'off at once, whatever the gateway still thinks');
  await m.tick();
  time += 10_000;
  assert.equal(joins('555'), null);
});

test('a rule is set off by what anyone writes to the bot in a server, once for each message, and lets nobody in', async (t) => {
  const w = await world();
  await db.query(`UPDATE bots SET home_channel = '{"surface":"discord"}' WHERE id = $1`, [w.bot.id]);
  const m = manageOwnApps({ db: w.db, vault: w.vault, surfaces: w.surfaces, route: async () => ({}), log: (...a) => w.logged.push(a), make: w.make, pollMs: 3_600_000 });
  t.after(() => m.stop());
  await m.tick();
  const [{ hear, own: { hears } }] = w.made;
  const say = (id, more) => hear({ botId: w.bot.id, userId: w.user.id, gen: 1, via: `discord:${w.appId}`, surface: 'discord', workspaceId: '1', channelId: '555', threadId: id, react: { channelId: '555', messageId: id }, kind: 'message', text: 'a refund?', externalUserId: 'x1', guest: { rev: null }, private: false, dedupeKey: `${w.appId}:${id}`, ...more });
  const runs = async () => (await db.query("SELECT event FROM runs WHERE user_id = $1 AND trigger_kind = 'rule' ORDER BY created_at", [w.user.id])).rows.map((r) => [r.event.news.text, r.event.news.own]);
  assert.equal(await hears('x1'), false);
  await db.query("INSERT INTO triggers (bot_id, kind, spec) VALUES ($1, 'rule', $2)", [w.bot.id, { on: 'mention', who: 'anyone', words: ['refund'], do: 'message' }]);
  assert.deepEqual(await hears('x1'), { rev: null });
  for (const id of ['1', '1', '2']) assert.equal(await say(id), null);
  await say('3', { text: 'hello' });
  await say('4', { private: true });
  await say('5', { gen: 0 });
  await say('6', { guest: undefined });
  await say('7', { guest: undefined, externalUserId: `90000${n}`, text: 'my refund' });
  assert.deepEqual(await runs(), [['a refund?', false], ['a refund?', false], ['my refund', true]]);
  assert.equal((await db.query('SELECT 1 FROM guest_messages WHERE bot_id = $1', [w.bot.id])).rows.length, 0);
  // One that goes by what it is about as well: the words come first, and a message without any is nothing to judge.
  await db.query("UPDATE triggers SET spec = $2 WHERE bot_id = $1", [w.bot.id, { on: 'mention-about', who: 'anyone', words: ['refund'], about: 'late parcels', do: 'message' }]);
  for (const [id, text] of [['8', 'late parcels'], ['9', ''], ['10', 'refund my late parcel'], ['10', 'refund my late parcel']]) await say(id, { text });
  const { rows: judged } = await db.query("SELECT event->'news' AS news FROM runs WHERE bot_id = $1 AND event->'spec' ? 'about'", [w.bot.id]);
  assert.deepEqual(judged.map(({ news }) => [Object.keys(news), news.unjudged.text, news.unjudged.own]), [[['unjudged'], 'refund my late parcel', false]]);
  await db.query('UPDATE triggers SET enabled = false WHERE bot_id = $1', [w.bot.id]);
  assert.equal(await hears('x1'), false, 'paused, nobody is listened to for it');
});

test('a rule on every message in Discord: the words are asked for only with one and once Discord allows it, and a no never costs the connection', async (t) => {
  const w = await world();
  await db.query(`UPDATE bots SET home_channel = '{"surface":"discord"}' WHERE id = $1`, [w.bot.id]);
  const self = `66${w.appId}`;
  const fake = await createFakeDiscord({ appId: w.appId, self }).start();
  t.after(() => fake.stop());
  const routed = [];
  let clock = Date.now();
  const m = manageOwnApps({ db: w.db, vault: { get: async () => fake.botToken }, surfaces: w.surfaces, route: async (x) => { routed.push(x); return {}; }, log: (...a) => w.logged.push(a), pollMs: 3_600_000, now: () => clock,
    make: (o) => createDiscord({ ...fake, ...o, publicKey: undefined, fetch: fake.fetch, live: { waitMs: 5, tickMs: 20, ...o.live } }) });
  t.after(() => m.stop());
  const until = async (ok, what) => { for (let i = 0; i < 400; i++) { if (await ok()) return; await new Promise((r) => { setTimeout(r, 10); }); } assert.fail(`never ${what}`); };
  const open = () => [...fake.sessions.values()].filter((s) => s.ws?.readyState === 1).map((s) => !!(s.intents & (1 << 15)));
  const asks = () => fake.calls.filter(([, path]) => path === '/applications/@me').length;
  const runs = async () => (await db.query("SELECT event FROM runs WHERE user_id = $1 AND trigger_kind = 'rule' ORDER BY created_at, id", [w.user.id])).rows.map((r) => [r.event.news.text, r.event.news.own]);
  const look = async (ms = 0) => { clock += ms; await m.tick(); };
  const connected = (words) => until(() => open().length === 1 && open()[0] === words, `connected ${words}`);
  const rule = async (app, words) => (await db.query("INSERT INTO triggers (bot_id, kind, spec) VALUES ($1, 'rule', $2) RETURNING id", [w.bot.id, { on: 'channel', app, who: 'anyone', words, do: 'message' }])).rows[0].id;

  fake.flags = 1 << 19;
  await rule('slack', []); // for the other app: nothing here listens for it
  await look();
  await connected(false);
  assert.equal(asks(), 0);

  fake.flags = 0;
  const id = await rule('discord', ['refund', 'Sam Lee']);
  await look();
  await look();
  assert.deepEqual([open(), asks()], [[false], 1], 'not switched on at Discord: it stays as it is, and doesn’t ask at every look');
  fake.chat('77', 'a refund');
  fake.mention('77', 'a refund for you'); // one to the bot has its words in any case
  await until(async () => (await runs()).length === 1, 'told of the mention');

  fake.flags = 1 << 19;
  await look(61_000);
  await connected(true);
  const first = fake.chat('77', 'a refund please');
  fake.again(first);
  fake.chat('77', 'refunds');
  fake.chat(`90000${n}`, 'ask <@78>', { mentions: [{ id: '78', username: 'sam', global_name: 'Sam Lee' }] });
  fake.mention(`90000${n}`, 'and <@78> too', { mentions: [{ id: self }, { id: '78', username: 'sam', global_name: 'Sam Lee' }] });
  fake.chat('77', 'a refund by a bot', { author: { id: '79', bot: true } });
  await until(async () => (await runs()).length === 4, 'told of the three');
  const [, a, b, c] = await runs();
  assert.deepEqual(a, ['a refund please', false]);
  assert.ok(/Sam Lee/.test(b[0]) && /Sam Lee/.test(c[0]) && b[1] && c[1], JSON.stringify([b, c]));
  await until(() => routed.length === 1, 'the owner was heard');
  assert.ok(!('whole' in routed[0]) && !/Sam Lee/.test(routed[0].text), 'the bot itself hears the message as before');
  assert.equal((await db.query('SELECT 1 FROM guest_messages WHERE bot_id = $1', [w.bot.id])).rows.length, 0, 'nobody is let in');

  // Switched off at Discord: it refuses such a connection. The bot goes on without the words, and is not marked broken.
  fake.flags = 0;
  fake.forget();
  fake.cut();
  await until(async () => { await m.tick(); return open().length === 1 && !open()[0]; }, 'on again without the words');
  assert.equal((await db.query('SELECT status FROM bot_discord_apps WHERE bot_id = $1', [w.bot.id])).rows[0].status, 'ok');
  assert.deepEqual(w.dms, []);
  fake.mention(`90000${n}`, 'still there?');
  await until(() => routed.length === 2, 'heard as before');

  // Without the rule the words aren't looked at, and the connection is soon one that isn't sent them.
  fake.flags = 1 << 19;
  await look(11 * 60_000);
  await connected(true);
  await db.query('UPDATE users SET paused_at = now() WHERE id = $1', [w.user.id]); // all their bots: no rule runs then
  await look();
  await connected(false);
  await db.query(`UPDATE triggers SET spec = spec || '{"on":"channel-about","about":"late parcels"}' WHERE id = $1`, [id]); // one that goes by a topic needs the words as well
  await db.query('UPDATE users SET paused_at = NULL WHERE id = $1', [w.user.id]);
  await look();
  await connected(true);
  await db.query(`UPDATE triggers SET spec = spec - 'about' || '{"on":"channel-pass","do":"pass"}' WHERE id = $1`, [id]);
  await look();
  await connected(true);
  await db.query('UPDATE triggers SET enabled = false WHERE id = $1', [id]);
  await look();
  await connected(false);
  fake.cut();
  await connected(false);
  await look(61_000);
  assert.deepEqual(open(), [false], 'and it stays so');
  assert.equal((await db.query('SELECT 1 FROM live_sessions WHERE id LIKE $1', [`discord:${w.appId}#%+words`])).rows.length, 0, 'nor is the other one gone on with');
  fake.chat('77', 'another refund');
  fake.mention(`90000${n}`, 'done');
  await until(() => routed.length === 3, 'the last one');
  assert.equal((await runs()).length, 4);
});

/** A request of that owner's that waits, out in a direct message of theirs, with its note in the channel. */
async function noted({ db, user, bot, actor, place }) {
  const one = async (sql, p) => (await db.query(sql, p)).rows[0];
  await db.query("INSERT INTO owner_dms (user_id, surface, workspace_id, external_user_id, channel_id, app) VALUES ($1, 'discord', '', $2, 'D1', 'A') ON CONFLICT DO NOTHING", [user, actor]);
  const run = await one("INSERT INTO runs (user_id, bot_id, trigger_kind, status, reply_to) VALUES ($1, $2, 'message', 'queued', $3) RETURNING id", [user, bot, JSON.stringify(place)]);
  const c = await one("INSERT INTO connections (user_id, provider, secret_ref) VALUES ($1, $2, 'x') RETURNING id", [user, `p${actor}${Math.random().toString(36).slice(2)}`]);
  const a = await one(`INSERT INTO tool_approvals (user_id, bot_id, run_id, connection_id, tool, args_json, digest, expires_at, card_surface, card_workspace, card_actor, card_ref, card_dm, shown)
    SELECT $1, $2, $3, $4, 'write_note', '{"title":"Fix it"}', 'd', now() + interval '5 minutes', 'discord', '', $5, '{"channelId":"D1","messageId":"1"}', d.verif, '{"name":"keyed","host":"notes.example.com"}'
    FROM owner_dms d WHERE d.user_id = $1 AND d.surface = 'discord' RETURNING id`, [user, bot, run.id, c.id, actor]);
  await db.query('INSERT INTO tool_notes (approval_id, user_id, place, ref) VALUES ($1, $2, $3, \'{"channelId":"300","messageId":"70"}\')', [a.id, user, JSON.stringify(place)]);
  return a.id;
}

test('approving in a channel with the bot\'s own Discord app: its owner alone sees the card there and answers it; others are told only that it is not for them', async (t) => {
  const w = await world();
  const actor = `90000${n}`;
  const self = `66${w.appId}`;
  const fake = await createFakeDiscord({ appId: w.appId, self }).start();
  t.after(() => fake.stop());
  const routed = [];
  let invited = true;
  let asLooked = null; // what somebody else does while the list of people, or the app, is being looked at
  const router = createRouter({ db: w.db, surfaces: w.surfaces, botsOn: true, allowed: async () => { const may = invited; await asLooked?.(); return may; }, presses: [toolPress, wakesPress] });
  // The app is looked at before every request to Discord. What changes right after that look is still in time.
  const fenced = { ...w.db, async query(sql, p) { const r = await w.db.query(sql, p); if (/quiet_there/.test(sql)) await asLooked?.(); return r; } };
  const m = manageOwnApps({ db: fenced, vault: { get: async () => fake.botToken }, surfaces: w.surfaces, route: Object.assign(async (x) => { routed.push(x); return {}; }, router), log: (...a) => w.logged.push(a), pollMs: 3_600_000,
    make: (o) => createDiscord({ ...fake, ...o, publicKey: undefined, fetch: fake.fetch, live: { waitMs: 5, tickMs: 20, ...o.live } }) });
  t.after(() => m.stop());
  await m.tick();
  const until = async (ok, what) => { for (let i = 0; i < 400; i++) { if (await ok()) return; await new Promise((r) => { setTimeout(r, 10); }); } assert.fail(`never ${what}`); };
  await until(fake.connected, 'connected');
  const press = async (who, action, id = '70') => { const r = fake.pressLive(who, action, { id, channel: '300' }); await until(() => fake.answerTo(r), `answered ${action}`); return { text: fake.answerTo(r), ids: (fake.buttonsOf(r) ?? []).flatMap((x) => x.components.map((b) => b.custom_id)) }; };
  const place = { surface: 'discord', workspaceId: '', externalUserId: actor, channelId: '300', threadId: '55', botId: w.bot.id, via: `discord:${w.appId}`, gen: (await db.query('SELECT version FROM bot_discord_apps WHERE bot_id = $1', [w.bot.id])).rows[0].version };
  const status = async (id) => (await db.query('SELECT status FROM tool_approvals WHERE id = $1', [id])).rows[0].status;
  const kim = `8${n}`; // somebody else who has archie too
  await db.query("WITH u AS (INSERT INTO users DEFAULT VALUES RETURNING id) INSERT INTO identities (user_id, surface, workspace_id, external_user_id) SELECT id, 'discord', '', $1 FROM u", [kim]);
  const id = await noted({ db, user: w.user.id, bot: w.bot.id, actor, place });
  const nothing = { text: NOT_YOURS, ids: [] };
  for (const who of [kim, '123']) assert.deepEqual(await press(who, `tool:see:${id}`), nothing);
  assert.deepEqual(await press(actor, 'tool:see:00000000-0000-4000-8000-000000000000'), nothing, 'the same as when there is nothing');
  const card = await press(actor, `tool:see:${id}`);
  assert.match(card.text, /Fix it/);
  assert.equal(card.ids.length, 2);
  for (const who of [kim, '123']) {
    const edits = () => fake.calls.filter(([how]) => how === 'PATCH').length;
    const before = edits();
    assert.deepEqual(await press(who, card.ids[0]), nothing);
    assert.equal(edits(), before, 'what was pressed stays as it is');
  }
  invited = false;
  assert.deepEqual(await press(actor, `tool:see:${id}`), nothing);
  assert.deepEqual(await press(actor, card.ids[0]), nothing);
  invited = true;
  // Discord gave up on that press, and told them so: then nothing is decided.
  const late = fake.pressLive(actor, card.ids[0], { id: '71', channel: '300' });
  fake.tooLate(late);
  await until(() => w.logged.some(([what]) => /button|press|live/.test(what)), 'refused');
  await new Promise((r) => { setTimeout(r, 200); });
  assert.equal(await status(id), 'pending');
  const yes = await press(actor, card.ids[0], '71');
  assert.equal(await status(id), 'approved');
  assert.deepEqual(yes.ids, []);
  const no = await press(actor, card.ids[1], '71');
  assert.equal(await status(id), 'approved', 'answered once');
  assert.notEqual(no.text, NOT_YOURS);
  const other = await noted({ db, user: w.user.id, bot: w.bot.id, actor, place });
  await press(actor, (await press(actor, `tool:see:${other}`)).ids[1], '72');
  assert.equal(await status(other), 'declined');
  assert.deepEqual(fake.messages, [], 'nothing in the channel');
  // The same for what they asked for in chat (packages/db/src/asked-notes.js).
  const asked = async () => {
    const run = (await db.query("INSERT INTO runs (user_id, bot_id, trigger_kind, status, reply_to) VALUES ($1, $2, 'message', 'queued', $3) RETURNING id", [w.user.id, w.bot.id, JSON.stringify(place)])).rows[0];
    const c = (await db.query(`INSERT INTO asked_changes (user_id, bot_id, run_id, changes, says, expires_at, card_surface, card_workspace, card_actor, card_dm, card_ref)
      SELECT $1, $2, $3, '{"add":[],"cancel":[],"settings":[]}', 'every day at 09:00: water the plants', now() + interval '1 hour', 'discord', '', $4, d.verif, '{"channelId":"D1","messageId":"2"}' FROM owner_dms d WHERE d.user_id = $1 AND d.surface = 'discord' RETURNING id`, [w.user.id, w.bot.id, run.id, actor])).rows[0];
    await db.query('INSERT INTO asked_notes (asked_id, user_id, place, ref) VALUES ($1, $2, $3, \'{"channelId":"300","messageId":"80"}\')', [c.id, w.user.id, JSON.stringify(place)]);
    return { id: c.id, status: async () => (await db.query('SELECT status FROM asked_changes WHERE id = $1', [c.id])).rows[0].status };
  };
  for (const [at, is] of [[0, 'done'], [1, 'declined']]) {
    const it = await asked();
    for (const who of [kim, '123']) assert.deepEqual(await press(who, `wake:see:${it.id}`), nothing);
    const seen = await press(actor, `wake:see:${it.id}`);
    assert.ok(/water the plants/.test(seen.text) && seen.ids.length === 2, seen.text);
    for (const who of [kim, '123']) assert.deepEqual(await press(who, seen.ids[at]), nothing);
    assert.equal(await it.status(), 'pending');
    assert.deepEqual((await press(actor, seen.ids[at], '81')).ids, []);
    assert.equal(await it.status(), is);
    await press(actor, seen.ids[1 - at], '81');
    assert.equal(await it.status(), is, 'answered once');
  }
  assert.deepEqual(fake.messages, [], 'nothing in the channel');
  // Made silent there, moved to another app or taken off the list during any look the gateway takes before it sends: nothing of what either card says.
  const open = { tool: await noted({ db, user: w.user.id, bot: w.bot.id, actor, place }), wake: (await asked()).id };
  const person = `discord:${actor}`;
  const meanwhile = {
    silent: ["INSERT INTO quiet_channels (bot_id, surface, channel_id, name) VALUES ($1, 'discord', '300', 'x')", 'DELETE FROM quiet_channels WHERE bot_id = $1'],
    'another app': ['UPDATE bot_discord_apps SET version = version + 1 WHERE bot_id = $1', 'UPDATE bot_discord_apps SET version = version - 1 WHERE bot_id = $1'],
    'off the list': ['DELETE FROM people WHERE person = $1', 'INSERT INTO people (person, tools) VALUES ($1, true)', [person]],
  };
  await startPeople(db, { owner: 'slack:UOWNER', workspaceId: 'T1', app: 'A1', generation: 'g1', first: { people: [person], tools: [person] } });
  try {
    for (const [what, [change, undo, of = [w.bot.id]]] of Object.entries(meanwhile)) {
      // The connection of an app that was replaced gives no answer at all any more, so for that one the router is asked.
      const look = what !== 'another app' ? (action) => press(actor, action) : async (action) => {
        const { now } = await router.aside({ kind: 'press', surface: 'discord', workspaceId: '', externalUserId: actor, channelId: '300', botId: w.bot.id, via: place.via, gen: place.gen, action });
        const { text, buttons = [] } = await now();
        return { text, ids: buttons.map((b) => b.action) };
      };
      for (const [kind, it] of Object.entries(open)) {
        let times = 0;
        asLooked = () => { times += 1; };
        assert.equal((await look(`${kind}:see:${it}`)).ids.length, 2);
        const looks = times;
        assert.ok(looks >= (what === 'another app' ? 1 : 3), 'the app twice, then the list');
        for (let at = 1; at <= looks; at++) {
          times = 0;
          asLooked = async () => { if (++times === at) await db.query(change, of); };
          assert.deepEqual(await look(`${kind}:see:${it}`), nothing, `${kind}, ${what}, look ${at} of ${looks}`);
          asLooked = null;
          await db.query(undo, of);
        }
        assert.equal((await look(`${kind}:see:${it}`)).ids.length, 2, `${kind}, ${what}, and back`);
      }
    }
  } finally { asLooked = null; await db.query('DELETE FROM people'); await db.query('DELETE FROM people_policy'); }
  // Other buttons have no business there: a card of the shared archie can't be answered through somebody's own app.
  const third = await noted({ db, user: w.user.id, bot: w.bot.id, actor, place });
  const ok = fake.pressLive(actor, `tool:ok:${third}`, { id: '1', channel: 'D1' });
  await press(actor, `tool:see:${third}`);
  assert.deepEqual([fake.answerTo(ok), await status(third), routed], [null, 'pending', []]);
});

test('in a channel it is silent in nobody is heard, its threads too: no rule, no answer, no joining in, and its owner neither', async (t) => {
  const w = await world();
  await db.query('UPDATE users SET claude_signed_in = true WHERE id = $1', [w.user.id]);
  await db.query(`UPDATE bots SET home_channel = '{"surface":"discord"}' WHERE id = $1`, [w.bot.id]);
  await db.query('UPDATE bot_discord_apps SET guests = true, joins = true WHERE bot_id = $1', [w.bot.id]);
  await db.query("INSERT INTO triggers (bot_id, kind, spec) VALUES ($1, 'rule', $2)", [w.bot.id, { on: 'mention', who: 'anyone', words: ['refund'], do: 'message' }]);
  const routed = [];
  const m = manageOwnApps({ db: w.db, vault: w.vault, surfaces: w.surfaces, route: async (x) => { routed.push(x); return {}; }, log: (...a) => w.logged.push(a), make: w.make, pollMs: 3_600_000 });
  t.after(() => m.stop());
  await m.tick();
  const [{ hear }] = w.made;
  let k = 0;
  const say = (more) => { k += 1; return hear({ botId: w.bot.id, userId: w.user.id, gen: 1, via: `discord:${w.appId}`, surface: 'discord', workspaceId: '1', channelId: '555', threadId: '777', react: { channelId: '777', messageId: String(k) }, kind: 'message', text: 'a refund?', externalUserId: 'x1', guest: { rev: 1 }, private: false, dedupeKey: `quiet:${w.appId}:${k}`, ...more }); };
  const all = async (more) => { await say(more); await say({ kind: 'overheard', joins: { rev: 1 }, ...more }); await say({ guest: undefined, externalUserId: `90000${n}`, ...more }); };
  const kept = async () => (await db.query("SELECT (SELECT count(*)::int FROM runs WHERE bot_id = $1) AS runs, (SELECT count(*)::int FROM guest_messages WHERE bot_id = $1) AS guests, (SELECT count(*)::int FROM join_looks WHERE bot_id = $1) AS joins", [w.bot.id])).rows[0];
  await db.query("INSERT INTO quiet_channels (bot_id, surface, channel_id, name) VALUES ($1, 'discord', '555', 'general')", [w.bot.id]);
  await all();
  assert.deepEqual([await kept(), routed.length], [{ runs: 0, guests: 0, joins: 0 }, 0]);
  await all({ channelId: '556' });
  const { runs, guests, joins } = await kept();
  assert.ok(runs && guests && joins && routed.length, `control: elsewhere all of them are heard (${[runs, guests, joins, routed.length]})`);
  // Silent in new ones: the same, but for those it knows and direct messages.
  await db.query('DELETE FROM quiet_channels WHERE bot_id = $1', [w.bot.id]);
  await db.query("INSERT INTO quiet_new (bot_id, surface, known) VALUES ($1, 'discord', '{555}')", [w.bot.id]);
  const [before, heard] = [await kept(), routed.length];
  await all({ channelId: '556' });
  assert.deepEqual([await kept(), routed.length], [before, heard], 'a new channel');
  await say({ guest: undefined, externalUserId: `90000${n}`, channelId: '600', threadId: '600', private: true });
  assert.equal(routed.length, heard + 1, 'a direct message');
  await all();
  assert.ok(routed.length > heard + 1 && (await kept()).guests > before.guests, 'one it knows');
});
