// Migration 0030: whether somebody else's message to a bot is taken in is the database's to decide, whatever the gateway says.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { GUEST_LEVELS, GUEST_LIMITS, migrateUp } from '@archie/db';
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
    await db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version, guests) VALUES ($1, $2, $3, $3, 'App', 1, $4)", [id, userId, String(111111111111111111n + BigInt(n)), on]);
    return id;
  };
  const botId = await bot('scout');
  const gateway = asService(db, 'gateway');
  const revOf = async (b) => (await db.query('SELECT guests_rev FROM bot_discord_apps WHERE bot_id = $1', [b])).rows[0]?.guests_rev ?? 0;
  const say = async ({ bot: b = botId, gen = 1, guest = 'g1', key = randomUUID(), text = 'hi', to = {}, rev } = {}) =>
    (await gateway.query('SELECT discord_guest_admit($1, $2, $3, $4, $5, $6, $7) AS ok', [b, gen, rev === undefined ? await revOf(b) : rev, key, guest, JSON.stringify(to), text])).rows[0].ok;
  const kept = async () => (await db.query('SELECT * FROM guest_messages WHERE user_id = $1 ORDER BY created_at', [userId])).rows;
  const done = () => db.query("UPDATE guest_messages SET status = 'done' WHERE user_id = $1", [userId]);
  return { userId, botId, bot, say, kept, done, gateway };
}

test('off unless the owner switched it on, and only for the installation that is there now', async () => {
  const off = await world({ on: false });
  assert.equal(await off.say(), false);
  assert.equal((await db.query('SELECT discord_app_guests($1, $2, 1, true) AS n', [off.userId, off.botId])).rows[0].n, 1);
  assert.equal(await off.say(), true);
  assert.equal(await off.say({ gen: 2 }), false);
  assert.equal(await off.say({ bot: randomUUID() }), false);
  const other = await world();
  assert.equal((await db.query('SELECT discord_app_guests($1, $2, 1, false) AS n', [off.userId, other.botId])).rows[0].n, 0, 'only the owner of the bot switches it');
});

test('every change of the switch starts a new time, and a message keeps the one it came in at', async () => {
  const w = await world({ on: false });
  const flip = (on, gen = 1) => db.query('SELECT discord_app_guests($1, $2, $3, $4) AS n', [w.userId, w.botId, gen, on]).then((r) => r.rows[0].n);
  const revs = async () => [(await db.query('SELECT guests_rev FROM bot_discord_apps WHERE bot_id = $1', [w.botId])).rows[0].guests_rev, ...(await w.kept()).map((g) => g.guests_rev)];
  await flip(true);
  await flip(true);
  assert.equal(await w.say(), true);
  assert.deepEqual(await revs(), [1, 1]);
  await flip(false);
  await flip(true);
  for (const rev of [1, 2, null]) assert.equal(await w.say({ rev }), false, 'let in before it was switched off');
  assert.equal(await w.say(), true);
  assert.deepEqual(await revs(), [3, 1, 3]);
  assert.equal(await flip(false, 2), 0, 'not for another installation than the one that was shown');
  assert.deepEqual(await revs(), [3, 1, 3]);
});

test('another app or an unlink switches it off again; a new token for the same app does not', async () => {
  const w = await world();
  const on = async () => (await db.query('SELECT guests FROM bot_discord_apps WHERE bot_id = $1', [w.botId])).rows[0].guests;
  await db.query('UPDATE bot_discord_apps SET version = 2 WHERE bot_id = $1', [w.botId]);
  assert.equal(await on(), true);
  await db.query("UPDATE bot_discord_apps SET app_id = '9' || substr(app_id, 2) WHERE bot_id = $1", [w.botId]);
  assert.equal(await on(), false);
  await db.query('UPDATE bot_discord_apps SET guests = true WHERE bot_id = $1', [w.botId]);
  await db.query("UPDATE bot_discord_apps SET status = 'disabled' WHERE bot_id = $1", [w.botId]);
  await db.query("UPDATE bot_discord_apps SET status = 'ok' WHERE bot_id = $1", [w.botId]);
  assert.equal(await on(), false);
});

test('an owner who is signed out, at their plan limit or leaving, and a bot that is gone: nothing is taken in', async () => {
  for (const change of ["UPDATE users SET claude_signed_in = false WHERE id = $1", "UPDATE users SET login_expired_at = now() WHERE id = $1", "UPDATE users SET limited_until = now() + interval '1 hour' WHERE id = $1",
    'UPDATE bots SET deleted_at = now() WHERE user_id = $1', "UPDATE bot_discord_apps SET status = 'broken' WHERE user_id = $1"]) {
    const w = await world();
    await db.query(change, [w.userId]);
    assert.equal(await w.say(), false, change);
  }
});

test('the same message counts once; the place it goes to is the database\'s, and long text is cut', async () => {
  const w = await world();
  const key = randomUUID();
  assert.equal(await w.say({ key, text: 'x'.repeat(5000), to: { userId: 'forged', botId: 'forged', gen: 99, channelId: '5' } }), true);
  assert.equal(await w.say({ key }), false);
  const [m, ...more] = await w.kept();
  assert.deepEqual([more.length, m.text.length, m.reply_to], [0, GUEST_LIMITS.text, { userId: w.userId, botId: w.botId, gen: 1, channelId: '5' }]);
});

test('the limits: per person, waiting, per bot and hour, per owner and day', async () => {
  const w = await world();
  for (let i = 0; i < GUEST_LIMITS.perPerson; i++) { assert.equal(await w.say(), true); await w.done(); }
  assert.equal(await w.say(), false, 'one person');
  assert.equal(await w.say({ guest: 'g2' }), true, 'somebody else still may');
  await w.done();
  for (let i = 0; i < GUEST_LIMITS.waiting; i++) assert.equal(await w.say({ guest: `w${i}` }), true);
  assert.equal(await w.say({ guest: 'w9' }), false, 'too many waiting');
  await w.done();
  const fill = (count, bot, age) => db.query(`INSERT INTO guest_messages (user_id, bot_id, gen, guests_rev, dedupe_key, guest, reply_to, text, status, created_at)
    SELECT $1, $2, 1, 0, gen_random_uuid()::text, 'f' || i, '{}', 'x', 'done', now() - $4::interval FROM generate_series(1, $3::int) i`, [w.userId, bot, count, age]);
  await fill(GUEST_LIMITS.perBotHour - (await w.kept()).length, w.botId, '1 minute');
  assert.equal(await w.say({ guest: 'new' }), false, 'the bot, this hour');
  const second = await w.bot('owl');
  assert.equal(await w.say({ bot: second, guest: 'new' }), true, 'another bot of theirs still may');
  await w.done();
  await fill(GUEST_LIMITS.perOwnerDay - (await w.kept()).length, second, '2 hours');
  assert.equal(await w.say({ bot: second, guest: 'newer' }), false, 'the owner, today');
});

test('many at the same moment don\'t get past a limit', async () => {
  const w = await world();
  const got = await Promise.all(Array.from({ length: 12 }, () => w.say()));
  assert.equal(got.filter(Boolean).length, GUEST_LIMITS.perPerson);
});

test('the gateway and the web have no right on the messages, and only their own routine; an account takes its messages with it', async () => {
  const w = await world();
  await w.say();
  for (const service of ['gateway', 'web']) {
    for (const sql of ['SELECT text FROM guest_messages', 'DELETE FROM guest_messages', "UPDATE guest_messages SET text = 'x'"]) await assert.rejects(asService(db, service).query(sql), { code: '42501' }, `${service}: ${sql}`);
  }
  await assert.rejects(w.gateway.query('SELECT discord_app_guests($1, $2, 1, true)', [w.userId, w.botId]), { code: '42501' });
  await assert.rejects(asService(db, 'web').query("SELECT discord_guest_admit($1, 1, 0, 'k', 'g', '{}', 'x')", [w.botId]), { code: '42501' });
  await assert.rejects(asService(db, 'worker').query("INSERT INTO guest_messages (user_id, bot_id, gen, guests_rev, dedupe_key, guest, reply_to, text) VALUES ($1, $2, 1, 0, 'k', 'g', '{}', 'x')", [w.userId, w.botId]), { code: '42501' });
  await db.query('DELETE FROM users WHERE id = $1', [w.userId]);
  assert.equal((await w.kept()).length, 0);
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
    say: async ({ gen = 1, guest = 'U9', rev } = {}) => (await w.gateway.query('SELECT slack_guest_admit($1, $2, $3, $4, $5, $6, $7) AS ok', [w.botId, gen, rev ?? (await app()).guests_rev, randomUUID(), guest, JSON.stringify({ via: 'slack:A' }), 'hi'])).rows[0].ok,
  };
}

test('Slack: off unless the owner switched it on, and only while the bot answers in channels at all', async () => {
  const w = await world({ on: false });
  const s = await onSlack(w);
  const state = async () => { const a = await s.app(); return [a.channels, a.guests, a.guests_rev]; };
  assert.equal(await s.say(), false);
  assert.equal(await s.flip('guests', true), 0, 'not without channels');
  await s.flip('channels', true);
  assert.equal(await s.say(), false, 'channels alone let nobody else in');
  const other = await world();
  assert.equal(await s.flip('guests', true, { user: other.userId }), 0);
  assert.equal(await s.flip('guests', true, { gen: 2 }), 0);
  assert.equal(await s.flip('guests', true), 1);
  assert.deepEqual(await state(), [true, true, 1]);
  assert.equal(await s.say(), true);
  assert.equal(await s.say({ gen: 2 }), false);
  assert.equal(await w.say(), false, 'the switch of its Discord app is another one');
  await s.flip('channels', false);
  assert.deepEqual(await state(), [false, false, 2]);
  await s.flip('channels', true);
  assert.deepEqual(await state(), [true, false, 2], 'channels on again doesn\'t let others in again');
  await s.flip('guests', true);
  assert.equal(await s.say({ rev: 1 }), false, 'let in before it was switched off');
  await db.query("UPDATE bot_slack_apps SET app_id = app_id || 'X' WHERE bot_id = $1", [w.botId]);
  assert.deepEqual(await state(), [false, false, 4], 'another app');
  await s.flip('channels', true);
  await s.flip('guests', true);
  await db.query('SELECT slack_bot_unlink($1, $2)', [w.userId, w.botId]);
  assert.deepEqual((await state()).slice(0, 2), [false, false], 'unlinked');
  for (const as of ['gateway', 'worker']) await assert.rejects(asService(db, as).query('SELECT slack_app_guests($1, $2, 1, true)', [w.userId, w.botId]), { code: '42501' });
  for (const as of ['web', 'worker']) await assert.rejects(asService(db, as).query("SELECT slack_guest_admit($1, 1, 1, 'k', 'U9', '{}', 'hi')", [w.botId]), { code: '42501' });
});

test('Slack and Discord count together', async () => {
  const w = await world();
  const s = await onSlack(w);
  await s.flip('channels', true);
  await s.flip('guests', true);
  for (let i = 0; i < GUEST_LIMITS.waiting; i++) assert.equal(await (i % 2 ? s.say({ guest: `U${i}` }) : w.say({ guest: `g${i}` })), true);
  assert.deepEqual([await s.say(), await w.say({ guest: 'g9' })], [false, false], 'enough are waiting');
  await db.query("UPDATE guest_messages SET status = 'done' WHERE user_id = $1", [w.userId]);
  for (let i = GUEST_LIMITS.waiting; i < GUEST_LIMITS.perBotHour; i++) { assert.equal(await s.say({ guest: `V${i}` }), true); await w.done(); }
  assert.deepEqual([await s.say(), await w.say({ guest: 'g9' })], [false, false], 'enough for this bot this hour');
});

test('how much others can talk to it: every bot starts at normal, and each level has its own limits, per person, bot and hour, owner and day', async () => {
  assert.equal((await db.query('SELECT guests_level FROM bot_discord_apps WHERE bot_id = $1', [(await world()).botId])).rows[0].guests_level, 'normal');
  for (const [level, l] of Object.entries(GUEST_LEVELS)) for (const service of ['discord', 'slack']) {
    const at = async () => {
      const w = await world();
      const s = await onSlack(w);
      for (const what of ['channels', 'guests']) await s.flip(what, true);
      assert.equal((await asService(db, 'web').query(`SELECT ${service}_app_level($1, $2, 1, 'guests', $3) AS n`, [w.userId, w.botId, level])).rows[0].n, 1);
      const fill = (count, age, guest = null) => db.query(`INSERT INTO guest_messages (user_id, bot_id, gen, guests_rev, dedupe_key, guest, reply_to, text, status, created_at)
        SELECT $1, $2, 1, 0, gen_random_uuid()::text, coalesce($5, 'f' || i), '{}', 'x', 'done', now() - $4::interval FROM generate_series(1, $3::int) i`, [w.userId, w.botId, count, age, guest]);
      return { say: service === 'slack' ? s.say : w.say, fill };
    };
    const one = await at();
    await one.fill(l.perPerson - 1, '1 minute', 'U1');
    assert.deepEqual([await one.say({ guest: 'U1' }), await one.say({ guest: 'U1' }), await one.say({ guest: 'U2' })], [true, false, true], `${service} ${level}: one person`);
    const hour = await at();
    await hour.fill(l.perBotHour - 1, '30 minutes');
    assert.deepEqual([await hour.say({ guest: 'U1' }), await hour.say({ guest: 'U2' })], [true, false], `${service} ${level}: the hour`);
    const day = await at();
    await day.fill(l.perOwnerDay - 1, '2 hours');
    assert.deepEqual([await day.say({ guest: 'U1' }), await day.say({ guest: 'U2' })], [true, false], `${service} ${level}: the day`);
  }
});
