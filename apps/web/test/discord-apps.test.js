// A bot's own Discord app: the token is checked with Discord, sealed, never shown, and not swept away with the tool secrets.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { migrateUp } from '@archie/db';
import { openTestDb } from '../../../packages/db/test/helpers.js';
import { createDiscordApps } from '../src/discord-apps.js';

const TOKEN = 'MTA.fake.token-value';
async function start(t, inspect) {
  const db = await openTestDb();
  t.after(() => db.close());
  await migrateUp(db);
  const { rows: [{ id: userId }] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
  await db.query("INSERT INTO bots (user_id, name, job) VALUES ($1, 'scout', 'x'), ($1, 'other', 'y')", [userId]);
  const sealed = new Map();
  const vault = { get: async (k) => sealed.get(k) ?? null, set: async (k, v, { allowed }) => { if (!await allowed()) return false; sealed.set(k, v); return true; }, delete: async (k) => { sealed.delete(k); } };
  const logged = [];
  const apps = createDiscordApps({ db, vault, log: (...a) => logged.push(a),
    inspect: inspect ?? (async (token) => { if (token !== TOKEN) throw Object.assign(new Error('no'), { refused: true }); return { appId: '111111111111111111', botUserId: '222222222222222222', name: 'Scout app', isPublic: true }; }) });
  return { db, userId, sealed, apps, logged };
}

test('a good token is sealed, the app is recorded, and only its name and public flag come back', async (t) => {
  const { db, userId, sealed, apps, logged } = await start(t);
  assert.deepEqual(await apps.set(userId, 'scout', TOKEN), { appName: 'Scout app', isPublic: true });
  const { rows: [row] } = await db.query('SELECT * FROM bot_discord_apps');
  assert.equal(row.status, 'ok');
  assert.equal(row.version, 1);
  assert.equal(sealed.get(row.secret_ref), TOKEN);
  assert.equal((await db.query('SELECT 1 FROM connection_secrets WHERE ref = $1 AND NOT closed', [row.secret_ref])).rows.length, 1);
  assert.ok(!JSON.stringify(logged).includes(TOKEN));
  assert.ok(!JSON.stringify(row).includes(TOKEN));
});

test('a bad token, an unknown bot and an app another bot has are refused, and nothing is left behind', async (t) => {
  const { db, userId, sealed, apps } = await start(t);
  await assert.rejects(apps.set(userId, 'scout', 'wrong'), { code: 'bad_token' });
  await assert.rejects(apps.set(userId, 'nobody', TOKEN), { code: 'no_such_bot' });
  assert.equal(sealed.size, 0);
  await apps.set(userId, 'scout', TOKEN);
  await assert.rejects(apps.set(userId, 'other', TOKEN), { code: 'app_taken' });
  assert.equal(sealed.size, 1, 'the refused one left nothing in the vault');
  assert.equal((await db.query('SELECT 1 FROM bot_discord_apps')).rows.length, 1);
});

test('a new token replaces the old one, bumps the version, and the old secret goes', async (t) => {
  const { db, userId, sealed, apps } = await start(t);
  await apps.set(userId, 'scout', TOKEN);
  const first = (await db.query('SELECT secret_ref FROM bot_discord_apps')).rows[0].secret_ref;
  await db.query("UPDATE bot_discord_apps SET status = 'broken', synced_name = 'Scout'");
  await apps.set(userId, 'scout', TOKEN);
  const { rows: [row] } = await db.query('SELECT * FROM bot_discord_apps');
  assert.equal(row.version, 2);
  assert.equal(row.status, 'ok');
  assert.equal(row.synced_name, 'Scout', 'the same app keeps what was set on it');
  assert.notEqual(row.secret_ref, first);
  assert.equal(sealed.has(first), false);
  assert.equal(sealed.get(row.secret_ref), TOKEN);
});

test('removing a bot\'s app deletes the row and the sealed token', async (t) => {
  const { db, userId, sealed, apps } = await start(t);
  await apps.set(userId, 'scout', TOKEN);
  await apps.remove(userId, 'scout');
  assert.equal((await db.query('SELECT 1 FROM bot_discord_apps')).rows.length, 0);
  assert.equal(sealed.size, 0);
});
