// Migration 0031: whether a bot may take a look at a conversation nobody asked it into is the database's to decide.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { JOIN_LEVELS, JOIN_LIMITS, migrateUp } from '@archie/db';
import { asService, openTestDb } from './helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());
let n = 0;
async function world({ on = true } = {}) {
  const { rows: [{ id: userId }] } = await db.query('INSERT INTO users (claude_signed_in) VALUES (true) RETURNING id');
  const bot = async (name) => {
    n += 1;
    const { rows: [{ id }] } = await db.query("INSERT INTO bots (user_id, name, job, ready_at) VALUES ($1, $2, 'x', now()) RETURNING id", [userId, name]);
    await db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version, joins) VALUES ($1, $2, $3, $3, 'App', 1, $4)", [id, userId, String(111111111111111111n + BigInt(n)), on]);
    return id;
  };
  const botId = await bot('scout');
  const gateway = asService(db, 'gateway');
  const rev = async (b) => (await db.query('SELECT joins_rev FROM bot_discord_apps WHERE bot_id = $1', [b])).rows[0]?.joins_rev ?? 0;
  const ask = async ({ bot: b = botId, gen = 1, place = 'c1', to = {}, rev: r } = {}) =>
    (await gateway.query('SELECT discord_join_look($1, $2, $3, $4, $5) AS ok', [b, gen, r === undefined ? await rev(b) : r, place, JSON.stringify(to)])).rows[0].ok;
  const flip = async (enabled, { user = userId, gen = 1 } = {}) => (await asService(db, 'web').query('SELECT discord_app_joins($1, $2, $3, $4) AS n', [user, botId, gen, enabled])).rows[0].n;
  const looks = async () => (await db.query('SELECT * FROM join_looks WHERE user_id = $1 ORDER BY created_at', [userId])).rows;
  const fill = (count, { bot: b = botId, age = '4 minutes', place = 'old', spoke = null } = {}) => db.query(`INSERT INTO join_looks (user_id, bot_id, gen, joins_rev, place, reply_to, spoke_at, status, due_at, created_at)
    SELECT $1, $2, 1, 0, $5, '{}', now() - $6::interval, 'done', now(), now() - $4::interval FROM generate_series(1, $3::int)`, [userId, b, count, age, place, spoke]);
  return { userId, botId, bot, ask, flip, looks, fill, gateway };
}

test('off unless its owner switched it on, for the installation that is there now and the time it is on', async () => {
  const w = await world({ on: false });
  assert.equal(await w.ask(), false);
  assert.equal(await w.flip(true, { user: (await world()).userId }), 0, 'only the owner of the bot');
  assert.equal(await w.flip(true, { gen: 2 }), 0);
  assert.equal(await w.flip(true), 1);
  assert.equal(await w.ask({ gen: 2 }), false);
  await w.flip(false);
  await w.flip(true);
  assert.equal(await w.ask({ rev: 1 }), false, 'from before it was switched off');
  assert.equal(await w.ask({ to: { userId: 'forged', gen: 9, channelId: 'c1' } }), true);
  const [look] = await w.looks();
  assert.deepEqual(look.reply_to, { userId: w.userId, botId: w.botId, gen: 1, channelId: 'c1' });
  assert.equal(look.due_at - look.created_at, JOIN_LIMITS.waitSeconds * 1000);
});

test('another app or an unlink switches it off again, and the switch for others is a separate one', async () => {
  const w = await world();
  const now = async () => (await db.query('SELECT joins, guests FROM bot_discord_apps WHERE bot_id = $1', [w.botId])).rows[0];
  assert.deepEqual(await now(), { joins: true, guests: false });
  await db.query('UPDATE bot_discord_apps SET version = 2 WHERE bot_id = $1', [w.botId]);
  assert.equal((await now()).joins, true, 'a new token for the same app');
  await db.query("UPDATE bot_discord_apps SET app_id = '9' || substr(app_id, 2) WHERE bot_id = $1", [w.botId]);
  assert.equal((await now()).joins, false);
  await db.query('UPDATE bot_discord_apps SET joins = true WHERE bot_id = $1', [w.botId]);
  await db.query("UPDATE bot_discord_apps SET status = 'disabled' WHERE bot_id = $1", [w.botId]);
  assert.equal((await now()).joins, false);
});

test('an owner who is signed out, at their plan limit or leaving, and a bot that is gone: no look', async () => {
  for (const change of ['UPDATE users SET claude_signed_in = false WHERE id = $1', 'UPDATE users SET login_expired_at = now() WHERE id = $1', "UPDATE users SET limited_until = now() + interval '1 hour' WHERE id = $1",
    'UPDATE users SET deleting_at = now() WHERE id = $1', 'UPDATE bots SET deleted_at = now() WHERE user_id = $1', "UPDATE bot_discord_apps SET status = 'broken' WHERE user_id = $1"]) {
    const w = await world();
    await db.query(change, [w.userId]);
    assert.equal(await w.ask(), false, change);
  }
});

test('the limits: per place, longer after it spoke there, waiting, per bot and hour, per owner and day', async () => {
  const w = await world();
  const got = await Promise.all(Array.from({ length: 6 }, () => w.ask()));
  assert.equal(got.filter(Boolean).length, 1, 'once for a place, also when asked at the same moment');
  await w.fill(1, { place: 'quiet' });
  assert.equal(await w.ask({ place: 'quiet' }), true, 'it stayed quiet there four minutes ago');
  await w.fill(1, { place: 'spoke', age: '14 minutes', spoke: '9 minutes' });
  assert.equal(await w.ask({ place: 'spoke' }), false, 'it spoke there nine minutes ago, however long the look waited');
  await w.fill(1, { place: 'long ago', age: '16 minutes', spoke: '11 minutes' });
  assert.equal(await w.ask({ place: 'long ago' }), true);
  const open = await world();
  await open.fill(1, { place: 'open' });
  await db.query("UPDATE join_looks SET status = 'running' WHERE user_id = $1", [open.userId]);
  assert.equal(await open.ask({ place: 'open' }), false, 'a look there is still going on');
  const waiting = await world();
  for (let i = 0; i < JOIN_LIMITS.waiting; i++) assert.equal(await waiting.ask({ place: `w${i}` }), true);
  assert.equal(await waiting.ask({ place: 'more' }), false);
  const hour = await world();
  await hour.fill(JOIN_LIMITS.perBotHour);
  assert.equal(await hour.ask(), false);
  const second = await hour.bot('owl');
  assert.equal(await hour.ask({ bot: second }), true, 'another bot of theirs still may');
  await hour.fill(JOIN_LIMITS.perOwnerDay, { bot: second, age: '2 hours' });
  assert.equal(await hour.ask({ bot: second, place: 'c2' }), false, 'the owner, today');
});

test('the gateway and the web have no right on the looks, and only their own routine; an account takes its looks with it', async () => {
  const w = await world();
  await w.ask();
  for (const service of ['gateway', 'web']) for (const sql of ['SELECT place FROM join_looks', 'DELETE FROM join_looks']) await assert.rejects(asService(db, service).query(sql), { code: '42501' }, `${service}: ${sql}`);
  await assert.rejects(w.gateway.query('SELECT discord_app_joins($1, $2, 1, true)', [w.userId, w.botId]), { code: '42501' });
  await assert.rejects(asService(db, 'web').query("SELECT discord_join_look($1, 1, 0, 'c', '{}')", [w.botId]), { code: '42501' });
  await assert.rejects(asService(db, 'worker').query("INSERT INTO join_looks (user_id, bot_id, gen, joins_rev, place, reply_to, due_at) VALUES ($1, $2, 1, 0, $3, '{}', now())", [w.userId, w.botId, randomUUID()]), { code: '42501' });
  await db.query('DELETE FROM users WHERE id = $1', [w.userId]);
  assert.equal((await w.looks()).length, 0);
});

/** The same owner's bot with a Slack app too. */
async function onSlack(w) {
  n += 1;
  await db.query("INSERT INTO bot_slack_apps (bot_id, user_id, app_id, team_id, bot_user_id, app_name, version) VALUES ($1, $2, $3, 'T1', 'UBOT', 'App', 1)", [w.botId, w.userId, `A${n}`]);
  const web = asService(db, 'web');
  const app = async () => (await db.query('SELECT * FROM bot_slack_apps WHERE bot_id = $1', [w.botId])).rows[0];
  return {
    app,
    flip: async (what, on, { user = w.userId, gen = 1 } = {}) => (await web.query(`SELECT slack_app_${what}($1, $2, $3, $4) AS n`, [user, w.botId, gen, on])).rows[0].n,
    ask: async ({ gen = 1, place = 'C1', to = {}, rev } = {}) => (await w.gateway.query('SELECT slack_join_look($1, $2, $3, $4, $5) AS ok', [w.botId, gen, rev ?? (await app()).joins_rev, place, JSON.stringify(to)])).rows[0].ok,
  };
}

test('Slack: off unless the owner switched it on, and only while the bot answers in channels at all', async () => {
  const w = await world({ on: false });
  const s = await onSlack(w);
  const state = async () => { const a = await s.app(); return [a.channels, a.guests, a.joins, a.joins_rev]; };
  assert.equal(await s.ask(), false);
  assert.equal(await s.flip('joins', true), 0, 'not without channels');
  await s.flip('channels', true);
  await s.flip('guests', true);
  assert.equal(await s.ask(), false, 'the other switches don\'t let it join in');
  assert.equal(await s.flip('joins', true, { user: (await world()).userId }), 0, 'only the owner of the bot');
  assert.equal(await s.flip('joins', true, { gen: 2 }), 0);
  assert.equal(await s.flip('joins', true), 1);
  assert.deepEqual(await state(), [true, true, true, 1]);
  assert.equal(await s.ask({ gen: 2 }), false);
  assert.equal(await w.ask(), false, 'the switch of its Discord app is another one');
  assert.equal(await s.ask({ to: { userId: 'forged', gen: 9, channelId: 'C1', via: 'slack:A' } }), true);
  assert.deepEqual((await w.looks())[0].reply_to, { userId: w.userId, botId: w.botId, gen: 1, channelId: 'C1', via: 'slack:A' });
  await s.flip('channels', false);
  assert.deepEqual(await state(), [false, false, false, 2]);
  await s.flip('channels', true);
  assert.deepEqual(await state(), [true, false, false, 2], 'channels on again doesn\'t switch it on again');
  await s.flip('joins', true);
  assert.equal(await s.ask({ rev: 1, place: 'C2' }), false, 'from before it was switched off');
  await db.query("UPDATE bot_slack_apps SET app_id = app_id || 'X' WHERE bot_id = $1", [w.botId]);
  assert.deepEqual(await state(), [false, false, false, 4], 'another app');
  await s.flip('channels', true);
  await s.flip('joins', true);
  await db.query('SELECT slack_bot_unlink($1, $2)', [w.userId, w.botId]);
  assert.deepEqual((await state()).slice(0, 3), [false, false, false], 'unlinked');
  await assert.rejects(w.gateway.query('SELECT slack_app_joins($1, $2, 1, true)', [w.userId, w.botId]), { code: '42501' });
  await assert.rejects(asService(db, 'web').query("SELECT slack_join_look($1, 1, 0, 'c', '{}')", [w.botId]), { code: '42501' });
});

test('Slack and Discord count together', async () => {
  const w = await world();
  const s = await onSlack(w);
  await s.flip('channels', true);
  await s.flip('joins', true);
  for (let i = 0; i < JOIN_LIMITS.waiting; i++) assert.equal(await (i % 2 ? s.ask({ place: `C${i}` }) : w.ask({ place: `d${i}` })), true);
  assert.deepEqual([await s.ask({ place: 'C9' }), await w.ask({ place: 'd9' })], [false, false], 'enough are waiting');
  await db.query("UPDATE join_looks SET status = 'done' WHERE user_id = $1", [w.userId]);
  await w.fill(JOIN_LIMITS.perBotHour - JOIN_LIMITS.waiting);
  assert.deepEqual([await s.ask({ place: 'C9' }), await w.ask({ place: 'd9' })], [false, false], 'enough for this bot this hour');
});

test('how chatty: every bot starts at normal, and each level has its own limits, per place, bot and hour, owner and day', async () => {
  assert.equal((await db.query('SELECT joins_level FROM bot_discord_apps WHERE bot_id = $1', [(await world()).botId])).rows[0].joins_level, 'normal');
  for (const [level, l] of Object.entries(JOIN_LEVELS)) {
    const at = async () => {
      const w = await world();
      const s = await onSlack(w);
      for (const what of ['channels', 'joins']) await s.flip(what, true);
      const web = asService(db, 'web');
      for (const service of ['discord', 'slack']) assert.equal((await web.query(`SELECT ${service}_app_level($1, $2, 1, 'joins', $3) AS n`, [w.userId, w.botId, level])).rows[0].n, 1);
      return [w, w.ask, s.ask];
    };
    for (const service of [1, 2]) {
      const place = await at();
      const [w, ask] = [place[0], place[service]];
      await w.fill(1, { place: 'p1', age: `${l.placeMinutes * 60 - 20} seconds` });
      assert.equal(await ask({ place: 'p1' }), false, `${level}: too soon`);
      await w.fill(1, { place: 'p2', age: `${l.placeMinutes * 60 + 1} seconds` });
      assert.equal(await ask({ place: 'p2' }), true, `${level}: again`);
      await w.fill(1, { place: 'p3', age: '59 minutes', spoke: `${l.afterReplyMinutes * 60 - 20} seconds` });
      assert.equal(await ask({ place: 'p3' }), false, `${level}: it spoke there`);
      const hour = await at();
      await hour[0].fill(l.perBotHour - 1);
      assert.deepEqual([await hour[service]({ place: 'a' }), await hour[service]({ place: 'b' })], [true, false], `${level}: the hour`);
      const day = await at();
      await day[0].fill(l.perOwnerDay - 1, { age: '2 hours' });
      assert.deepEqual([await day[service]({ place: 'a' }), await day[service]({ place: 'b' })], [true, false], `${level}: the day`);
    }
  }
});

test('the choice is the owner\'s, for the installation they saw, and one that exists; it is no switch and starts no new time', async () => {
  const w = await world({ on: false });
  const web = asService(db, 'web');
  const choose = async (level, { user = w.userId, gen = 1, permission = 'joins' } = {}) => (await web.query('SELECT discord_app_level($1, $2, $3, $4, $5) AS n', [user, w.botId, gen, permission, level])).rows[0].n;
  const row = async () => { const { rows: [a] } = await db.query('SELECT * FROM bot_discord_apps WHERE bot_id = $1', [w.botId]); return [a.joins, a.joins_rev, a.joins_level, a.guests, a.guests_rev, a.guests_level]; };
  assert.deepEqual([await choose('chatty', { user: (await world()).userId }), await choose('chatty', { gen: 2 }), await choose('chatty', { permission: 'other' })], [0, 0, 0]);
  await assert.rejects(choose('endless'), { code: '23514' });
  await assert.rejects(choose('chatty', { permission: 'guests' }), { code: '23514' }, 'the levels of the other one');
  assert.deepEqual(await row(), [false, 0, 'normal', false, 0, 'normal']);
  assert.equal(await choose('chatty'), 1);
  assert.deepEqual(await row(), [false, 0, 'chatty', false, 0, 'normal']);
  assert.equal(await w.ask(), false, 'still off');
  await w.flip(true);
  assert.equal(await choose('quiet'), 1);
  assert.deepEqual(await row(), [true, 1, 'quiet', false, 0, 'normal']);
  assert.equal(await w.ask({ rev: 1 }), true);
  for (const name of ['discord_app_level', 'slack_app_level']) for (const service of ['gateway', 'worker']) await assert.rejects(asService(db, service).query(`SELECT ${name}($1, $2, 1, 'joins', 'chatty')`, [w.userId, w.botId]), { code: '42501' }, `${service}: ${name}`);
});
