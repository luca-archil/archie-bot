// Migration 0045: whether somebody else gets a reminder, for whom, where and how many, is the database's to decide, whatever the worker says.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { migrateUp, REMINDER_LIMITS } from '@archie/db';
import { asService, openTestDb } from './helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());

let n = 0;
async function world({ on = true, service = 'discord' } = {}) {
  n += 1;
  const { rows: [{ id: userId }] } = await db.query('INSERT INTO users (claude_signed_in) VALUES (true) RETURNING id');
  const { rows: [{ id: botId }] } = await db.query("INSERT INTO bots (user_id, name, job, ready_at, guest_reminders) VALUES ($1, 'scout', 'x', now(), $2) RETURNING id", [userId, on]);
  const [table, app] = service === 'slack' ? ['bot_slack_apps', `A${n}`] : ['bot_discord_apps', String(222222222222222222n + BigInt(n))];
  if (service === 'slack') await db.query("INSERT INTO bot_slack_apps (bot_id, user_id, app_id, team_id, bot_user_id, app_name, version, channels, guests) VALUES ($1, $2, $3, 'T1', 'UBOT', 'App', 3, true, true)", [botId, userId, app]);
  else await db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version, guests) VALUES ($1, $2, $3, $3, 'App', 3, true)", [botId, userId, app]);
  const via = `${service}:${app}`;
  /** Ask in a message of their own, which is answered under a claim. */
  const ask = async ({ guest = 'g1', due = '1 hour', words = 'send the report', status = 'running', lease = '1 minute', claim, by = 'worker', to = {}, before = [] } = {}) => {
    const held = randomUUID();
    await db.query("UPDATE guest_messages SET status = 'done' WHERE user_id = $1", [userId]);
    const { rows: [{ id }] } = await db.query(`INSERT INTO guest_messages (user_id, bot_id, gen, guests_rev, dedupe_key, guest, reply_to, text, status, claim_id, lease_until)
      VALUES ($1, $2, 3, 0, $3, $4, $5, 'x', $6, $7, now() + $8::interval) RETURNING id`, [userId, botId, randomUUID(), guest, JSON.stringify({ channelId: 'c1', answered: 'a', follows: true, via, ...to }), status, held, lease]);
    for (const sql of before) await db.query(sql, [botId]);
    const set = async (at = due) => (await asService(db, by).query('SELECT guest_reminder_set($1, $2, now() + $3::interval, $4) AS s', [id, claim ?? held, at, words])).rows[0].s;
    return { id, set, said: await set() };
  };
  const kept = async () => (await db.query('SELECT * FROM guest_reminders WHERE bot_id = $1 ORDER BY created_at', [botId])).rows;
  return { userId, botId, table, via, ask, kept };
}

test('off by itself, and off means none', async () => {
  const w = await world({ on: false });
  assert.equal((await w.ask()).said, null);
  await db.query('UPDATE bots SET guest_reminders = true WHERE id = $1', [w.botId]);
  assert.equal((await w.ask()).said, 'set');
  assert.equal((await w.kept()).length, 1);
});

test('only from a message being answered now; who and where come from that message, and it asks once', async () => {
  const w = await world();
  for (const no of [{ status: 'done' }, { status: 'queued' }, { lease: '-1 second' }, { claim: randomUUID() }, { words: null }, { due: null }]) assert.equal((await w.ask(no)).said, null, JSON.stringify(no));
  const one = await w.ask({ guest: 'g7' });
  assert.deepEqual([one.said, await one.set()], ['set', 'set']);
  const [r, ...more] = await w.kept();
  assert.deepEqual([r.user_id, r.guest, r.gen, r.reply_to, r.words, more.length], [w.userId, 'g7', 3, { channelId: 'c1', via: w.via }, 'send the report', 0]);
  await db.query('UPDATE users SET deleting_at = now() WHERE id = $1', [w.userId]);
  assert.equal((await w.ask()).said, null, 'not once the account is going');
});

for (const service of ['discord', 'slack']) {
  test(`${service}: others were switched off while the message was being answered, or the app was replaced: none, also once it is on again`, async () => {
    const guests = (w, on) => `UPDATE ${w.table} SET guests = ${on} WHERE bot_id = $1`;
    const changes = [(w) => [guests(w, false)], (w) => [guests(w, false), guests(w, true)], (w) => [`UPDATE ${w.table} SET version = 4 WHERE bot_id = $1`],
      (w) => [`UPDATE ${w.table} SET status = 'broken' WHERE bot_id = $1`], (w) => [`DELETE FROM ${w.table} WHERE bot_id = $1`],
      ...(service === 'slack' ? [(w) => [`UPDATE ${w.table} SET channels = false WHERE bot_id = $1`]] : [])];
    for (const change of changes) {
      const w = await world({ service });
      assert.equal((await w.ask()).said, 'set', 'control');
      assert.equal((await w.ask({ before: change(w) })).said, null, String(change(w)));
      assert.equal((await w.kept()).length, 1);
    }
    const w = await world({ service });
    assert.equal((await w.ask({ to: { via: `${service}:other` } })).said, null, 'another app');
  });
}

test('a message has had its one reminder, also after that was sent and is gone', async () => {
  const w = await world();
  const one = await w.ask();
  await db.query('DELETE FROM guest_reminders WHERE bot_id = $1', [w.botId]);
  assert.equal(await one.set('2 hours'), 'set');
  assert.equal((await w.kept()).length, 0);
  assert.equal((await w.ask({ due: '-1 minute' })).said, 'past');
});

test('at most a year ahead, not in the past, and not without end', async () => {
  const w = await world();
  assert.equal((await w.ask({ due: '-1 minute' })).said, 'past');
  assert.equal((await w.ask({ due: `${REMINDER_LIMITS.days + 1} days` })).said, 'far');
  await assert.rejects(w.ask({ words: 'x'.repeat(REMINDER_LIMITS.text + 1) }), { code: '23514' });
  await assert.rejects(w.ask({ words: '' }), { code: '23514' });
  assert.equal((await w.kept()).length, 0);
});

test('so many for each person, and so many for the bot', async () => {
  const w = await world();
  for (let i = 0; i < REMINDER_LIMITS.perPerson; i++) assert.equal((await w.ask()).said, 'set');
  assert.equal((await w.ask()).said, 'yours_full');
  for (let i = REMINDER_LIMITS.perPerson; i < REMINDER_LIMITS.perBot; i++) assert.equal((await w.ask({ guest: `p${Math.floor(i / REMINDER_LIMITS.perPerson)}` })).said, 'set');
  assert.equal((await w.ask({ guest: 'last' })).said, 'bot_full');
  const other = await world();
  assert.equal((await other.ask()).said, 'set', 'another bot has its own');
  await db.query('DELETE FROM guest_reminders WHERE bot_id = $1 AND guest = $2', [w.botId, 'g1']);
  assert.equal((await w.ask()).said, 'set');
});

test('the gateway has no way to them, the page sees and cancels them, and neither can make one; nor can the worker but by asking', async () => {
  const w = await world();
  await w.ask();
  const denied = { code: '42501' };
  await assert.rejects(asService(db, 'gateway').query('SELECT 1 FROM guest_reminders'), denied);
  for (const by of ['gateway', 'web']) await assert.rejects(w.ask({ by }), denied, by);
  for (const by of ['web', 'worker']) {
    await assert.rejects(asService(db, by).query("INSERT INTO guest_reminders (user_id, bot_id, gen, guests_rev, message_id, guest, reply_to, words, due_at) VALUES ($1, $2, 1, 0, $3, 'g', '{}', 'x', now())", [w.userId, w.botId, randomUUID()]), denied, by);
  }
  await assert.rejects(asService(db, 'web').query("UPDATE guest_reminders SET words = 'y'"), denied);
  assert.equal((await asService(db, 'web').query('DELETE FROM guest_reminders WHERE bot_id = $1 RETURNING words', [w.botId])).rows[0].words, 'send the report');
  await w.ask();
  await asService(db, 'web').query('UPDATE bots SET guest_reminders = true WHERE id = $1', [w.botId]);
  assert.equal((await w.kept()).length, 1);
  await asService(db, 'web').query('UPDATE bots SET guest_reminders = false WHERE id = $1', [w.botId]);
  assert.equal((await w.kept()).length, 0, 'switched off by the page: none waits any more');
  await db.query('UPDATE bots SET guest_reminders = true WHERE id = $1', [w.botId]);
  await w.ask();
  await db.query('DELETE FROM bots WHERE id = $1', [w.botId]);
  assert.equal((await w.kept()).length, 0, 'they go with the bot');
});
