// Answers of a bot with its own Discord app go out through that app, and never through the shared bot.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { migrateUp } from '@archie/db';
import { tokenName } from '@archie/discord';
import { ownTokenName, packTokens } from '@archie/slack';
import { ownSurfaces } from '../src/own-surfaces.js';
import { openTestDb } from '../../../packages/db/test/helpers.js';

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
  const find = ownSurfaces({ db, vault, surfaces, makeSlack: (o) => { made.push(o); return { name: 'own' }; } });
  const at = { surface: 'slack', via: 'slack:A8', botId: bot.id, userId: user.id, gen: 1 };
  assert.equal((await find(at)).name, 'own');
  assert.deepEqual([made[0].appId, made[0].teamId, made[0].botToken, made[0].own.botUserId], ['A8', 'T1', 'bot-one', 'UB']);
  assert.ok(!JSON.stringify(made[0]).includes('app-one'));
  await made[0].own.fence();
  await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'slack', 'T1', 'UME')", [user.id]);
  assert.deepEqual([await made[0].own.hears('UME'), await made[0].own.hears('UOTHER')], [true, false], 'who it may send a link to');
  assert.equal(await made[0].own.channels(), false);
  await db.query('SELECT slack_app_channels($1, $2, 1, true)', [user.id, bot.id]);
  assert.equal(await made[0].own.channels(), true, 'the owner\'s switch, read each time');
  assert.equal(await find({ ...at, via: 'discord:A8' }), undefined, 'not by the other service');
  assert.equal(await find({ ...at, via: 'toString:A8' }), undefined);
  await db.query('SELECT slack_bot_unlink($1, $2)', [user.id, bot.id]);
  await assert.rejects(made[0].own.fence(), { fenced: true });
  assert.equal(await find(at), undefined, 'and never the shared one instead');
});
