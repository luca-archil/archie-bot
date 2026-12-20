// Bots with their own Discord app: connections follow the table, a refused token is marked and told once, the profile follows the bot.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { migrateUp } from '@archie/db';
import { manageOwnApps } from '../src/own-apps.js';
import { openTestDb } from '../../../packages/db/test/helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());
let n = 0;
async function world({ withApp = true } = {}) {
  n += 1;
  await db.query('DELETE FROM bot_discord_apps'); // the manager looks at them all
  const { rows: [user] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
  await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'discord', '', $2)", [user.id, `9${n}`]);
  const { rows: [bot] } = await db.query("INSERT INTO bots (user_id, name, job, display_name, ready_at) VALUES ($1, $2, 'x', 'Scout Bot', now()) RETURNING id", [user.id, `scout${n}`]);
  const appId = `55500000000000${String(n).padStart(4, '0')}`;
  const ref = `discord/${user.id}/ref`;
  if (withApp) await db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, secret_ref) VALUES ($1, $2, $3, $4, 'App', $5)", [bot.id, user.id, appId, `66${appId}`, ref]);
  const w = { user, bot, appId, ref, made: [], stopped: [], profiles: [], dms: [], surfaces: {}, logged: [], token: 'sekret-value-1', nameError: null };
  w.vault = { get: async (k) => (k === ref ? w.token : null) };
  w.make = (o) => {
    const surface = { opts: o, listen: async () => { w.made.push(o); return async () => { w.stopped.push(o.appId); }; }, profile: async (p) => { if (w.nameError && p.name) throw w.nameError; w.profiles.push(p); } };
    return surface;
  };
  w.surfaces.discord = { dm: async (to, text) => { w.dms.push([to.externalUserId, text]); } };
  w.manager = () => manageOwnApps({ db, vault: w.vault, surfaces: w.surfaces, route: async () => ({}), log: (...a) => w.logged.push(a), make: w.make, pollMs: 3_600_000 });
  return w;
}

test('an app is connected once, its surface is found by discord:<id>, and removing or changing its token follows', async (t) => {
  const w = await world();
  const m = w.manager();
  t.after(() => m.stop());
  await m.tick();
  await m.tick();
  assert.equal(w.made.length, 1, 'one connection, however often it looks');
  assert.deepEqual(w.made[0].own, { botId: w.bot.id });
  assert.ok(w.surfaces[`discord:${w.appId}`]);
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
  w.made[0].live.onHopeless(4004);
  await new Promise((r) => { setTimeout(r, 100); });
  const { rows: [row] } = await db.query('SELECT status, told FROM bot_discord_apps WHERE bot_id = $1', [w.bot.id]);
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
