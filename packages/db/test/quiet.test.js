// Migration 0037: why a bot has been quiet, as its owner's page may hear it: times and fixed words.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { GUEST_LEVELS, JOIN_LEVELS, WHY, migrateUp, whyOf } from '@archie/db';
import { asService, openTestDb } from './helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());
let n = 0;
async function world({ joins = true, guests = true } = {}) {
  n += 1;
  const { rows: [{ id: userId }] } = await db.query('INSERT INTO users (claude_signed_in) VALUES (true) RETURNING id');
  const bot = async (name) => (await db.query("INSERT INTO bots (user_id, name, job, ready_at) VALUES ($1, $2, 'x', now()) RETURNING id", [userId, name])).rows[0].id;
  const botId = await bot('scout');
  await db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version, joins, guests) VALUES ($1, $2, $3, $3, 'App', 1, $4, $5)", [botId, userId, String(111111111111111111n + BigInt(n)), joins, guests]);
  const look = (minutes, { count = 1, bot: b = botId, status = 'done', why = null, spoke = null, via = null } = {}) => db.query(`INSERT INTO join_looks (user_id, bot_id, gen, joins_rev, place, reply_to, status, why, spoke_at, due_at, created_at)
    SELECT $1, $2, 1, 0, 'secret place', jsonb_build_object('via', $8::text), $4, $5, now() - $6::int * interval '1 minute', now(), now() - $3::int * interval '1 minute' FROM generate_series(1, $7::int)`, [userId, b, minutes, status, why, spoke, count, via]);
  const heard = (minutes, { count = 1, guest = 'secret person', status = 'done', why = null } = {}) => db.query(`INSERT INTO guest_messages (user_id, bot_id, gen, guests_rev, dedupe_key, guest, reply_to, text, status, why, created_at)
    SELECT $1, $2, 1, 0, gen_random_uuid()::text, $3, '{}', 'secret words', $4, $5, now() - $6::int * interval '1 minute' FROM generate_series(1, $7::int)`, [userId, botId, guest, status, why, minutes, count]);
  const quiet = async (user = userId, b = botId) => (await asService(db, 'web').query('SELECT bot_quiet($1, $2) AS q', [user, b])).rows[0].q;
  const reached = async () => (await quiet()).reached.map((r) => [r.service, r.lane, r.span, Math.round((new Date(r.until) - Date.now()) / 60_000)]);
  return { userId, botId, bot, look, heard, quiet, reached };
}

test('its owner hears what came of looks and messages, newest first, and nothing of what was written, where or by whom', async () => {
  const w = await world();
  assert.deepEqual(await w.quiet(), { claude: { signedIn: true, expiredAt: null, limitedUntil: null }, apps: [{ service: 'discord', works: true, joins: true, guests: true }], reached: [], lookedAt: null, last: [] });
  await w.look(400);
  await w.look(300, { spoke: 299 });
  await w.look(200, { status: 'failed', why: 'usage_limit' });
  await w.look(100, { status: 'dropped' });
  await w.look(90, { status: 'queued' });
  await w.heard(80);
  await w.heard(70, { status: 'failed' });
  const q = await w.quiet();
  assert.deepEqual(q.last.map((l) => [l.lane, l.what]), [['guests', 'failed'], ['guests', 'spoke'], ['joins', 'dropped'], ['joins', 'usage_limit'], ['joins', 'spoke'], ['joins', 'silent']]);
  assert.doesNotMatch(JSON.stringify(q), /secret/);
  await w.look(60, { count: 20 });
  assert.equal((await w.quiet()).last.length, 10);
  await w.heard(50, { count: 10 });
  const later = await w.quiet();
  assert.ok(later.last.every((l) => l.lane === 'guests') && Math.round((Date.now() - new Date(later.lookedAt)) / 60_000) === 60, 'its last look is known, also when newer messages fill the list');
});

test('a look that was only waiting or skipped is no look, and nothing is older than a day', async () => {
  const w = await world();
  await w.look(5, { status: 'queued' });
  await w.look(5, { status: 'dropped' });
  await w.look(25 * 60);
  await w.heard(25 * 60);
  const q = await w.quiet();
  assert.deepEqual([q.lookedAt, q.last.map((l) => l.what)], [null, ['dropped']]);
  await w.look(5, { status: 'dropped', why: 'unread' });
  assert.ok((await w.quiet()).lookedAt);
});

test('only for the owner\'s own bot, and only through the page', async () => {
  const [w, other] = [await world(), await world()];
  await w.look(5);
  assert.equal(await w.quiet(other.userId), null);
  assert.equal(await other.quiet(other.userId, w.botId), null);
  for (const service of ['gateway', 'worker']) await assert.rejects(asService(db, service).query('SELECT bot_quiet($1, $2)', [w.userId, w.botId]), { code: '42501' });
  for (const table of ['join_looks', 'guest_messages']) await assert.rejects(asService(db, 'web').query(`SELECT why FROM ${table}`), { code: '42501' });
  await db.query('UPDATE bots SET deleted_at = now() WHERE id = $1', [w.botId]);
  assert.equal(await w.quiet(), null);
});

test('the limits it is at, by the level of its app, and until when', async () => {
  for (const [level, l] of Object.entries(JOIN_LEVELS)) {
    const w = await world({ guests: false });
    await db.query('UPDATE bot_discord_apps SET joins_level = $2 WHERE bot_id = $1', [w.botId, level]);
    await w.look(50, { count: l.perBotHour - 1 });
    assert.deepEqual(await w.reached(), [], level);
    await w.look(40);
    assert.deepEqual(await w.reached(), [['discord', 'joins', 'hour', 10]], level);
    await w.look(120, { count: l.perOwnerDay - l.perBotHour, bot: await w.bot('other') });
    assert.deepEqual(await w.reached(), [['discord', 'joins', 'day', 22 * 60], ['discord', 'joins', 'hour', 10]], `${level}: the day counts all bots`);
  }
  for (const [level, l] of Object.entries(GUEST_LEVELS)) {
    const w = await world({ joins: false });
    await db.query('UPDATE bot_discord_apps SET guests_level = $2 WHERE bot_id = $1', [w.botId, level]);
    await w.heard(4, { count: l.perPerson - 1 });
    await w.heard(3, { guest: 'another' });
    assert.deepEqual(await w.reached(), [], level);
    await w.heard(2);
    assert.deepEqual(await w.reached(), [['discord', 'guests', 'person', 6]], level);
    for (let i = l.perPerson + 1; i < l.perBotHour; i++) await w.heard(30, { guest: `g${i}` });
    assert.deepEqual(await w.reached(), [['discord', 'guests', 'hour', 30], ['discord', 'guests', 'person', 6]], level);
  }
  const w = await world();
  await w.look(5, { spoke: 4, via: 'slack:x' });
  assert.deepEqual(await w.reached(), [], 'it spoke in the other service');
  await w.look(5, { spoke: 4 });
  assert.deepEqual(await w.reached(), [['discord', 'joins', 'spoke', JOIN_LEVELS.normal.afterReplyMinutes - 4]]);
  await db.query('UPDATE bot_discord_apps SET joins = false WHERE bot_id = $1', [w.botId]);
  assert.deepEqual(await w.reached(), [], 'no limits on what is off');
});

test('how the sign-in, the plan and its app stand', async () => {
  const w = await world();
  await db.query("UPDATE users SET claude_signed_in = false, login_expired_at = now(), limited_until = now() + interval '1 hour' WHERE id = $1", [w.userId]);
  await db.query("UPDATE bot_discord_apps SET status = 'broken' WHERE bot_id = $1", [w.botId]);
  const { claude, apps } = await w.quiet();
  assert.deepEqual([claude.signedIn, !!claude.expiredAt, !!claude.limitedUntil, apps[0].works], [false, true, true, false]);
  await db.query("UPDATE users SET limited_until = now() - interval '1 minute' WHERE id = $1", [w.userId]);
  assert.equal((await w.quiet()).claude.limitedUntil, null);
});

test('a note is one of the fixed words', async () => {
  const w = await world();
  for (const why of WHY) await w.look(1, { status: 'failed', why });
  await assert.rejects(w.look(1, { why: 'what somebody wrote' }), { code: '23514' });
  assert.deepEqual([whyOf('login_not_renewed'), whyOf('usage_limit'), whyOf('toString'), whyOf('no idea')], ['signed_out', 'usage_limit', null, null]);
});
