// The worker's lane for conversations nobody asked a bot into: one message without tools, or silence, and nothing kept of what people wrote.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { migrateUp } from '@archie/db';
import { createDiscord } from '@archie/discord';
import { createSlack } from '@archie/slack';
import { createFakeSlack } from '../../../packages/slack/src/fake-slack.js';
import { createFakeDiscord } from '../../../packages/discord/src/fake-discord.js';
import { createJoins, UNASKED } from '../src/joins.js';
import { createTalk } from '../src/talk.js';
import { asService, openTestDb } from '../../../packages/db/test/helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());
let n = 0;
const CHAT = [{ from: 'Sam', text: 'secret words' }];
async function world({ reply = async () => ({ ok: true, reply: 'try port 8080' }), heard = async (to) => ({ chat: CHAT, to: { ...to, threadId: 'last' } }), still = async () => {}, beforeSend = async () => {}, invited = async () => true } = {}) {
  n += 1;
  await db.query('DELETE FROM join_looks');
  await db.query('DELETE FROM guest_messages');
  const { rows: [{ id: userId }] } = await db.query('INSERT INTO users (claude_signed_in) VALUES (true) RETURNING id');
  const { rows: [{ id: botId }] } = await db.query("INSERT INTO bots (user_id, name, display_name, job, ready_at) VALUES ($1, 'scout', 'Scout', 'x', now()) RETURNING id", [userId]);
  await db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version, joins) VALUES ($1, $2, $3, $3, 'App', 1, true)", [botId, userId, String(111111111111111111n + BigInt(n))]);
  const [asked, said, logged] = [[], [], []];
  let surface = { listenIn: async (to, { last }) => { await last(); const h = await heard(to); return h && { ...h, ready: still }; }, reply: async (to, text, { last, small }) => { await beforeSend(); await last(); said.push([to.threadId, text, small]); } };
  const worker = asService(db, 'worker');
  const joins = createJoins({ rows: async (sql, params) => (await worker.query(sql, params)).rows, talk: createTalk({ rows: async (sql, params) => (await worker.query(sql, params)).rows }), surfaceOf: async () => surface, invited, LEASE: "now() + interval '1 minute'", log: (...a) => logged.push(a),
    provisioner: { guestReply: async (...a) => { await a[2].ready(); asked.push(a); return reply(...a); } } });
  const due = async ({ place = 'c1', wait = '-1 second', age = '0 seconds', to = { channelId: place, threadId: 'm1' } } = {}) => (await db.query(`INSERT INTO join_looks (user_id, bot_id, gen, joins_rev, place, reply_to, due_at, created_at)
    VALUES ($1, $2, 1, (SELECT joins_rev FROM bot_discord_apps WHERE bot_id = $2), $3, $4, now() + $5::interval, clock_timestamp() - $6::interval) RETURNING id`, [userId, botId, place, JSON.stringify(to), wait, age])).rows[0].id;
  const go = async () => { const j = await joins.take(); if (j) await joins.look(j, { id: j.claim_id, signal: new AbortController().signal, check: async () => {} }); return j; };
  const row = async (id) => { const { rows: [r] } = await db.query('SELECT status, spoke_at IS NOT NULL AS spoke FROM join_looks WHERE id = $1', [id]); return r && [r.status, r.spoke]; };
  const why = async () => (await asService(db, 'web').query('SELECT bot_quiet($1, $2) AS q', [userId, botId])).rows[0].q.last.map((l) => l.what);
  return { userId, botId, joins, asked, said, logged, due, go, row, why, real: (s) => { surface = s; } };
}

test('one message that says nobody asked, answering the last thing said; Claude gets the bot\'s own texts and the channel only', async () => {
  const w = await world();
  const id = await w.due();
  await w.go();
  assert.deepEqual(w.said, [['last', 'try port 8080', UNASKED]]);
  const [userId, botId, given] = w.asked[0];
  assert.deepEqual([userId, botId, given.chat, given.message, given.earlier], [w.userId, w.botId, CHAT, undefined, undefined]);
  assert.deepEqual(given.bot, { name: 'scout', displayName: 'Scout', personality: null, greeting: null, job: 'x', joinsLevel: 'normal', examples: [] });
  assert.deepEqual(await w.row(id), ['done', true]);
  const kept = JSON.stringify([(await db.query('SELECT row_to_json(j) AS j FROM join_looks j')).rows, w.logged]);
  assert.ok(!/secret words|8080/.test(kept), 'nothing of it is kept or logged');
});

test('kept under what may be a thread: nothing there is read, no Claude and no message', async () => {
  const w = await world();
  const where = [];
  w.real({ placed: async (to) => { where.push(to.channelId); return false; }, listenIn: async () => assert.fail('read'), reply: async () => assert.fail('said') });
  const id = await w.due();
  await w.go();
  assert.deepEqual([where, w.asked, await w.row(id)], [['c1'], [], ['dropped', false]]);
});

test('quiet when it has nothing to add, when there is nothing to join in on, and whatever goes wrong', async () => {
  for (const [o, status, asked, why] of [
    [{ reply: async () => ({ ok: false, reason: 'quiet' }) }, 'done', 1, 'silent'],
    [{ heard: async () => null }, 'dropped', 0, 'unread'],
    [{ heard: async () => { throw new Error('no access'); } }, 'failed', 0, 'failed'],
    [{ reply: async () => ({ ok: false, reason: 'login_expired', detail: 'exit 1' }) }, 'failed', 1, 'signed_out'],
    [{ reply: async () => ({ ok: false, reason: 'usage_limit' }) }, 'failed', 1, 'usage_limit'],
    [{ reply: async () => ({ ok: false, reason: 'copies_instructions' }) }, 'failed', 1, 'held_back'],
    [{ reply: async () => { throw new Error('no room'); } }, 'failed', 1, 'failed'],
    [{ still: async () => { throw new Error('Message Content is off'); } }, 'failed', 0, 'failed'],
  ]) {
    const w = await world(o);
    const id = await w.due();
    await w.go();
    assert.deepEqual([w.said, w.asked.length, await w.row(id)], [[], asked, [status, false]], String(Object.values(o)[0]));
    assert.deepEqual(await w.why(), [why], 'what its owner is told');
    if (String(o.reply).includes('login_expired')) assert.deepEqual(w.logged.at(-1), ['did not join in', { id, reason: 'login_expired', detail: 'exit 1' }]);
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
    assert.deepEqual([thinking.said, sending.said, await sending.row(sent)], [[], [], ['failed', false]], 'and it doesn\'t count as spoken');
  }
});

test('kept from joining in there, before it starts, while it thinks or right before it speaks: nothing is said', async () => {
  for (const what of ['mentions', 'owner']) {
    const keep = (w) => db.query("INSERT INTO channel_limits (bot_id, surface, channel_id, only_for, name) VALUES ($1, 'discord', 'c1', $2, 'general')", [w.botId, what]);
    const due = (w) => w.due({ to: { surface: 'discord', botId: w.botId, channelId: 'c1', threadId: 'm1' } });
    const w = await world();
    const id = await due(w);
    await keep(w);
    await w.go();
    assert.deepEqual([w.asked.length, w.said.length, await w.row(id)], [0, 0, ['dropped', false]]);
    const thinking = await world({ reply: async () => { await keep(thinking); return { ok: true, reply: 'late' }; } });
    await due(thinking);
    await thinking.go();
    const sending = await world({ beforeSend: () => keep(sending) });
    await due(sending);
    await sending.go();
    assert.deepEqual([thinking.asked.length, thinking.said, sending.asked.length, sending.said], [1, [], 1, []]);
  }
});

test('all bots of the owner paused, before it starts, while it thinks or right before it speaks: nothing is said', async () => {
  const paused = () => db.query('UPDATE users SET paused_at = now()');
  const w = await world();
  await w.due();
  await paused();
  await w.go();
  const thinking = await world({ reply: async () => { await paused(); return { ok: true, reply: 'late' }; } });
  await thinking.due();
  await thinking.go();
  const sending = await world({ beforeSend: paused });
  await sending.due();
  await sending.go();
  assert.deepEqual([w.asked.length, w.said, thinking.said, sending.said], [0, [], [], []]);
});

test('the talk moved on right before it speaks: it said nothing, so it may look again as if it had stayed quiet; what may have been said counts', async () => {
  let asked = 0;
  const moved = await world({ still: async () => { asked += 1; if (asked > 1) throw Object.assign(new Error('nothing to join in on any more'), { refused: true }); } });
  const id = await moved.due();
  await moved.go();
  assert.deepEqual([moved.asked.length, moved.said, await moved.row(id), await moved.why()], [1, [], ['failed', false], ['unread']]);
  const unclear = await world();
  unclear.real({ listenIn: async (to) => ({ chat: CHAT, to, ready: async () => {} }), reply: async (_to, _text, { last }) => { await last(); throw new Error('Discord POST: HTTP 502'); } });
  const sent = await unclear.due();
  await unclear.go();
  assert.deepEqual(await unclear.row(sent), ['failed', true]);
});

test('a long message is cut between characters', async () => {
  const w = await world({ reply: async () => ({ ok: true, reply: '🎉'.repeat(1000) }) });
  await w.due();
  await w.go();
  const [, text] = w.said[0];
  assert.ok(text.length <= 1800 && text.endsWith('🎉…') && text.isWellFormed(), text.slice(-5));
});

test('signed out or at the plan limit since it was let in: Claude is not asked, and nothing is said', async () => {
  for (const change of ["limited_until = now() + interval '1 hour'", 'login_expired_at = now()', 'claude_signed_in = false']) {
    const hold = () => db.query(`UPDATE users SET ${change}`);
    const w = await world();
    const id = await w.due();
    const j = await w.joins.take();
    await hold();
    assert.equal(await w.joins.wanted(j), false, change);
    await w.joins.look(j, { id: j.claim_id, check: async () => {} });
    assert.deepEqual([w.asked.length, w.said.length, await w.row(id)], [0, 0, ['dropped', false]], change);
    const waking = await world({ reply: async (_u, _b, { claim }) => { await hold(); await claim(); return { ok: true, reply: 'late' }; } });
    await waking.due();
    await waking.go();
    assert.deepEqual(waking.said, [], change);
  }
});

test('switched off, signed out or at the limit while Discord is asked a last time: Claude is not given the words', async () => {
  for (const sql of ['UPDATE bot_discord_apps SET joins = false', 'UPDATE users SET claude_signed_in = false', "UPDATE users SET limited_until = now() + interval '1 hour'"]) {
    const w = await world({ still: () => db.query(sql) });
    const id = await w.due();
    await w.go();
    assert.deepEqual([w.asked.length, w.said.length, await w.row(id)], [0, 0, ['failed', false]], sql);
  }
});

test('Message Content switched off while Discord makes the answer wait: the next try is not made', async () => {
  const fake = createFakeDiscord({ appId: '321' });
  fake.flags = 1 << 19;
  fake.history.set('300', [{ id: '10', type: 0, author: { id: '2', username: 'sam' }, content: 'which port?', mentions: [] }]);
  const slow = async (url, init) => {
    if (init.method !== 'POST' || off === 'done') return fake.fetch(url, init);
    if (off) { off = 'done'; fake.flags = 0; }
    posts.push(url);
    return new Response(JSON.stringify({ retry_after: 0, global: false }), { status: 429 });
  };
  const posts = [];
  let off = true;
  const w = await world();
  const surface = createDiscord({ ...fake, fetch: slow, publicKey: undefined, own: { botId: w.botId, userId: w.userId, gen: 1, botUserId: '200', fence: async () => {} } });
  w.real(surface);
  const id = await w.due({ to: { channelId: '300', threadId: '10', react: { channelId: '300', messageId: '10' } } });
  await w.go();
  assert.deepEqual([w.asked.length, posts.length, fake.messages.length, await w.row(id)], [1, 1, 0, ['failed', true]]);
  fake.flags = 1 << 19;
  await w.due({ to: { channelId: '300', threadId: '10', react: { channelId: '300', messageId: '10' } } });
  await w.go();
  assert.equal(fake.messages.length, 1, 'and with it on it is said');
});

test('Slack: its own switch, only while channels are on, and through the real adapter in the thread of the last message', async () => {
  const w = await world();
  const slack = createFakeSlack({ appId: `AJ${n}`, scopes: ['chat:write', 'users:read', 'channels:history', 'channels:read'] });
  await db.query('UPDATE bot_discord_apps SET joins = false');
  await db.query("INSERT INTO bot_slack_apps (bot_id, user_id, app_id, team_id, bot_user_id, app_name, version, channels, joins) VALUES ($1, $2, $3, 'T1', 'UBOT', 'App', 1, true, true)", [w.botId, w.userId, slack.appId]);
  const rev = async () => (await db.query('SELECT joins_rev FROM bot_slack_apps WHERE bot_id = $1', [w.botId])).rows[0].joins_rev;
  w.real(createSlack({ appId: slack.appId, teamId: 'T1', botToken: slack.botToken, fetch: slack.fetch, own: { botId: w.botId, userId: w.userId, gen: 1, botUserId: 'UBOT', fence: async () => {}, channels: async () => true } }));
  const say = async (text) => { const m = { channel: 'C1', ts: slack.ts(), user: 'U8', text }; slack.said.push(m);
    const id = await w.due({ to: { via: `slack:${slack.appId}`, channelId: 'C1', threadId: m.ts, react: { channelId: 'C1', messageId: m.ts } } }); await db.query('UPDATE join_looks SET joins_rev = $2 WHERE id = $1', [id, await rev()]); return { id, ts: m.ts }; };
  slack.names.U8 = 'Sam';
  const one = await say('which port?');
  await w.go();
  assert.deepEqual([w.asked[0][2].chat, slack.messages[0].thread, slack.messages[0].text, await w.row(one.id)], [[{ from: 'Sam', text: 'which port?' }], one.ts, `try port 8080\n${UNASKED}`, ['done', true]]);
  for (const off of ['joins = false', 'channels = false']) {
    await db.query('UPDATE bot_slack_apps SET channels = true WHERE bot_id = $1', [w.botId]);
    await db.query('UPDATE bot_slack_apps SET joins = true WHERE bot_id = $1', [w.botId]);
    const two = await say('and now?');
    await db.query(`UPDATE bot_slack_apps SET ${off} WHERE bot_id = $1`, [w.botId]);
    await w.go();
    assert.deepEqual([slack.messages.length, await w.row(two.id)], [1, ['dropped', false]], off);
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
