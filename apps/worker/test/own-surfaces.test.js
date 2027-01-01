// Answers of a bot with its own Discord app go out through that app, and never through the shared bot.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { migrateUp } from '@archie/db';
import { tokenName } from '@archie/discord';
import { ownTokenName, packTokens } from '@archie/slack';
import { ownSurfaces } from '../src/own-surfaces.js';
import { asService, openTestDb } from '../../../packages/db/test/helpers.js';

const PICTURE = 'a'.repeat(32);
let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());

test('the surface of discord:<app> is made from the vault token, kept until the token changes, and gone when it is removed', async () => {
  const { rows: [user] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
  const { rows: [bot] } = await db.query("INSERT INTO bots (user_id, name, job) VALUES ($1, 'scout', 'x') RETURNING id", [user.id]);
  await db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version) VALUES ($1, $2, '888', '999', 'A', 1)", [bot.id, user.id]);
  const shared = { name: 'shared' };
  const surfaces = { discord: shared };
  const made = [];
  const names = (gen) => tokenName({ userId: user.id, botId: bot.id, appId: '888', gen });
  const vault = { get: async (k) => (k === names(1) ? 'token-one' : k === names(2) ? 'token-two' : null) };
  const at = (gen = 1, extra = {}) => ({ surface: 'discord', via: 'discord:888', botId: bot.id, userId: user.id, gen, ...extra });
  const find = ownSurfaces({ db, vault, surfaces, make: (o) => { made.push(o); return { name: 'own', o }; } });
  assert.equal(await find({ surface: 'discord' }), shared, 'no via: the shared one');
  const own = await find(at());
  assert.equal(own.name, 'own');
  assert.deepEqual([made[0].appId, made[0].botToken, made[0].own.botId, made[0].own.userId, made[0].own.gen], ['888', 'token-one', bot.id, user.id, 1]);
  assert.equal(await find(at()), own);
  assert.equal(made.length, 1, 'kept');
  await db.query("UPDATE bot_discord_apps SET version = 2 WHERE bot_id = $1", [bot.id]);
  assert.equal(await find(at()), undefined, 'a place to answer from the old generation is not answered');
  assert.equal(await find(at(1, { userId: bot.id })), undefined);
  assert.notEqual(await find(at(2)), own);
  assert.equal(made.length, 2, 'a new token makes a new one');
  await db.query("UPDATE bot_discord_apps SET status = 'broken' WHERE bot_id = $1", [bot.id]);
  assert.equal(await find(at(2)), undefined, 'a broken app does not fall back to the shared bot');
  assert.equal(surfaces['discord:888'], undefined);
  assert.equal(surfaces.discord, shared);
  assert.equal(await find(at(1, { via: 'discord:404' })), undefined);
});

test('the surface of slack:<app> gets the bot token and the workspace, never the token it would listen with, and does not outlive its generation', async () => {
  const { rows: [user] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
  const { rows: [bot] } = await db.query("INSERT INTO bots (user_id, name, job) VALUES ($1, 'notes', 'x') RETURNING id", [user.id]);
  await db.query("INSERT INTO bot_slack_apps (bot_id, user_id, app_id, team_id, bot_user_id, app_name, version) VALUES ($1, $2, 'A8', 'T1', 'UB', 'A', 1)", [bot.id, user.id]);
  const surfaces = { slack: { name: 'shared' } };
  const made = [];
  const ref = ownTokenName({ userId: user.id, botId: bot.id, appId: 'A8', gen: 1 });
  const vault = { get: async (k) => (k === ref ? packTokens({ botToken: 'bot-one', appToken: 'app-one' }) : null) };
  const find = ownSurfaces({ db: asService(db, 'worker'), vault, surfaces, origin: 'https://a.example', makeSlack: (o) => { made.push(o); return { name: 'own' }; } });
  const at = { surface: 'slack', via: 'slack:A8', botId: bot.id, userId: user.id, gen: 1 };
  assert.equal((await find(at)).name, 'own');
  assert.deepEqual([made[0].appId, made[0].teamId, made[0].botToken, made[0].own.botUserId], ['A8', 'T1', 'bot-one', 'UB']);
  assert.ok(!JSON.stringify(made[0]).includes('app-one'));
  await made[0].own.fence();
  await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'slack', 'T1', 'UME')", [user.id]);
  assert.deepEqual([await made[0].own.hears('UME'), await made[0].own.hears('UOTHER')], [true, false], 'who it may send a link to');
  assert.equal((await made[0].own.face()).avatarUrl, undefined);
  await db.query('UPDATE bots SET avatar_id = $2, avatar_png = $3 WHERE id = $1', [bot.id, PICTURE, Buffer.from('png')]);
  assert.equal((await made[0].own.face()).avatarUrl, `https://a.example/avatar/${PICTURE}.png`, 'the picture as it is now');
  assert.equal(await made[0].own.channels(), false);
  await db.query('SELECT slack_app_channels($1, $2, 1, true)', [user.id, bot.id]);
  assert.equal(await made[0].own.channels(), true, 'the owner\'s switch, read each time');
  assert.equal(await find({ ...at, via: 'discord:A8' }), undefined, 'not by the other service');
  assert.equal(await find({ ...at, via: 'toString:A8' }), undefined);
  await db.query('SELECT slack_bot_unlink($1, $2)', [user.id, bot.id]);
  await assert.rejects(made[0].own.fence(), { fenced: true });
  assert.equal(await find(at), undefined, 'and never the shared one instead');
});

test('silent in new channels in Discord: a direct message is none, whether or not it says so', async () => {
  const { rows: [user] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
  const { rows: [bot] } = await db.query("INSERT INTO bots (user_id, name, job) VALUES ($1, 'newly', 'x') RETURNING id", [user.id]);
  await db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version) VALUES ($1, $2, '9009', '9010', 'A', 1)", [bot.id, user.id]);
  await db.query("INSERT INTO quiet_new (bot_id, surface, known) VALUES ($1, 'discord', '{5}')", [bot.id]);
  const find = ownSurfaces({ db: asService(db, 'worker'), vault: { get: async () => 'a-token' }, surfaces: {}, make: (o) => ({ o }) });
  const at = (more) => find({ surface: 'discord', via: 'discord:9009', botId: bot.id, userId: user.id, gen: 1, ...more });
  for (const there of [{ channelId: '5', threadId: '8' }, { channelId: '7', threadId: '7' }, { channelId: '7', threadId: '7', private: true }]) await (await at(there)).o.own.fence();
  assert.equal(await at({ channelId: '6', threadId: '8' }), undefined);
});

test('a channel the bot is silent in has no surface, one under way there is refused, and other channels and direct messages go on', async () => {
  const { rows: [user] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
  const { rows: [bot] } = await db.query("INSERT INTO bots (user_id, name, job) VALUES ($1, 'quiet', 'x') RETURNING id", [user.id]);
  await db.query("INSERT INTO bot_slack_apps (bot_id, user_id, app_id, team_id, bot_user_id, app_name, version) VALUES ($1, $2, 'A9', 'T1', 'UB', 'A', 1)", [bot.id, user.id]);
  const surfaces = { slack: { name: 'shared' } };
  let read = 0;
  const vault = { get: async () => { read += 1; return packTokens({ botToken: 'bot-one', appToken: 'app-one' }); } };
  const find = ownSurfaces({ db: asService(db, 'worker'), vault, surfaces, makeSlack: (o) => ({ o }) });
  const at = (channelId) => ({ surface: 'slack', via: 'slack:A9', botId: bot.id, userId: user.id, gen: 1, ...(channelId && { channelId }) });
  const [c1, c2, dm] = [await find(at('C1')), await find(at('C2')), await find(at('D1'))];
  assert.equal(await find(at('C1')), c1, 'kept');
  assert.equal(dm, await find(at()), 'a direct message has the app\'s own');
  assert.equal(surfaces['slack:A9'], dm);
  assert.notEqual(c1, c2);
  assert.equal(read, 1, 'the token is read once');
  await db.query("INSERT INTO quiet_channels (bot_id, surface, channel_id, name) VALUES ($1, 'slack', 'C1', 'general')", [bot.id]);
  assert.equal(await find(at('C1')), undefined, 'and never the shared one instead');
  await assert.rejects(c1.o.own.fence(), { fenced: true });
  for (const other of [c2, dm]) await other.o.own.fence();
  assert.equal(await find(at('C2')), c2);
  assert.equal(await find(at('D1')), dm);
  await db.query('DELETE FROM quiet_channels WHERE bot_id = $1', [bot.id]);
  assert.equal(await find(at('C1')), c1);
  await c1.o.own.fence();
  // Silent in new ones, and C2 is one.
  await db.query("INSERT INTO quiet_new (bot_id, surface, known) VALUES ($1, 'slack', '{C1}')", [bot.id]);
  assert.deepEqual([await find(at('C1')), await find(at('C2')), await find(at('D1'))], [c1, undefined, dm]);
  await assert.rejects(c2.o.own.fence(), { fenced: true });
  for (const other of [c1, dm]) await other.o.own.fence();
  await db.query('UPDATE bot_slack_apps SET version = 2 WHERE bot_id = $1', [bot.id]);
  await assert.rejects(c1.o.own.fence(), { fenced: true });
  assert.notEqual(await find({ ...at('C1'), gen: 2 }), c1, 'new tokens, a new one');
});
