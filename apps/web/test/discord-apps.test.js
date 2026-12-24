// A bot's own Discord app: the token is checked with Discord, sealed in its own vault under owner, bot, app and generation,
// never shown, and every change takes a new generation that stops what was made for the old one.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { migrateUp } from '@archie/db';
import { asService, openTestDb } from '../../../packages/db/test/helpers.js';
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
  const apps = createDiscordApps({ db: asService(db, 'web'), vault, log: (...a) => logged.push(a), reserved, // with the rights the web service has
    inspect: async (token) => { if (token !== TOKEN) throw Object.assign(new Error('no'), { refused: true }); return { appId: APP, botUserId: '222222222222222222', name: 'Scout app', isPublic: true }; } });
  const botId = async (name) => (await db.query('SELECT id FROM bots WHERE name = $1', [name])).rows[0].id;
  return { db, userId, sealed, apps, logged, botId, vault };
}

test('a good token is sealed under owner, bot, app and generation, and only its name and public flag come back', async (t) => {
  const { db, userId, sealed, apps, logged, botId } = await start(t);
  assert.deepEqual(await apps.set(userId, 'scout', TOKEN), { appName: 'Scout app', isPublic: true });
  const { rows: [row] } = await db.query('SELECT * FROM bot_discord_apps');
  assert.deepEqual([row.status, row.version, row.sync_profile], ['ok', 1, true]);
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
  const old = appFence(db, { botId: id, gen: 1 });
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

test('a newly connected app gets the name and picture of its bot; once the owner stops that, a new token leaves it stopped', async (t) => {
  const { db, userId, apps, vault } = await start(t);
  const on = async () => (await db.query('SELECT sync_profile FROM bot_discord_apps')).rows[0].sync_profile;
  await apps.set(userId, 'scout', TOKEN);
  assert.equal(await on(), true);
  await apps.syncProfile(userId, 'scout', false);
  await apps.set(userId, 'scout', TOKEN);
  assert.equal(await on(), false, 'also when the same app gets a new token');
  await db.query("UPDATE bot_discord_apps SET status = 'broken'");
  await apps.set(userId, 'scout', TOKEN);
  assert.equal(await on(), false, 'or had stopped working');
  const another = createDiscordApps({ db, vault, inspect: async () => ({ appId: '333333333333333333', botUserId: '444444444444444444', name: 'Other app', isPublic: false }) });
  await another.set(userId, 'scout', 'another');
  assert.equal(await on(), true, 'another app is a new one');
});

test('unlinking closes the fence first, then deletes the token, then the row', async (t) => {
  const { db, userId, sealed, apps, botId } = await start(t);
  await apps.set(userId, 'scout', TOKEN);
  const fence = appFence(db, { botId: await botId('scout'), gen: 1 });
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

test('the fence asks at every request: an unlink is felt by the very next one, with nothing remembered', async (t) => {
  const { db, userId, apps, botId } = await start(t);
  await apps.set(userId, 'scout', TOKEN);
  const fence = appFence(db, { botId: await botId('scout'), gen: 1 });
  await fence();
  await fence();
  await db.query("UPDATE bot_discord_apps SET status = 'disabled'");
  await assert.rejects(fence(), { fenced: true });
  await db.query("UPDATE bot_discord_apps SET status = 'ok'");
  await assert.rejects(fence(), { fenced: true }, 'and a no stays a no');
});

test('a generation is never used again: unlink, then attach again, gives a larger one and another secret name', async (t) => {
  const { db, userId, sealed, apps, botId } = await start(t);
  await apps.set(userId, 'scout', TOKEN);
  const id = await botId('scout');
  const old = appFence(db, { botId: id, gen: 1 });
  await apps.remove(userId, 'scout');
  await apps.set(userId, 'scout', TOKEN);
  const { rows: [row] } = await db.query('SELECT version FROM bot_discord_apps');
  assert.ok(row.version > 1, `generation ${row.version} must be larger than the first`);
  assert.deepEqual([...sealed.keys()], [`discord/${userId}/${id}/${APP}/${row.version}`]);
  await assert.rejects(old(), { fenced: true }, 'the first installation stays over');
});

test('a token being saved is not swept before its row exists, and is swept once abandoned or old', async (t) => {
  const { db, userId, sealed, apps } = await start(t);
  const ref = `discord/${userId}/${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}/${APP}/99`;
  sealed.set(ref, TOKEN);
  await db.query("INSERT INTO discord_secrets (ref, user_id, state) VALUES ($1, $2, 'pending')", [ref, userId]);
  await apps.sweep();
  assert.equal(sealed.size, 1, 'a young pending secret is left alone');
  assert.equal((await db.query('SELECT closed FROM discord_secrets')).rows[0].closed, false);
  await db.query("UPDATE discord_secrets SET created_at = now() - interval '1 hour'");
  await apps.sweep();
  assert.equal(sealed.size, 0, 'an old pending one is a crashed save');
});

test('a sweep in the middle of a save does not take the new token, and the save still lands', async (t) => {
  const { db, userId, sealed, apps, botId, vault } = await start(t);
  const mid = createDiscordApps({
    db, log: () => {},
    vault: { ...vault, set: async (k, v, o) => { const ok = await vault.set(k, v, o); await apps.sweep(userId); return ok; } },
    inspect: async () => ({ appId: APP, botUserId: '222222222222222222', name: 'Scout app', isPublic: false }),
  });
  await mid.set(userId, 'scout', TOKEN);
  const { rows: [row] } = await db.query('SELECT version, status FROM bot_discord_apps');
  assert.equal(row.status, 'ok');
  assert.deepEqual([...sealed.keys()], [`discord/${userId}/${await botId('scout')}/${APP}/${row.version}`]);
  assert.deepEqual((await db.query('SELECT state FROM discord_secrets')).rows, [{ state: 'active' }]);
});

test('two saves at once: one wins, the other is told it changed and its secret is cleaned up', async (t) => {
  const { db, userId, sealed, apps, botId } = await start(t);
  await apps.set(userId, 'scout', TOKEN);
  const results = await Promise.allSettled([apps.set(userId, 'scout', TOKEN), apps.set(userId, 'scout', TOKEN)]);
  assert.ok(results.filter((r) => r.status === 'fulfilled').length >= 1);
  for (const r of results) if (r.status === 'rejected') assert.equal(r.reason.code, 'changed');
  const { rows: [row] } = await db.query('SELECT version FROM bot_discord_apps');
  assert.deepEqual([...sealed.keys()], [`discord/${userId}/${await botId('scout')}/${APP}/${row.version}`]);
  assert.equal((await db.query("SELECT 1 FROM discord_secrets WHERE state <> 'active'")).rows.length, 0);
});

// An unlink ends every save that began before it: wherever the save had got to, whether the bot had an app yet, and whether the
// unlink's clean-up has run (the row is gone) or not (the row is still there, disabled).
for (const [linked, first] of [[true, 'a new token'], [false, 'a first app']]) {
  for (const [cleaned, after] of [[true, 'after its clean-up'], [false, 'before its clean-up']]) {
    for (const at of ['inspect', 'vault']) {
      test(`an unlink during a save of ${first} (${at === 'inspect' ? 'while Discord is asked' : 'while the token is sealed'}) ends that save, ${after}`, async (t) => {
        const { db, userId, sealed, apps, botId, vault } = await start(t);
        if (linked) await apps.set(userId, 'scout', TOKEN);
        const id = await botId('scout');
        const unlink = () => (cleaned ? apps.remove(userId, 'scout') : apps.disable(userId, id));
        const saving = createDiscordApps({
          db, log: () => {},
          vault: { ...vault, set: async (k, v, o) => { const ok = await vault.set(k, v, o); if (at === 'vault') await unlink(); return ok; } },
          inspect: async () => { if (at === 'inspect') await unlink(); return { appId: APP, botUserId: '222222222222222222', name: 'Scout app', isPublic: false }; },
        });
        await assert.rejects(saving.set(userId, 'scout', TOKEN), { code: 'changed' });
        assert.equal((await db.query("SELECT 1 FROM bot_discord_apps WHERE status <> 'disabled'")).rows.length, 0, 'still unlinked');
        await apps.sweep(userId);
        assert.equal(sealed.size, 0, 'no token is left');
        await apps.set(userId, 'scout', TOKEN);
        assert.equal((await db.query("SELECT 1 FROM bot_discord_apps WHERE status = 'ok'")).rows.length, 1, 'a save that begins after the unlink works');
      });
    }
  }
}

test('an unlink of one bot leaves a save for another bot alone, and a save works over a row an unlink has not cleaned up', async (t) => {
  const { db, userId, apps, botId, vault } = await start(t);
  const id = await botId('scout');
  const saving = createDiscordApps({
    db, log: () => {}, vault: { ...vault, set: async (k, v, o) => { await apps.remove(userId, 'other'); return vault.set(k, v, o); } },
    inspect: async () => ({ appId: APP, botUserId: '222222222222222222', name: 'Scout app', isPublic: false }),
  });
  await saving.set(userId, 'scout', TOKEN);
  await apps.disable(userId, id);
  await apps.set(userId, 'scout', TOKEN);
  assert.deepEqual((await db.query('SELECT bot_id, status FROM bot_discord_apps')).rows, [{ bot_id: id, status: 'ok' }]);
});

test('a save paused past the pending window cannot publish a token the sweep took: it is refused and cleaned up', async (t) => {
  const { db, userId, sealed, apps, botId, vault } = await start(t);
  const late = createDiscordApps({
    db, log: () => {}, pendingMs: 0,
    vault: { ...vault, set: async (k, v, o) => { const ok = await vault.set(k, v, o); await new Promise((r) => setTimeout(r, 5)); await late.sweep(userId); return ok; } },
    inspect: async () => ({ appId: APP, botUserId: '222222222222222222', name: 'Scout app', isPublic: false }),
  });
  await assert.rejects(late.set(userId, 'scout', TOKEN), { code: 'changed' });
  assert.equal((await db.query('SELECT 1 FROM bot_discord_apps')).rows.length, 0);
  assert.equal(sealed.size, 0);
  assert.equal((await db.query('SELECT 1 FROM discord_secrets')).rows.length, 0);
  await apps.set(userId, 'scout', TOKEN); // and a fresh save still works
  assert.equal(sealed.size, 1);
  void botId;
});

test('the fence reads the owner and the bot live: an account that is going, or a bot that is gone, sends nothing', async (t) => {
  const { db, userId, apps, botId } = await start(t);
  await apps.set(userId, 'scout', TOKEN);
  const id = await botId('scout');
  const { rows: [{ version }] } = await db.query('SELECT version FROM bot_discord_apps');
  await appFence(db, { botId: id, gen: version })();
  await db.query('UPDATE users SET deleting_at = now() WHERE id = $1', [userId]);
  await assert.rejects(appFence(db, { botId: id, gen: version })(), { fenced: true });
  await db.query('UPDATE users SET deleting_at = NULL WHERE id = $1', [userId]);
  await db.query('UPDATE bots SET deleted_at = now() WHERE id = $1', [id]);
  await assert.rejects(appFence(db, { botId: id, gen: version })(), { fenced: true });
});

test('signed out or taken off at any point of a save: no app is switched on and no token stays, and that is what is said', async (t) => {
  for (let n = 1; ; n++) {
    const { db, userId, sealed, apps } = await start(t);
    const asked = [];
    const claim = async (tx) => { asked.push(!!tx); if (asked.length >= n) throw Object.assign(new Error('over'), { code: 'signed_out' }); };
    let err = null;
    try { await apps.set(userId, 'scout', TOKEN, { claim }); } catch (e) { err = e; }
    if (!err) { assert.deepEqual(asked, [false, false, true], 'after Discord, under the lock of the vault, and in the transaction'); break; }
    assert.equal(err.code, 'signed_out');
    assert.deepEqual([sealed.size, (await db.query('SELECT 1 FROM discord_secrets')).rows.length, (await db.query('SELECT 1 FROM bot_discord_apps')).rows.length], [0, 0, 0], `lost at ${n}`);
    assert.ok(n < 10);
  }
});

test('a token whose write was never answered stays on record, so that a later sweep finds it', async (t) => {
  const { db, userId, vault } = await start(t);
  const apps = createDiscordApps({ db, log: () => {}, vault: { ...vault, set: async () => { throw new Error('no answer'); } },
    inspect: async () => ({ appId: APP, botUserId: '222222222222222222', name: 'Scout app', isPublic: false }) });
  await assert.rejects(apps.set(userId, 'scout', TOKEN), /no answer/);
  assert.deepEqual((await db.query('SELECT state, closed FROM discord_secrets')).rows, [{ state: 'pending', closed: false }]);
});

test('letting others talk to a bot: off at first, switched by its owner only, and off again after an unlink', async (t) => {
  const { db, userId, apps } = await start(t);
  const on = async () => (await db.query("SELECT guests FROM bot_discord_apps WHERE status <> 'disabled'")).rows[0]?.guests;
  await apps.set(userId, 'scout', TOKEN);
  const shown = async () => (await db.query('SELECT bot_id AS id, version FROM bot_discord_apps')).rows[0];
  const card = await shown();
  assert.equal(await on(), false);
  await apps.permit(userId, card, 'guests', true);
  assert.equal(await on(), true);
  const { rows: [{ id: other }] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
  await assert.rejects(apps.permit(other, card, 'guests', false), { code: 'changed' });
  assert.equal(await on(), true);
  for (const name of ['other', 'toString', undefined]) await assert.rejects(apps.permit(userId, card, name, true), { code: 'no_such_permission' });
  await apps.permit(userId, card, 'guests', 'yes');
  assert.equal(await on(), false, 'only true is on');
  await apps.permit(userId, card, 'guests', true);
  await apps.remove(userId, 'scout');
  await apps.set(userId, 'scout', TOKEN);
  assert.equal(await on(), false);
  await assert.rejects(apps.permit(userId, card, 'guests', true), { code: 'changed' }, 'a page from before the app was replaced says nothing about the new one');
  assert.equal(await on(), false);
  for (const odd of [{}, { id: 'scout', version: 1 }, { ...card, version: '1' }, { ...card, version: 2 ** 40 }]) await assert.rejects(apps.permit(userId, odd, 'guests', true), { code: 'changed' });
  await apps.permit(userId, await shown(), 'guests', true);
  assert.equal(await on(), true);
  const joins = async () => (await db.query("SELECT joins FROM bot_discord_apps WHERE status <> 'disabled'")).rows[0].joins;
  assert.equal(await joins(), false, 'each has its own switch');
  await apps.permit(userId, await shown(), 'joins', true);
  assert.equal(await joins(), true);
  const levels = async () => { const { rows: [a] } = await db.query("SELECT joins, joins_level, guests_level FROM bot_discord_apps WHERE status <> 'disabled'"); return Object.values(a); };
  const now = await shown();
  await apps.level(userId, now, 'joins', 'chatty');
  await apps.level(userId, now, 'guests', 'less');
  assert.deepEqual(await levels(), [true, 'chatty', 'less']);
  await assert.rejects(apps.level(other, now, 'joins', 'quiet'), { code: 'changed' });
  await assert.rejects(apps.level(userId, card, 'joins', 'quiet'), { code: 'changed' }, 'an older page');
  await assert.rejects(apps.level(userId, now, 'sync', 'quiet'), { code: 'no_such_permission' });
  for (const odd of ['more', 'toString', undefined, ['quiet']]) await assert.rejects(apps.level(userId, now, 'joins', odd), { code: 'no_such_level' });
  assert.deepEqual(await levels(), [true, 'chatty', 'less']);
});
