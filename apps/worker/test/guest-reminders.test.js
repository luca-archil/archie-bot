// What other people asked a bot to remind them of goes out once, for them, where they asked, and only while the owner lets them.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { migrateUp } from '@archie/db';
import createStep from '../src/steps/guest-reminders.js';
import { asService, openTestDb } from '../../../packages/db/test/helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());
let n = 0;

async function world({ service = 'discord', reply = async (post) => { await post(); }, surface = true, allowed = async () => true } = {}) {
  n += 1;
  await db.query('DELETE FROM guest_reminders');
  const { rows: [{ id: userId }] } = await db.query('INSERT INTO users (claude_signed_in) VALUES (true) RETURNING id');
  await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'slack', 'T1', $2)", [userId, `U${n}`]);
  const { rows: [{ id: botId }] } = await db.query("INSERT INTO bots (user_id, name, job, ready_at, guest_reminders) VALUES ($1, 'scout', 'x', now(), true) RETURNING id", [userId]);
  const app = service === 'slack' ? `A${n}` : String(222222222222222222n + BigInt(n));
  if (service === 'slack') await db.query("INSERT INTO bot_slack_apps (bot_id, user_id, app_id, team_id, bot_user_id, app_name, version, channels, guests) VALUES ($1, $2, $3, 'T1', 'UBOT', 'App', 1, true, true)", [botId, userId, app]);
  else await db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version, guests) VALUES ($1, $2, $3, $3, 'App', 1, true)", [botId, userId, app]);
  const [said, logged] = [[], []];
  const it = { surface };
  const wait = async ({ guest = 'g1', words = 'send the report', due = '-1 second', gen = 1, via = `${service}:${app}` } = {}) => (await db.query(`INSERT INTO guest_reminders (user_id, bot_id, gen, guests_rev, message_id, guest, reply_to, words, due_at)
    VALUES ($1, $2, $3, 0, $4, $5, $6, $7, now() + $8::interval) RETURNING id`, [userId, botId, gen, randomUUID(), guest, JSON.stringify({ channelId: 'c1', threadId: 't1', via }), words, due])).rows[0].id;
  /** A worker that looks once. */
  const look = async () => {
    const step = createStep({ db: asService(db, 'worker'), allowed, log: (...a) => logged.push(a), surfaceOf: async () => (it.surface ? {
      placed: async () => it.placed ?? true,
      reply: async (to, text, { last, mention, single }) => { assert.ok(single); await reply(async () => { await last(); said.push([to.threadId, mention, text]); }, it); },
    } : undefined) });
    await step.tick();
    await step.sending;
  };
  const left = async () => (await db.query('SELECT sent FROM guest_reminders WHERE bot_id = $1', [botId])).rows.map((r) => r.sent);
  const later = () => db.query("UPDATE guest_reminders SET lease_until = now() - interval '1 second'");
  return Object.assign(it, { userId, botId, said, logged, wait, look, left, later });
}
const SENT = [['t1', 'g1', 'you asked me to remind you: send the report']];

test('kept under what may be a thread: it waits, and goes once it is clear that it is none', async () => {
  const w = await world();
  w.placed = false;
  await w.wait();
  await w.look();
  assert.deepEqual([w.said, await w.left()], [[], [false]]);
  w.placed = true;
  await w.later();
  await w.look();
  assert.deepEqual([w.said, await w.left()], [SENT, []]);
});

for (const service of ['discord', 'slack']) {
  test(`${service}: when it is due and not before, once, for who asked and where; then it is gone`, async () => {
    const w = await world({ service });
    await w.wait();
    await w.wait({ guest: 'g2', due: '1 hour' });
    await w.look();
    await w.look();
    assert.deepEqual([w.said, await w.left()], [SENT, [false]]);
  });

  test(`${service}: the owner switches either off, or replaces the app: dropped, also when it is on again before anybody looked`, async () => {
    const table = `bot_${service}_apps`;
    const guests = (on) => `UPDATE ${table} SET guests = ${on} WHERE bot_id = $1`;
    const own = (on) => `UPDATE bots SET guest_reminders = ${on} WHERE id = $1`;
    for (const offs of [[own(false)], [own(false), own(true)], [guests(false)], [guests(false), guests(true)], [`UPDATE ${table} SET version = 2 WHERE bot_id = $1`],
      ...(service === 'slack' ? [['UPDATE bot_slack_apps SET channels = false WHERE bot_id = $1']] : [])]) {
      const w = await world({ service });
      await w.wait();
      for (const off of offs) await db.query(off, [w.botId]);
      await w.look();
      assert.deepEqual([w.said, await w.left()], [[], []], offs.join('; '));
    }
  });

  test(`${service}: while the app doesn't work it waits, for a day`, async () => {
    const w = await world({ service });
    await w.wait();
    await db.query(`UPDATE bot_${service}_apps SET status = 'broken' WHERE bot_id = $1`, [w.botId]);
    await w.look();
    assert.deepEqual([w.said, await w.left()], [[], [false]]);
    await db.query("UPDATE guest_reminders SET due_at = now() - interval '25 hours'");
    await w.look();
    assert.deepEqual([w.said, await w.left()], [[], []]);
  });
}

test('switched off, or the owner is off the list, right before it goes out: not sent', async () => {
  const w = await world({ reply: async (post, it) => { await db.query('UPDATE bots SET guest_reminders = false WHERE id = $1', [it.botId]); await post(); } });
  await w.wait();
  await w.look();
  assert.deepEqual([w.said, await w.left()], [[], []]);
  const off = await world({ allowed: async () => false });
  await off.wait();
  await off.look();
  assert.deepEqual([off.said, await off.left()], [[], [false]]);
});

test('whether the owner is still invited is asked in the transaction that marks it, so taking them off the list cannot come in between', async () => {
  const [asked, marked] = [[], []];
  const w = await world({
    allowed: async (who, tx) => { asked.push((await tx.query('SELECT txid_current()::text AS id')).rows[0].id); return true; },
    reply: async (post) => { await post(); marked.push((await db.query('SELECT xmin::text AS id FROM guest_reminders WHERE sent')).rows[0].id); },
  });
  await w.wait();
  await w.look();
  assert.deepEqual([w.said, asked.length, marked], [SENT, 1, asked]);
});

test('all bots of the owner paused: it waits, and goes out when they are back on', async () => {
  const w = await world();
  await w.wait();
  await db.query('UPDATE users SET paused_at = now() WHERE id = $1', [w.userId]);
  await w.look();
  assert.deepEqual([w.said, await w.left()], [[], [false]]);
  await db.query('UPDATE users SET paused_at = NULL WHERE id = $1', [w.userId]);
  await w.look();
  assert.deepEqual([w.said, await w.left()], [SENT, []]);
});

test('only its owner is answered there by now, also right before it goes out: it waits, and goes out when others are answered there again', async () => {
  const only = (w) => db.query("INSERT INTO channel_limits (bot_id, surface, channel_id, only_for, name) VALUES ($1, 'discord', 'c1', 'owner', 'general')", [w.botId]);
  const there = (w) => db.query("UPDATE guest_reminders SET reply_to = reply_to || jsonb_build_object('surface', 'discord', 'botId', $1::text) WHERE bot_id = $1::uuid", [w.botId]);
  for (const late of [false, true]) {
    const w = await world({ reply: async (post, it) => { if (late && !it.was) { it.was = true; await only(it); } await post(); } });
    await w.wait();
    await there(w);
    if (!late) await only(w);
    await w.look();
    assert.deepEqual([w.said, await w.left()], [[], [false]]);
    await db.query("UPDATE channel_limits SET only_for = 'mentions' WHERE bot_id = $1", [w.botId]);
    await w.later();
    await w.look();
    assert.deepEqual([w.said, await w.left()], [SENT, []]);
  }
});

test('a day late by the time it is its turn: dropped, not sent', async () => {
  const w = await world({ reply: async (post) => { await db.query("UPDATE guest_reminders SET due_at = now() - interval '25 hours'"); await post(); } });
  await w.wait();
  await w.wait({ guest: 'g2' });
  await w.look();
  await w.later();
  await w.look();
  assert.deepEqual([w.said, await w.left()], [[], []]);
});

test('surely not posted: tried again later. Maybe posted, or its worker is lost: never twice', async () => {
  let refuse = true;
  const w = await world({ reply: async (post) => { if (refuse) { await post(); w.said.pop(); throw Object.assign(new Error('no'), { refused: true }); } await post(); } });
  await w.wait();
  await w.look();
  await w.look();
  assert.deepEqual([w.said, await w.left()], [[], [false]], 'not right away');
  refuse = false;
  await w.later();
  await w.look();
  assert.deepEqual([w.said, await w.left()], [SENT, []]);
  const unclear = await world({ reply: async (post) => { await post(); throw new Error('timed out'); } });
  await unclear.wait();
  await unclear.look();
  assert.deepEqual([unclear.said, await unclear.left()], [SENT, []]);
  assert.ok(!JSON.stringify([w.logged, unclear.logged]).includes('report'), 'no words in the log');
  const lost = await world();
  await lost.wait();
  await db.query("UPDATE guest_reminders SET sent = true, claim_id = $1, lease_until = now() + interval '1 minute'", [randomUUID()]);
  await lost.look();
  assert.deepEqual(await lost.left(), [true]);
  await lost.later();
  await lost.look();
  assert.deepEqual([lost.said, await lost.left()], [[], []]);
});

test('no app to send it with now: it waits; a deleted bot\'s are dropped', async () => {
  const w = await world({ surface: false });
  await w.wait();
  await w.look();
  assert.deepEqual(await w.left(), [false]);
  w.surface = true;
  await w.later();
  await w.look();
  assert.deepEqual(w.said, SENT);
  await w.wait({ due: '1 hour' });
  await db.query('UPDATE bots SET deleted_at = now() WHERE id = $1', [w.botId]);
  await w.look();
  assert.deepEqual(await w.left(), []);
});
