// Answers of a bot with its own Discord app go out through that app, and never through the shared bot.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { migrateUp } from '@archie/db';
import { ownSurfaces } from '../src/own-surfaces.js';
import { openTestDb } from '../../../packages/db/test/helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());

test('the surface of discord:<app> is made from the vault token, kept until the token changes, and gone when it is removed', async () => {
  const { rows: [user] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
  const { rows: [bot] } = await db.query("INSERT INTO bots (user_id, name, job) VALUES ($1, 'scout', 'x') RETURNING id", [user.id]);
  await db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, secret_ref) VALUES ($1, $2, '888', '999', 'A', 'r1')", [bot.id, user.id]);
  const shared = { name: 'shared' };
  const surfaces = { discord: shared };
  const made = [];
  const vault = { get: async (k) => (k === 'r1' ? 'token-one' : null) };
  const find = ownSurfaces({ db, vault, surfaces, make: (o) => { made.push(o); return { name: 'own', o }; } });
  assert.equal(await find({ surface: 'discord' }), shared, 'no via: the shared one');
  const own = await find({ surface: 'discord', via: 'discord:888' });
  assert.equal(own.name, 'own');
  assert.deepEqual([made[0].appId, made[0].botToken, made[0].own], ['888', 'token-one', { botId: bot.id }]);
  assert.equal(await find({ surface: 'discord', via: 'discord:888' }), own);
  assert.equal(made.length, 1, 'kept');
  await db.query("UPDATE bot_discord_apps SET version = 2 WHERE bot_id = $1", [bot.id]);
  assert.notEqual(await find({ surface: 'discord', via: 'discord:888' }), own);
  assert.equal(made.length, 2, 'a new token makes a new one');
  await db.query("UPDATE bot_discord_apps SET status = 'broken' WHERE bot_id = $1", [bot.id]);
  assert.equal(await find({ surface: 'discord', via: 'discord:888' }), undefined, 'a broken app does not fall back to the shared bot');
  assert.equal(surfaces['discord:888'], undefined);
  assert.equal(surfaces.discord, shared);
  assert.equal(await find({ surface: 'discord', via: 'discord:404' }), undefined);
});
