// The worker's lane for conversations nobody asked a bot into: one message without tools, or silence, and nothing kept of what people wrote.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { migrateUp } from '@archie/db';
import { createJoins, UNASKED } from '../src/joins.js';
import { asService, openTestDb } from '../../../packages/db/test/helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());
let n = 0;
const CHAT = [{ from: 'Sam', text: 'secret words' }];
async function world({ reply = async () => ({ ok: true, reply: 'try port 8080' }), heard = async (to) => ({ chat: CHAT, to: { ...to, threadId: 'last' } }), current = async () => {}, beforeSend = async () => {}, invited = async () => true } = {}) {
  n += 1;
  await db.query('DELETE FROM join_looks');
  await db.query('DELETE FROM guest_messages');
  const { rows: [{ id: userId }] } = await db.query('INSERT INTO users (claude_signed_in) VALUES (true) RETURNING id');
  const { rows: [{ id: botId }] } = await db.query("INSERT INTO bots (user_id, name, display_name, job, ready_at) VALUES ($1, 'scout', 'Scout', 'x', now()) RETURNING id", [userId]);
  await db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version, joins) VALUES ($1, $2, $3, $3, 'App', 1, true)", [botId, userId, String(111111111111111111n + BigInt(n))]);
  const [asked, said, logged] = [[], [], []];
  const surface = { listenIn: async (to, { last }) => { await last(); return heard(to); }, current, reply: async (to, text, { last, small }) => { await beforeSend(); await last(); said.push([to.threadId, text, small]); } };
  const worker = asService(db, 'worker');
  const joins = createJoins({ rows: async (sql, params) => (await worker.query(sql, params)).rows, surfaceOf: async () => surface, invited, LEASE: "now() + interval '1 minute'", log: (...a) => logged.push(a),
    provisioner: { guestReply: async (...a) => { asked.push(a); return reply(...a); } } });
  const due = async ({ place = 'c1', wait = '-1 second', age = '0 seconds' } = {}) => (await db.query(`INSERT INTO join_looks (user_id, bot_id, gen, joins_rev, place, reply_to, due_at, created_at)
    VALUES ($1, $2, 1, (SELECT joins_rev FROM bot_discord_apps WHERE bot_id = $2), $3, $4, now() + $5::interval, clock_timestamp() - $6::interval) RETURNING id`, [userId, botId, place, JSON.stringify({ channelId: place, threadId: 'm1' }), wait, age])).rows[0].id;
  const go = async () => { const j = await joins.take(); if (j) await joins.look(j, { id: j.claim_id, signal: new AbortController().signal, check: async () => {} }); return j; };
  const row = async (id) => { const { rows: [r] } = await db.query('SELECT status, spoke FROM join_looks WHERE id = $1', [id]); return r && [r.status, r.spoke]; };
  return { userId, botId, joins, asked, said, logged, due, go, row };
}

test('one message that says nobody asked, answering the last thing said; Claude gets the bot\'s own texts and the channel only', async () => {
  const w = await world();
  const id = await w.due();
  await w.go();
  assert.deepEqual(w.said, [['last', 'try port 8080', UNASKED]]);
  const [userId, botId, given] = w.asked[0];
  assert.deepEqual([userId, botId, given.chat, given.message, given.earlier], [w.userId, w.botId, CHAT, undefined, undefined]);
  assert.deepEqual(given.bot, { name: 'scout', displayName: 'Scout', personality: null, greeting: null, job: 'x' });
  assert.deepEqual(await w.row(id), ['done', true]);
  const kept = JSON.stringify([(await db.query('SELECT row_to_json(j) AS j FROM join_looks j')).rows, w.logged]);
  assert.ok(!/secret words|8080/.test(kept), 'nothing of it is kept or logged');
});

test('quiet when it has nothing to add, when there is nothing to join in on, and whatever goes wrong', async () => {
  for (const [o, status, asked] of [
    [{ reply: async () => ({ ok: false, reason: 'quiet' }) }, 'done', 1],
    [{ heard: async () => null }, 'dropped', 0],
    [{ heard: async () => { throw new Error('no access'); } }, 'failed', 0],
    [{ reply: async () => ({ ok: false, reason: 'login_expired' }) }, 'failed', 1],
    [{ reply: async () => { throw new Error('no room'); } }, 'failed', 1],
    [{ current: async () => { throw new Error('Message Content is off'); } }, 'failed', 0],
  ]) {
    const w = await world(o);
    const id = await w.due();
    await w.go();
    assert.deepEqual([w.said, w.asked.length, await w.row(id)], [[], asked, [status, false]], String(Object.values(o)[0]));
  }
});

test('switched off, or off and on again, before it starts, while it thinks or right before it speaks: nothing is said', async () => {
  const off = () => db.query('UPDATE bot_discord_apps SET joins = false');
  const again = async () => { await off(); await db.query('UPDATE bot_discord_apps SET joins = true'); };
  for (const flip of [off, again]) {
    const w = await world();
    const id = await w.due();
    await flip();
    await w.go();
    assert.deepEqual([w.asked.length, w.said.length, await w.row(id)], [0, 0, ['dropped', false]]);
    const thinking = await world({ reply: async () => { await flip(); return { ok: true, reply: 'late' }; } });
    await thinking.due();
    await thinking.go();
    const sending = await world({ beforeSend: flip });
    const sent = await sending.due();
    await sending.go();
    assert.deepEqual([thinking.said, sending.said, await sending.row(sent)], [[], [], ['failed', true]], 'and it counts as spoken');
  }
});

test('only when it is due, one at a time for each owner, after whoever wrote to a bot, and never late', async () => {
  const w = await world();
  await w.due({ wait: '20 seconds' });
  assert.equal(await w.joins.take(), null);
  const [a, b] = [await w.due(), await w.due({ place: 'c2' })];
  const guest = (await db.query("INSERT INTO guest_messages (user_id, bot_id, gen, guests_rev, dedupe_key, guest, reply_to, text) VALUES ($1, $2, 1, 0, 'k', 'g', '{}', 'x') RETURNING id", [w.userId, w.botId])).rows[0].id;
  assert.equal(await w.joins.take(), null);
  await db.query("UPDATE guest_messages SET status = 'done' WHERE id = $1", [guest]);
  const first = await w.joins.take();
  assert.ok([a, b].includes(first.id));
  assert.equal(await w.joins.take(), null);
  await db.query("UPDATE join_looks SET lease_until = now() - interval '1 second' WHERE id = $1", [first.id]);
  const [stale, old] = [await w.due({ age: '6 minutes' }), await w.due({ age: '25 hours' })];
  await w.joins.tidy();
  assert.deepEqual([await w.row(first.id), await w.row(stale), await w.row(old)], [['dropped', false], ['dropped', false], undefined]);
  assert.equal(await w.joins.wanted(first), true);
  await db.query('UPDATE bot_discord_apps SET joins = false');
  assert.equal(await w.joins.wanted(first), false);
  const gone = await world({ invited: async () => false });
  await gone.due();
  assert.equal(await gone.joins.wanted(await gone.joins.take()), false);
});
