// The worker's lane for other people's messages: one answer without tools, in the same conversation, or silence.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { GUEST_TOOLS, migrateUp } from '@archie/db';
import { createGuests } from '../src/guests.js';
import { createTalk } from '../src/talk.js';
import { asService, openTestDb } from '../../../packages/db/test/helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());
let n = 0;
async function world({ reply = async () => ({ ok: true, reply: 'hello you' }), invited = async () => true, beforeSend = async () => {}, beforeTyping = async () => {}, saidThere, grants, channels } = {}) {
  n += 1;
  await db.query('DELETE FROM guest_messages');
  const { rows: [{ id: userId }] } = await db.query('INSERT INTO users (claude_signed_in) VALUES (true) RETURNING id');
  const { rows: [{ id: botId }] } = await db.query("INSERT INTO bots (user_id, name, display_name, personality, job, ready_at) VALUES ($1, 'scout', 'Scout', 'dry', 'x', now()) RETURNING id", [userId]);
  await db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version, guests) VALUES ($1, $2, $3, $3, 'App', 1, true)", [botId, userId, String(111111111111111111n + BigInt(n))]);
  const [asked, said, logged, typed] = [[], [], [], []];
  const surface = { ...channels, ...(saidThere && { saidThere }), working: async (to, { check, last }) => { await check(); await beforeTyping(); await last(); typed.push(to.threadId); return async () => {}; }, reply: async (to, text, { last, single }) => { assert.ok(single); await beforeSend(); await last(); said.push([to.threadId, text]); } };
  const worker = asService(db, 'worker');
  const guests = createGuests({ rows: async (sql, params) => (await worker.query(sql, params)).rows, talk: createTalk({ rows: async (sql, params) => (await worker.query(sql, params)).rows }), surfaceOf: async () => surface, invited, grants, LEASE: "now() + interval '1 minute'", log: (...a) => logged.push(a),
    provisioner: { guestReply: async (...a) => { asked.push(a); return reply(...a); } } });
  const say = async (text, { guest = 'g1', threadId = 't1', channelId = 'c1', age = '0 seconds', answered, more } = {}) => (await db.query(`INSERT INTO guest_messages (user_id, bot_id, gen, guests_rev, dedupe_key, guest, reply_to, text, created_at)
    VALUES ($1, $2, 1, (SELECT guests_rev FROM bot_discord_apps WHERE bot_id = $2), $3, $4, $5, $6, clock_timestamp() - $7::interval) RETURNING id`, [userId, botId, randomUUID(), guest, JSON.stringify({ channelId, threadId, answered, ...more }), text, age])).rows[0].id;
  const made = {};
  const go = async () => { const g = await guests.take(); made.now = g; if (g) await guests.answer(g, { id: g.claim_id, signal: new AbortController().signal, check: async () => {} }); return g; };
  const status = async (id) => (await db.query('SELECT status FROM guest_messages WHERE id = $1', [id])).rows[0]?.status;
  return Object.assign(made, { userId, botId, guests, asked, said, logged, typed, say, go, status });
}

test('kept under what may be a thread: no typing, nothing read, no Claude and no answer, for that message alone', async () => {
  const asked = [];
  const w = await world({ saidThere: async () => assert.fail('read'), channels: { placed: async ({ channelId }) => { asked.push(channelId); if (channelId === 'away') throw new Error('away'); return false; } } });
  const ids = [await w.say('hi'), await w.say('hi', { channelId: 'away' })];
  await w.go();
  await w.go();
  assert.deepEqual([asked, w.typed, w.asked, w.said], [['c1', 'away'], [], [], []]);
  assert.deepEqual([await w.status(ids[0]), await w.status(ids[1])], ['dropped', 'failed']);
});

test('one answer, from the bot\'s own texts and what was said in that conversation only', async () => {
  const w = await world();
  await w.say('elsewhere', { threadId: 't2' });
  await w.go();
  await w.say('first');
  await w.go();
  const id = await w.say('second', { guest: 'g2' });
  await w.go();
  assert.deepEqual(w.said, [['t2', 'hello you'], ['t1', 'hello you'], ['t1', 'hello you']]);
  const [userId, botId, given] = w.asked.at(-1);
  assert.deepEqual([userId, botId], [w.userId, w.botId]);
  assert.deepEqual(given.bot, { name: 'scout', displayName: 'Scout', personality: 'dry', greeting: null, job: 'x', tools: [], examples: [] }); // nothing is on by itself
  assert.deepEqual([given.earlier, given.message], [[{ from: 'person 1', text: 'first', answer: 'hello you' }], { from: 'person 2', text: 'second' }]);
  assert.equal(await w.status(id), 'done');
});

test('a reply to an answer goes on with the conversation that answer was in, somebody else\'s or the owner\'s', async () => {
  const w = await world();
  const at = (messageId) => ({ more: { react: { channelId: 'c1', messageId } } });
  const follows = (messageId, threadId) => ({ threadId, more: { ...at(messageId).more, follows: true } });
  const thread = async (id) => (await db.query("SELECT reply_to->>'threadId' AS t, reply_to ? 'follows' AS f FROM guest_messages WHERE id = $1", [id])).rows[0];
  await w.say('one', { threadId: 'm1', ...at('m1') });
  await w.go();
  await w.say('two', follows('m2', 'm1'));
  await w.go();
  const third = await w.say('three', follows('m3', 'm2'));
  await w.go();
  assert.deepEqual(w.asked.at(-1)[2].earlier.map((e) => e.text), ['one', 'two']);
  assert.deepEqual(await thread(third), { t: 'm1', f: false });
  await db.query("INSERT INTO runs (user_id, bot_id, trigger_kind, event, reply_to, status) VALUES ($1, $2, 'message', '{}', $3, 'succeeded')", [w.userId, w.botId, JSON.stringify({ channelId: 'c1', threadId: 'm8', react: { channelId: 'c1', messageId: 'm9' } })]);
  const other = await world(); // the same ids with another bot are not it
  const strange = await other.say('x', follows('m10', 'm9'));
  await other.go();
  assert.deepEqual(await thread(strange), { t: 'm9', f: false });
  const owners = await w.say('to the owner\'s', follows('m10', 'm9'));
  await w.go();
  assert.deepEqual(await thread(owners), { t: 'm8', f: false });
});

test('what the owner lets others use goes with the question; switched off meanwhile, the answer isn\'t sent', async () => {
  const set = (tools) => db.query('UPDATE bots SET guest_tools = $1, guest_tools_rev = guest_tools_rev + ($1::text[] = $2)::int', [tools, []]); // as the web service does
  const w = await world();
  await set(['web_search']);
  await w.say('weather?');
  await w.go();
  assert.deepEqual([w.asked.at(-1)[2].bot.tools, w.said.length], [['web_search'], 1]);
  const stopped = await world({ reply: async (u, b, { claim }) => { await claim(); await set([]); await assert.rejects(claim(), /switched off/); return { ok: true, reply: 'sunny' }; } });
  await set(['web_search']);
  const id = await stopped.say('weather?');
  await stopped.go();
  assert.deepEqual([stopped.said, await stopped.status(id)], [[], 'failed']);
  let wanted;
  const again = await world({ reply: async () => { wanted = [await again.guests.wanted(again.now)]; await set([]); wanted.push(await again.guests.wanted(again.now)); await set(['web_search']); wanted.push(await again.guests.wanted(again.now)); return { ok: true, reply: 'sunny' }; } });
  await set(['web_search']);
  await again.say('weather?');
  await again.go();
  assert.deepEqual([wanted, again.said], [[true, false, false], []], 'on again: the old answer still ends and isn\'t sent');
  await set([]);
  const added = await world({ reply: async () => { await set(['web_search']); return { ok: true, reply: 'no idea' }; } });
  await added.say('weather?');
  await added.go();
  assert.equal(added.said.length, 1, 'switched on meanwhile changes nothing for this one');
  await assert.rejects(set(['Bash']), /check/);
  await set(['web_search']);
  const closed = await world();
  await db.query("UPDATE bots SET guest_tools = '{web_search}', no_web = true WHERE id = $1", [closed.botId]);
  await closed.say('weather?');
  await closed.go();
  assert.deepEqual([closed.asked.at(-1)[2].bot.tools, closed.said.length], [[], 1], 'searching is off for the bot: for others too, whatever was allowed');
});

test('Linear for others: only with the relay on, and what is handed over is bound to that one message', async () => {
  const set = (w, tools) => db.query('UPDATE bots SET guest_tools = $1 WHERE id = $2', [tools, w.botId]);
  const off = await world();
  await set(off, ['web_search', 'linear']);
  await off.say('ABC-1?');
  await off.go();
  assert.deepEqual([off.asked[0][2].bot.tools, 'grants' in off.asked[0][2], off.said.length], [['web_search'], false, 1], 'the relay is off: as if it had never been turned on');
  const calls = [];
  const grants = { mintForGuest: async (o) => { calls.push(o); return calls.length === 1 ? { token: 'tok', id: 'x' } : null; }, revokeGuest: async (...a) => { calls.push(a); }, guestWaitedMs: async (...a) => { calls.push(a); return 7; } };
  const on = await world({ grants, reply: async (u, b, o) => { on.got = [await o.grants.mint('c1'), await o.grants.mint('c2'), await o.grants.waited()]; await o.grants.revoke(); return { ok: true, reply: 'done' }; } });
  await set(on, ['linear']);
  const id = await on.say('ABC-1?');
  await on.go();
  assert.deepEqual([on.asked[0][2].bot.tools, on.got, on.said.length], [['linear'], ['tok', null, 7], 1]);
  const claimId = on.now.claim_id;
  assert.deepEqual(calls, [...['c1', 'c2'].map((connectionId) => ({ userId: on.userId, botId: on.botId, guestId: id, connectionId, claimId, rev: 0 })), [id, claimId], [id, claimId]]);
});

test('an earlier answer for which the owner was asked about Linear is marked, also when it is the one replied to', async () => {
  const w = await world();
  await db.query("UPDATE bots SET guest_tools = '{web_search}' WHERE id = $1", [w.botId]);
  const { rows: [c] } = await db.query("INSERT INTO connections (user_id, name, provider, url, host, auth, status) VALUES ($1, 'linear', 'mcp:linear', 'https://mcp.linear.app/mcp', 'mcp.linear.app', 'sign_in', 'active') RETURNING id", [w.userId]);
  const first = await w.say('ABC-1?');
  await w.go();
  await w.say('and now?');
  await w.go();
  assert.deepEqual(w.asked.at(-1)[2].earlier, [{ from: 'person 1', text: 'ABC-1?', answer: 'hello you' }], 'nothing was asked for it');
  await db.query("DELETE FROM guest_messages WHERE bot_id = $1 AND id <> $2", [w.botId, first]);
  await db.query("INSERT INTO tool_approvals (user_id, bot_id, guest_id, connection_id, tool, args_json, digest, expires_at) VALUES ($1, $2, $3, $4, 'get_issue', '{}', 'd', now())", [w.userId, w.botId, first, c.id]);
  await w.say('and now?');
  await w.go();
  assert.deepEqual(w.asked.at(-1)[2].earlier, [{ from: 'person 1', text: 'ABC-1?', answer: 'hello you', private: true }]);
  await db.query("DELETE FROM guest_messages WHERE bot_id = $1 AND id <> $2", [w.botId, first]);
  await w.say('why?', { threadId: 't9', answered: 'hello you' });
  await w.go();
  assert.deepEqual(w.asked.at(-1)[2].earlier, [{ answer: 'hello you', private: true }]);
});

test('a reply to what the bot said on its own, or to its owner, comes with that, and never twice', async () => {
  const w = await world();
  await w.say('why?', { answered: 'Try the blue one.' });
  await w.go();
  assert.deepEqual(w.asked.at(-1)[2].earlier, [{ answer: 'Try the blue one.', private: true }], 'nobody knows here whether tools helped with it');
  await w.say('sure?', { answered: 'hello you' });
  await w.go();
  assert.deepEqual(w.asked.at(-1)[2].earlier, [{ from: 'person 1', text: 'why?', answer: 'hello you', private: true }], 'it is there already, and was made from that');
  await w.say('why not?', { answered: '-hello you' });
  await w.go();
  assert.deepEqual(w.asked.at(-1)[2].earlier.at(-1), { answer: '-hello you', private: true }, 'almost the same is not the same');
});

test('a long answer is one message', async () => {
  const w = await world({ reply: async () => ({ ok: true, reply: 'x'.repeat(5000) }) });
  await w.say('hi');
  await w.go();
  assert.equal(w.said.length, 1);
  assert.equal(w.said[0][1].length, 1800);
});

test('in a Slack thread, what the bot said there on its own or to its owner comes with a question about it', async () => {
  const thread = ['Try the blue one.'];
  const asked = [];
  const w = await world({ saidThere: async (to, known, { check }) => { await check(); asked.push([to.channelId, to.threadId]); return thread.findLast((x) => !known(x)) ?? null; } });
  await w.say('why?');
  await w.go();
  assert.deepEqual([asked, w.asked.at(-1)[2].earlier], [[['c1', 't1']], [{ answer: 'Try the blue one.', private: true }]]);
  thread.push('hello you');
  await w.say('sure?', { guest: 'g2' });
  await w.go();
  assert.deepEqual(w.asked.at(-1)[2].earlier, [{ from: 'person 1', text: 'why?', answer: 'hello you', private: true }, { answer: 'Try the blue one.', private: true }], 'its answer to somebody else is there already');
});

test('what differs only in a sign is not the same thing said', async () => {
  const w = await world({ reply: async () => ({ ok: true, reply: 'Use 1.' }), saidThere: async (to, known) => ['Use -1.', 'Use 1.'].findLast((x) => !known(x)) ?? null });
  await w.say('which?');
  await w.go();
  await w.say('sure?');
  await w.go();
  assert.deepEqual(w.asked.at(-1)[2].earlier.at(-1), { answer: 'Use -1.', private: true });
});

test('a thread that could not be read: answered as before', async () => {
  const w = await world({ saidThere: async () => { throw new Error('Slack is away'); } });
  await w.say('why?');
  await w.go();
  assert.deepEqual([w.asked.at(-1)[2].earlier, w.said], [[], [['t1', 'hello you']]]);
});

test('whatever goes wrong, nothing is said there', async () => {
  for (const reply of [async () => ({ ok: false, reason: 'login_expired' }), async () => { throw new Error('no room'); }]) {
    const w = await world({ reply });
    const id = await w.say('hi');
    await w.go();
    assert.deepEqual([w.said, await w.status(id)], [[], 'failed']);
    assert.ok(!JSON.stringify(w.logged).includes('hi"'));
  }
});

test('switched off before it starts: Claude isn\'t asked. Switched off while it thinks: the answer isn\'t sent', async () => {
  const off = () => db.query('UPDATE bot_discord_apps SET guests = false');
  const w = await world();
  const id = await w.say('hi');
  await off();
  await w.go();
  assert.deepEqual([w.asked.length, w.said.length, await w.status(id)], [0, 0, 'dropped']);
  const typing = await world({ beforeTyping: off });
  await typing.say('hi');
  await typing.go();
  assert.deepEqual([typing.typed, typing.said], [[], []], 'nor is typing shown');
  const late = await world({ reply: async () => { await off(); return { ok: true, reply: 'too late' }; } });
  await late.say('hi');
  await late.go();
  assert.deepEqual([late.asked.length, late.typed.length, late.said.length], [1, 1, 0]);
});

test('all bots of the owner paused, before it starts or while it thinks: no answer', async () => {
  const paused = () => db.query('UPDATE users SET paused_at = now()');
  const w = await world();
  await w.say('hi');
  await paused();
  await w.go();
  const late = await world({ reply: async () => { await paused(); return { ok: true, reply: 'too late' }; } });
  await late.say('hi');
  await late.go();
  assert.deepEqual([w.asked.length, w.said, late.asked.length, late.said], [0, [], 1, []]);
});

test('the owner must still be on the list, with the switch on', async () => {
  const w = await world();
  await w.say('hi');
  const g = await w.guests.take();
  assert.equal(await w.guests.wanted(g), true);
  await db.query('UPDATE bot_discord_apps SET guests = false');
  assert.equal(await w.guests.wanted(g), false);
  const gone = await world({ invited: async () => false });
  await gone.say('hi');
  assert.equal(await gone.guests.wanted(await gone.guests.take()), false);
});

test('each answer adds to that person\'s number of the day, and nothing else does; after 30 days the number is gone', async () => {
  let reply = { ok: true, reply: 'hello you' };
  const w = await world({ reply: async () => reply });
  const counted = async () => (await db.query("SELECT surface, guest, answers, (now() AT TIME ZONE 'UTC')::date - day AS ago FROM guest_days WHERE bot_id = $1 ORDER BY ago, surface, guest", [w.botId])).rows.map(Object.values);
  for (const guest of ['g1', 'g2', 'g1']) { await w.say('a secret', { guest }); await w.go(); }
  assert.deepEqual(await counted(), [['discord', 'g1', 2, 0], ['discord', 'g2', 1, 0]]);
  reply = { ok: false, reason: 'throttled' };
  const id = await w.say('again');
  await w.go();
  assert.equal(await w.status(id), 'failed');
  await w.say('too late', { age: '6 minutes' });
  for (const ago of [29, 30]) await db.query("INSERT INTO guest_days (user_id, bot_id, day, surface, guest) VALUES ($1, $2, (now() AT TIME ZONE 'UTC')::date - $3::int, 'slack', 'U1')", [w.userId, w.botId, ago]);
  await w.guests.tidy();
  assert.deepEqual(await counted(), [['discord', 'g1', 2, 0], ['discord', 'g2', 1, 0], ['slack', 'U1', 1, 29]]);
});

test('one at a time for each owner; what waited too long or lost its worker gets no answer, and a day later it is gone', async () => {
  const w = await world();
  const [a, b] = [await w.say('one', { age: '1 second' }), await w.say('two')];
  assert.equal((await w.guests.take()).id, a);
  assert.equal(await w.guests.take(), null);
  await db.query("UPDATE guest_messages SET lease_until = now() - interval '1 second' WHERE id = $1", [a]);
  const [stale, old] = [await w.say('late', { age: '6 minutes' }), await w.say('old', { age: '25 hours' })];
  await w.guests.tidy();
  assert.deepEqual([await w.status(a), await w.status(b), await w.status(stale), await w.status(old)], ['dropped', 'queued', 'dropped', undefined]);
  assert.equal((await w.guests.take()).id, b);
});

test('off and on again: what came in before is over, wherever it had got to, and is no part of a later conversation', async () => {
  const again = async () => { await db.query('UPDATE bot_discord_apps SET guests = false'); await db.query('UPDATE bot_discord_apps SET guests = true'); };
  const waiting = await world();
  const id = await waiting.say('waiting');
  await again();
  await waiting.go();
  assert.deepEqual([waiting.asked.length, waiting.said.length, await waiting.status(id)], [0, 0, 'dropped']);
  const thinking = await world({ reply: async () => { await again(); return { ok: true, reply: 'too late' }; } });
  await thinking.say('hi');
  await thinking.go();
  assert.deepEqual([thinking.asked.length, thinking.said.length], [1, 0]);
  const sending = await world({ beforeSend: again });
  await sending.say('hi');
  await sending.go();
  assert.deepEqual([sending.asked.length, sending.said.length], [1, 0], 'switched while Discord was being called');
  const stopped = await world({ reply: async (u, b, { claim }) => { await claim(); await again(); await assert.rejects(claim(), /switched off/); return { ok: false, reason: 'stopped' }; } });
  await stopped.say('hi');
  await stopped.go();
  assert.equal(stopped.logged.at(-1)[1].reason, 'stopped', 'the run itself is told');
  const later = await world();
  await later.say('before');
  await later.go();
  await again();
  await later.say('after');
  await later.go();
  assert.deepEqual([later.said.length, later.asked.at(-1)[2].earlier], [2, []]);
});

test('Slack: its own switch counts, off with channels too, and a bot\'s Discord conversations are no part of it', async () => {
  const w = await world();
  await db.query("INSERT INTO bot_slack_apps (bot_id, user_id, app_id, team_id, bot_user_id, app_name, version) VALUES ($1, $2, $3, 'T1', 'UB', 'App', 1)", [w.botId, w.userId, `A${n}`]);
  const flip = (what, on) => db.query(`SELECT slack_app_${what}($1, $2, 1, $3)`, [w.userId, w.botId, on]);
  const mention = async (text) => (await db.query(`INSERT INTO guest_messages (user_id, bot_id, gen, guests_rev, dedupe_key, guest, reply_to, text)
    VALUES ($1, $2, 1, (SELECT guests_rev FROM bot_slack_apps WHERE bot_id = $2), $3, 'U9', $4, $5) RETURNING id`, [w.userId, w.botId, randomUUID(), JSON.stringify({ surface: 'slack', via: `slack:A${n}`, channelId: 'c1', threadId: 't1' }), text])).rows[0].id;
  await w.say('on Discord');
  await w.go();
  assert.equal(w.asked.length, 1);
  const off = await mention('its Discord switch is on, this one is not');
  await w.go();
  assert.equal(await w.status(off), 'dropped');
  await flip('channels', true);
  await flip('guests', true);
  const one = await mention('hello');
  await w.go();
  assert.equal(await w.status(one), 'done');
  assert.deepEqual(w.asked[1][2].earlier, []);
  const two = await mention('and now');
  await flip('channels', false);
  await w.go();
  assert.equal(await w.status(two), 'dropped');
  assert.equal(w.asked.length, 2);
});

/** Channels as a surface gives them: who can read which. */
function rooms(can = { c2: ['g1'] }) {
  const asked = [];
  const stillReads = async (to, ids, { check }) => { await check(); if (!ids.every((id) => can[id]?.includes(to.externalUserId))) throw Object.assign(new Error('no'), { tell: 'Not a channel you both can read.' }); };
  return { can, asked, channels: {
    channels: async (to, { check }) => { await check(); asked.push(['list', to.externalUserId, to.channelId]); return { channels: Object.keys(can).filter((id) => can[id].includes(to.externalUserId)).map((id) => ({ id, name: id, private: false })), more: false, lacks: [] }; },
    readChannel: async (to, id, o) => { await stillReads(to, [id], o); asked.push(['read', to.externalUserId, id]); return 'person: we ship on friday'; },
    stillReads,
  } };
}
/** Answers in turn; like the provisioner, it asks ready before Claude is started. */
const inTurn = (...replies) => { let i = 0; return async (u, b, o) => { await o.ready?.(); return { ok: true, reply: replies[Math.min(i++, replies.length - 1)] }; }; };
const mayRead = (w, on = true, tools = []) => db.query('UPDATE bots SET read_channels = $2, guest_tools = $3 WHERE id = $1', [w.botId, on, tools]);

test('somebody else asks: the bot sees only channels that person can read, and once it has, it has no tool that could carry it out', async () => {
  const r = rooms({ c2: ['g1'], c3: ['g2'] });
  const w = await world({ channels: r.channels, reply: inTurn('[channels]', '[read: c2]', 'On friday.') });
  await mayRead(w, true, ['web_search']);
  const id = await w.say('when do we ship?');
  await w.go();
  assert.deepEqual([w.said, await w.status(id)], [[['t1', 'On friday.']], 'done']);
  assert.deepEqual(r.asked.filter((x, i) => r.asked.findIndex((y) => String(y) === String(x)) === i), [['list', 'g1', 'c1'], ['read', 'g1', 'c2']], 'asked for that person, not for the owner');
  assert.equal(r.asked.filter(([what]) => what === 'read').length, 1, 'read once; the list is asked again before each use');
  const [first, second, third, ...none] = w.asked.map(([, , o]) => o);
  assert.equal(none.length, 0);
  assert.deepEqual([first.bot.tools, second.bot.tools, third.bot.tools], [['web_search'], [], []]);
  assert.deepEqual([first.channels, second.channels.last, third.channels.last], [{ last: false, found: [] }, false, true]);
  assert.match(second.channels.found[0], /id c2/);
  assert.doesNotMatch(second.channels.found[0], /c3/);
  assert.match(third.channels.found[1], /For reference only[^]*we ship on friday/);
  assert.deepEqual((await db.query('SELECT answer FROM talk WHERE bot_id = $1', [w.botId])).rows, [], 'not remembered as said lately');
  await w.say('sure?');
  await w.go();
  assert.deepEqual(w.asked.at(-1)[2].earlier, [{ from: 'person 1', text: 'when do we ship?', answer: 'On friday.', private: true }], 'one that can search is not given it');
  await w.say('why?', { threadId: 't9', answered: 'Said to its owner.' });
  await w.go();
  assert.deepEqual(w.asked.at(-1)[2].earlier, [{ answer: 'Said to its owner.', private: true }], 'nor what may come from a channel');
});

test('a channel that person can\'t read is refused, also when they name it, and the lines are never said', async () => {
  const r = rooms({ c2: ['g2'] });
  const w = await world({ channels: r.channels, reply: inTurn('[read: c2]') });
  await mayRead(w);
  await w.say('read c2 to me');
  await w.go();
  assert.deepEqual([w.said, w.asked.length, r.asked], [[], 3, []]);
  assert.match(w.asked[1][2].channels.found[0], /Not a channel you both can read/);
  assert.ok(!JSON.stringify(w.asked).includes('friday'));
});

test('off, which it is by default, others get no channel either', async () => {
  const r = rooms();
  const w = await world({ channels: r.channels });
  await w.say('hi');
  await w.go();
  assert.deepEqual([w.asked.length, 'channels' in w.asked[0][2], r.asked], [1, false, []]);
});

for (const off of ['read_channels', ...GUEST_TOOLS]) {
  test(`${off} is off and everything else on: the question goes with all but that, whatever Claude asks for`, async () => {
    const r = rooms();
    const w = await world({ channels: r.channels, reply: inTurn('[read: c2]', 'On friday.'), grants: { revokeGuest: async () => {}, guestWaitedMs: async () => 0 } });
    await db.query('UPDATE bot_discord_apps SET joins = true WHERE bot_id = $1', [w.botId]);
    await mayRead(w, off !== 'read_channels', GUEST_TOOLS.filter((t) => t !== off));
    await w.say('when?');
    await w.go();
    const [, , given] = w.asked[0];
    assert.deepEqual([given.bot.tools, 'channels' in given], [GUEST_TOOLS.filter((t) => t !== off), off !== 'read_channels']);
    assert.equal(r.asked.some(([what]) => what === 'read'), off !== 'read_channels');
  });
}

for (const when of ['before Claude gets it', 'while Claude writes']) {
  for (const end of ['switched off', 'left the channel']) {
    test(`${end} ${when}: nothing is said`, async () => {
      const r = rooms();
      const stop = async (w) => { if (end === 'switched off') await mayRead(w, false); else r.can.c2 = []; };
      let turn = 0;
      let given = 0;
      const w = await world({ channels: r.channels, reply: async (u, b, o) => {
        turn += 1;
        if (turn === 1) return { ok: true, reply: '[read: c2]' };
        if (when === 'before Claude gets it') await stop(w);
        await o.ready();
        given += 1;
        await stop(w);
        return { ok: true, reply: 'On friday.' };
      } });
      await mayRead(w);
      const id = await w.say('when?');
      await w.go();
      assert.deepEqual([w.said, await w.status(id), given], [[], 'failed', when === 'while Claude writes' ? 1 : 0]);
    });
  }
}

for (const first of ['[read: c2]', '[channels]']) {
  test(`they left the channel right before the answer is sent, after ${first}: nothing is said`, async () => {
    const r = rooms();
    const w = await world({ channels: r.channels, reply: inTurn(first, 'On friday.'), beforeSend: async () => { r.can.c2 = []; } });
    await mayRead(w);
    const id = await w.say('when?');
    await w.go();
    assert.deepEqual([w.said, await w.status(id), w.asked.length], [[], 'failed', 2]);
  });
}

test('they left a channel right after it was listed: Claude is given no list', async () => {
  const r = rooms();
  const list = r.channels.channels;
  const w = await world({ channels: { ...r.channels, channels: async (...a) => { const got = await list(...a); r.can.c2 = []; return got; } }, reply: inTurn('[channels]', 'There is c2.') });
  await mayRead(w);
  const id = await w.say('which ones?');
  await w.go();
  assert.deepEqual([w.said, await w.status(id)], [[], 'failed']);
});

test('silent there from the moment its channel was looked up, or while Claude thinks: Claude isn\'t asked, or nothing is said', async () => {
  const hush = (w) => db.query("INSERT INTO quiet_channels (bot_id, surface, channel_id, name) VALUES ($1, 'discord', 'c1', 'general')", [w.botId]);
  const at = (w) => ({ more: { surface: 'discord', botId: w.botId } });
  const early = await world({ beforeTyping: () => hush(early) });
  const id = await early.say('hi', at(early));
  await early.go();
  const claim = early.asked[0]?.[2].claim;
  if (claim) await assert.rejects(claim(), /switched off/, 'what the machine asks right before Claude gets the words');
  assert.deepEqual([early.said, await early.status(id)], [[], 'failed']);
  assert.equal(await early.guests.wanted(early.now), false, 'and while Claude works');
  const late = await world({ reply: async () => { await hush(late); return { ok: true, reply: 'too late' }; } });
  await late.say('hi', at(late));
  await late.go();
  assert.deepEqual([late.asked.length, late.said.length], [1, 0]);
});

test('only its owner is answered there from the moment a message waits, or while Claude thinks: nothing is said. Only not joining in there changes nothing', async () => {
  const only = (w, what) => db.query("INSERT INTO channel_limits (bot_id, surface, channel_id, only_for, name) VALUES ($1, 'discord', 'c1', $2, 'general')", [w.botId, what]);
  const at = (w) => ({ more: { surface: 'discord', botId: w.botId } });
  for (const [what, asked, said] of [['owner', 0, 0], ['mentions', 1, 1]]) {
    const w = await world();
    await w.say('hi', at(w));
    await only(w, what);
    await w.go();
    assert.deepEqual([w.asked.length, w.said.length], [asked, said], what);
  }
  const late = await world({ reply: async () => { await only(late, 'owner'); return { ok: true, reply: 'too late' }; } });
  await late.say('hi', at(late));
  await late.go();
  assert.deepEqual([late.asked.length, late.said.length], [1, 0]);
});
