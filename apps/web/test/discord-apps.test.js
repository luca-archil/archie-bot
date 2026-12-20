// A bot's own Discord app: the token is checked with Discord, sealed in its own vault under owner, bot, app and generation,
// never shown, and every change takes a new generation that stops what was made for the old one.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { migrateUp } from '@archie/db';
import { openTestDb } from '../../../packages/db/test/helpers.js';
import { appFence, createDiscordApps } from '../src/discord-apps.js';

const TOKEN = 'MTA.fake.token-value';
const APP = '111111111111111111';
async function start(t, { reserved } = {}) {
  const db = await openTestDb();
  t.after(() => db.close());
  await migrateUp(db);
  const { rows: [{ id: userId }] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
  await db.query("INSERT INTO bots (user_id, name, job) VALUES ($1, 'scout', 'x'), ($1, 'other', 'y')", [userId]);
  const sealed = new Map();
  const vault = { get: async (k) => sealed.get(k) ?? null, set: async (k, v, { allowed }) => { if (!await allowed()) return false; sealed.set(k, v); return true; }, delete: async (k) => { sealed.delete(k); } };
  const logged = [];
  const apps = createDiscordApps({ db, vault, log: (...a) => logged.push(a), reserved,
    inspect: async (token) => { if (token !== TOKEN) throw Object.assign(new Error('no'), { refused: true }); return { appId: APP, botUserId: '222222222222222222', name: 'Scout app', isPublic: true }; } });
  const botId = async (name) => (await db.query('SELECT id FROM bots WHERE name = $1', [name])).rows[0].id;
  return { db, userId, sealed, apps, logged, botId };
}

test('a good token is sealed under owner, bot, app and generation, and only its name and public flag come back', async (t) => {
  const { db, userId, sealed, apps, logged, botId } = await start(t);
  assert.deepEqual(await apps.set(userId, 'scout', TOKEN), { appName: 'Scout app', isPublic: true });
  const { rows: [row] } = await db.query('SELECT * FROM bot_discord_apps');
  assert.deepEqual([row.status, row.version, row.sync_profile], ['ok', 1, false]);
  assert.deepEqual([...sealed.keys()], [`discord/${userId}/${await botId('scout')}/${APP}/1`]);
  assert.equal([...sealed.values()][0], TOKEN);
  assert.ok(!JSON.stringify(logged).includes(TOKEN));
  assert.ok(!JSON.stringify(row).includes(TOKEN));
});

test('a bad token, an unknown bot, the shared archie app and an app another bot has are refused, and nothing is left behind', async (t) => {
  const { db, userId, sealed, apps } = await start(t, { reserved: { appIds: ['999'] } });
  await assert.rejects(apps.set(userId, 'scout', 'wrong'), { code: 'bad_token' });
  await assert.rejects(apps.set(userId, 'nobody', TOKEN), { code: 'no_such_bot' });
  assert.equal(sealed.size, 0);
  await apps.set(userId, 'scout', TOKEN);
  await assert.rejects(apps.set(userId, 'other', TOKEN), { code: 'app_taken' });
  assert.equal(sealed.size, 1, 'the refused one left nothing in the vault');
  assert.equal((await db.query('SELECT 1 FROM bot_discord_apps')).rows.length, 1);
  const shared = await start(t, { reserved: { appIds: [APP] } });
  await assert.rejects(shared.apps.set(shared.userId, 'scout', TOKEN), { code: 'reserved_app' });
  assert.equal(shared.sealed.size, 0);
});

test('a new token is a new generation: the old fence closes, the old secret goes, and the profile choice stays for the same app', async (t) => {
  const { db, userId, sealed, apps, botId } = await start(t);
  await apps.set(userId, 'scout', TOKEN);
  const id = await botId('scout');
  const old = appFence(db, { botId: id, gen: 1 }, { ms: 0 });
  await old();
  await apps.syncProfile(userId, 'scout', true);
  await db.query("UPDATE bot_discord_apps SET status = 'broken', synced_name = 'Scout'");
  await apps.set(userId, 'scout', TOKEN);
  const { rows: [row] } = await db.query('SELECT * FROM bot_discord_apps');
  assert.deepEqual([row.version, row.status, row.synced_name, row.sync_profile], [2, 'ok', 'Scout', true]);
  await assert.rejects(old(), { fenced: true });
  assert.deepEqual([...sealed.keys()], [`discord/${userId}/${id}/${APP}/2`]);
  await assert.rejects(old(), { fenced: true }, 'and it stays closed');
});

test('unlinking closes the fence first, then deletes the token, then the row', async (t) => {
  const { db, userId, sealed, apps, botId } = await start(t);
  await apps.set(userId, 'scout', TOKEN);
  const fence = appFence(db, { botId: await botId('scout'), gen: 1 }, { ms: 0 });
  await apps.remove(userId, 'scout');
  assert.equal((await db.query('SELECT 1 FROM bot_discord_apps')).rows.length, 0);
  assert.equal(sealed.size, 0);
  assert.equal((await db.query('SELECT 1 FROM discord_secrets')).rows.length, 0);
  await assert.rejects(fence(), { fenced: true });
});

test('an unlink that crashed before the token was deleted is finished by a sweep', async (t) => {
  const { db, userId, sealed, apps, botId } = await start(t);
  await apps.set(userId, 'scout', TOKEN);
  await apps.disable(userId, await botId('scout')); // what the worker does: only the row
  assert.equal(sealed.size, 1);
  await apps.sweep();
  assert.equal(sealed.size, 0);
  assert.equal((await db.query('SELECT 1 FROM bot_discord_apps')).rows.length, 0);
});

test('channels are approved one by one, and need an app', async (t) => {
  const { db, userId, apps } = await start(t);
  await assert.rejects(apps.allowChannel(userId, 'scout', '123'), { code: 'no_such_bot' });
  await apps.set(userId, 'scout', TOKEN);
  await assert.rejects(apps.allowChannel(userId, 'scout', 'general'), { code: 'bad_channel' });
  await apps.allowChannel(userId, 'scout', '123');
  await apps.allowChannel(userId, 'scout', '123');
  assert.deepEqual((await db.query('SELECT channel_id FROM bot_discord_channels')).rows, [{ channel_id: '123' }]);
  await apps.forbidChannel(userId, 'scout', '123');
  assert.equal((await db.query('SELECT 1 FROM bot_discord_channels')).rows.length, 0);
});

test('the fence believes "still current" only for a moment', async (t) => {
  const { db, userId, apps, botId } = await start(t);
  await apps.set(userId, 'scout', TOKEN);
  let at = 0;
  const fence = appFence(db, { botId: await botId('scout'), gen: 1 }, { ms: 1000, now: () => at });
  await fence();
  await db.query("UPDATE bot_discord_apps SET version = 2");
  await fence(); // inside the moment: believed
  at = 1001;
  await assert.rejects(fence(), { fenced: true });
});
