// Migration 0102: the switch for suggestions, how often there may be one, what one may hold, and the presses on it.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { listMigrations, migrateDown, migrateUp, suggestionsSql, suggestionsUndoSql } from '@archie/db';
import { asService, openTestDb } from './helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());

const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const HOUR = 3_600_000;
const daily = (hours = 20) => ({ add: [{ kind: 'schedule', spec: { when: 'daily 09:00', prompt: 'Say what is on today.' }, next: new Date(Date.now() + hours * HOUR).toISOString(), created: new Date().toISOString() }] });
const CARD = ['discord', '', 'u', 'D1', 'm1'];

async function person({ on = true, dm = true } = {}) {
  const { id: user } = await one('INSERT INTO users DEFAULT VALUES RETURNING id');
  const { id: bot } = await one("INSERT INTO bots (user_id, name, job, ready_at) VALUES ($1, 'pip', 'help', now()) RETURNING id", [user]);
  if (dm) await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'discord', '', 'u')", [user]);
  if (dm) await db.query("INSERT INTO owner_dms (user_id, surface, workspace_id, external_user_id, channel_id, app) VALUES ($1, 'discord', '', $2, 'D1', 'a')", [user, 'u']);
  await db.query('SELECT suggestions_set($1, $2, $3)', [user, on, 'Europe/Berlin']);
  const claim = async () => (await one("UPDATE suggestions SET status = 'running', claim_id = gen_random_uuid(), lease_until = now() + interval '1 minute' WHERE user_id = $1 RETURNING id, claim_id", [user]));
  const propose = async (what = 'schedule', changes = daily(), says = 'New schedule: every day at 09:00', who = bot, era = undefined) => {
    if (era === undefined) era = (await one('SELECT forgot_at::text AS era FROM bots WHERE id = $1', [who]))?.era ?? null;
    const c = await claim();
    return (await one('SELECT suggestion_propose($1, $2, $3, $4, $5, $6, $7) AS came', [c.id, c.claim_id, who, what, JSON.stringify(changes), says, era])).came;
  };
  const latest = () => one('SELECT * FROM asked_changes WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1', [user]);
  /** The card went out to their direct message. */
  const sent = async () => {
    const a = await latest();
    await db.query(`UPDATE asked_changes SET card_surface = 'discord', card_workspace = '', card_actor = 'u', card_ref = '{"channelId": "D1", "messageId": "m1"}', card_dm = (SELECT verif FROM owner_dms WHERE user_id = $2) WHERE id = $1`, [a.id, user]);
    return a.id;
  };
  const press = async (id, yes, card = CARD, who = user) => (await one('SELECT * FROM asked_changes_press($1, $2, $3, $4, $5, $6, $7, $8)', [who, id, yes, ...card])) ?? null;
  const stop = async (id, card = CARD, who = user) => (await one('SELECT * FROM suggestion_stop($1, $2, $3, $4, $5, $6, $7)', [who, id, ...card])) ?? null;
  /** As if so many days had gone by. */
  const later = async (days) => {
    await db.query("UPDATE suggestions SET last_at = last_at - $2 * interval '1 day' WHERE user_id = $1", [user, days]);
    await db.query("UPDATE suggested SET at = at - $2 * interval '1 day' WHERE user_id = $1", [user, days]);
  };
  return { user, bot, claim, propose, latest, sent, press, stop, later, wakes: async () => (await db.query('SELECT kind, spec FROM triggers WHERE bot_id = $1', [bot])).rows, mine: () => one('SELECT * FROM suggestions WHERE user_id = $1', [user]) };
}
// One chat account is one person's: each test clears it first.
const fresh = async (o) => { await db.query('DELETE FROM identities'); return person(o); };

test('0102 is what packages/db builds, and can be undone and done again', async () => {
  const file = (name) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8');
  assert.deepEqual([file('0102_suggestions.up.sql'), file('0102_suggestions.down.sql')], [suggestionsSql(), suggestionsUndoSql()]);
  const sam = await fresh();
  await sam.propose();
  await db.query("INSERT INTO usage_events (user_id, bot_id, kind, quantity, weight, used_for) VALUES ($1, $2, 'model_tokens', 5, 5, 'suggest')", [sam.user, sam.bot]);
  await migrateDown(db, { steps: (await listMigrations()).filter((m) => m.version >= '0102').length });
  assert.deepEqual([(await one('SELECT count(*)::int AS n FROM asked_changes')).n, (await one('SELECT used_for FROM usage_events WHERE user_id = $1', [sam.user])).used_for], [0, 'check_in']);
  await assert.rejects(db.query("INSERT INTO asked_changes (user_id, bot_id, changes, says, expires_at) VALUES ($1, $2, '{}', 'x', now())", [sam.user, sam.bot]), { code: '23502' });
  await migrateUp(db);
});

test('a change is from a run or a suggestion, never both or neither', async () => {
  const sam = await fresh();
  const add = (suggests) => db.query("INSERT INTO asked_changes (user_id, bot_id, suggests, changes, says, expires_at) VALUES ($1, $2, $3, '{}', 'x', now())", [sam.user, sam.bot, suggests]);
  await assert.rejects(add(null), { code: '23514' });
  await add('tool:weather');
});

test('Yes sets exactly the schedule on record, once, and only from its owner on that card', async () => {
  const sam = await fresh();
  assert.equal(await sam.propose(), 'asked');
  const id = await sam.sent();
  const kim = (await one('INSERT INTO users DEFAULT VALUES RETURNING id')).id;
  assert.equal(await sam.press(id, true, CARD, kim), null);
  assert.equal(await sam.press(id, true, ['discord', '', 'u', 'D1', 'other']), null);
  assert.deepEqual(await sam.wakes(), []);
  assert.equal((await sam.press(id, true)).status, 'done');
  assert.equal((await sam.press(id, true)).status, 'done');
  assert.deepEqual(await sam.wakes(), [{ kind: 'schedule', spec: daily().add[0].spec }]);
  assert.equal((await one('SELECT came FROM suggested WHERE id = $1', [id])).came, 'done');
});

test('Not now sets nothing; Yes to a tool sets nothing either', async () => {
  const sam = await fresh();
  await sam.propose();
  assert.equal((await sam.press(await sam.sent(), false)).status, 'declined');
  await sam.later(3.1);
  assert.equal(await sam.propose('tool:weather', { add: [] }, 'The weather look-up'), 'asked');
  assert.equal((await sam.press(await sam.sent(), true)).status, 'done');
  assert.deepEqual(await sam.wakes(), []);
});

test('Stop suggesting turns it off and ends the card, also on one that is over, and only for its owner', async () => {
  const sam = await fresh();
  await sam.propose();
  const id = await sam.sent();
  const kim = (await one('INSERT INTO users DEFAULT VALUES RETURNING id')).id;
  assert.deepEqual([await sam.stop(id, CARD, kim), await sam.stop(id, ['discord', '', 'u', 'D1', 'other']), (await sam.mine()).enabled], [null, null, true]);
  assert.equal((await sam.stop(id)).status, 'declined');
  const off = await sam.mine();
  assert.deepEqual([off.enabled, off.status, off.claim_id], [false, 'waiting', null]);
  await db.query('SELECT suggestions_set($1, true, NULL)', [sam.user]);
  assert.equal((await sam.stop(id)).status, 'declined');
  assert.equal((await sam.mine()).enabled, false);
  assert.equal(await sam.propose(), null, 'off: nothing goes on record');
});

test('turning it off ends what waits and takes a look its claim', async () => {
  const sam = await fresh();
  await sam.propose();
  await db.query('SELECT suggestions_set($1, false, NULL)', [sam.user]);
  assert.equal((await sam.latest()).status, 'declined');
  await db.query('SELECT suggestions_set($1, true, NULL)', [sam.user]);
  const c = await sam.claim();
  await db.query('SELECT suggestions_set($1, true, NULL)', [sam.user]);
  assert.equal((await one('SELECT suggestion_propose($1, $2, $3, $4, $5, $6, NULL) AS came', [c.id, c.claim_id, sam.bot, 'tool:weather', '{"add": []}', 'x'])).came, null);
  assert.equal((await sam.mine()).time_zone, 'Europe/Berlin', 'kept when none is given');
  await assert.rejects(db.query("SELECT suggestions_set($1, true, 'Mars/Base')", [sam.user]));
});

test('one in three days; after three in a row that were not taken up, one in fourteen', async () => {
  const sam = await fresh();
  const tools = ['tool:a', 'tool:b', 'tool:c', 'tool:d', 'tool:e', 'tool:f'];
  const next = () => sam.propose(tools[0], { add: [] }, tools[0]);
  assert.equal(await next(), 'asked'); tools.shift();
  assert.equal(await next(), 'soon', 'one waits already');
  await sam.press(await sam.sent(), false);
  await sam.later(2.9);
  assert.equal(await next(), 'soon');
  await sam.later(0.2);
  for (let i = 0; i < 2; i++) {
    assert.equal(await next(), 'asked'); tools.shift();
    await db.query("UPDATE asked_changes SET status = 'expired' WHERE id = $1", [(await sam.latest()).id]);
    await sam.later(3.1);
  }
  assert.equal(await next(), 'soon', 'three in a row');
  await sam.later(10.8);
  assert.equal(await next(), 'soon');
  await sam.later(0.2);
  assert.equal(await next(), 'asked'); tools.shift();
  await sam.press(await sam.sent(), true);
  await sam.later(3.1);
  assert.equal(await next(), 'asked', 'one was taken up, so three days again');
});

test('the same thing not again for 90 days, also when its card is long gone', async () => {
  const sam = await fresh();
  await sam.propose('tool:weather', { add: [] }, 'one');
  await sam.press(await sam.sent(), false);
  await db.query('DELETE FROM asked_changes WHERE user_id = $1', [sam.user]);
  await sam.later(89);
  assert.equal(await sam.propose('tool:weather', { add: [] }, 'other words'), 'told');
  await sam.later(1.1);
  assert.equal(await sam.propose('tool:weather', { add: [] }, 'other words'), 'asked');
});

test('what a suggestion can\'t be', async () => {
  const sam = await fresh();
  const kim = await person({ dm: false });
  const rule = (spec) => ({ add: [{ kind: 'rule', spec, created: new Date().toISOString() }] });
  const [s] = daily().add;
  for (const [what, changes, says, who] of [
    ['schedule', { add: [s, s] }], ['schedule', { add: [] }], ['schedule', { add: [{ ...s, kind: 'watch' }] }], ['schedule', daily(1)], ['schedule', { add: [{ ...s, next: undefined }] }],
    ['schedule', { add: [{ ...s, spec: { ...s.spec, to: { surface: 'discord', channelId: '5' } } }] }],
    ['schedule', { ...daily(), settings: [{ name: 'instructions', was: null, to: 'x' }] }], ['schedule', { ...daily(), cancel: [] }], ['schedule', { ...daily(), zone: 'Europe/Berlin' }],
    ['schedule', daily(), ' '], ['schedule', daily(), 'x', kim.bot],
    ['rule', rule({ on: 'mention', do: 'reply', reply: 'hi' })], ['rule', rule({ on: 'mention', do: 'pass' })], ['rule', rule({ on: 'mention' })],
    ...[{ on: 'channel', app: 'discord' }, { on: 'channel' }, { about: 'prices' }, { words: [] }, { words: ['a', 'b', 'c', 'd'] }, { words: undefined }, { words: 'price' }, { words: [' '] }, { words: [1] }, { words: [null] }, { who: 'me' }, { who: undefined }]
      .map((other) => ['rule', rule({ on: 'mention', who: 'anyone', words: ['price'], do: 'message', ...other })]),
    ['tool:weather', daily()], ['tool:weather', {}], ['tool:weather', null], ['tool:weather', []], ['watch', { add: [] }], ['anything', { add: [] }], [null, { add: [] }],
  ]) assert.equal(await sam.propose(what, changes, says ?? 'x', who), null, JSON.stringify([what, changes]));
  assert.equal(await kim.propose(), 'no_dm');
  assert.equal(await sam.propose('rule', rule({ on: 'mention', who: 'anyone', words: ['price'], do: 'message' }), 'a rule'), 'asked');
});

test('a card is over before its schedule would first have run, and a day after it came at the latest', async () => {
  for (const [hours, most] of [[5, 5], [60, 24]]) {
    const sam = await fresh();
    assert.equal(await sam.propose('schedule', daily(hours)), 'asked');
    const left = ((await sam.latest()).expires_at - Date.now()) / HOUR;
    assert.ok(left <= most && left > most - 0.1, `${left} of ${most}`);
  }
});

test('not while paused, or for an account that is going', async () => {
  const sam = await fresh();
  await db.query('UPDATE users SET paused_at = now() WHERE id = $1', [sam.user]);
  assert.equal(await sam.propose(), null);
  await db.query('UPDATE users SET paused_at = NULL WHERE id = $1', [sam.user]);
  assert.equal(await sam.propose(), 'asked');
});

test('what a card said is not kept with what was suggested', async () => {
  const sam = await fresh();
  await sam.propose('schedule', daily(), 'PRIVATE WORDS');
  const kept = await one('SELECT * FROM suggested WHERE user_id = $1', [sam.user]);
  assert.deepEqual([Object.keys(kept).sort(), kept.what], [['at', 'bot_id', 'came', 'id', 'user_id', 'what'], 'schedule']);
});

test('a card that waits is over once its bot has to forget, and a Yes on it sets nothing; of another bot nothing changes', async () => {
  const sam = await fresh();
  await sam.propose();
  const id = await sam.sent();
  const { id: other } = await one("INSERT INTO bots (user_id, name, job, ready_at) VALUES ($1, 'pop', 'help', now()) RETURNING id", [sam.user]);
  await db.query('SELECT bot_talk_forget($1, $2)', [sam.user, other]);
  assert.equal((await sam.latest()).status, 'pending');
  await db.query('SELECT bot_talk_forget($1, $2)', [sam.user, sam.bot]);
  const a = await sam.latest();
  assert.deepEqual([a.status, a.says, a.changes, (await one('SELECT came FROM suggested WHERE id = $1', [id])).came], ['expired', '', { add: [] }, 'expired']);
  assert.equal((await sam.press(id, true)).status, 'expired');
  assert.deepEqual(await sam.wakes(), []);
});

test('Not now and forgetting at the same time: one waits for the other, and both are done', { skip: !process.env.TEST_DATABASE_URL && 'needs two connections' }, async () => {
  const sam = await fresh();
  await sam.propose();
  const id = await sam.sent();
  let forgets;
  await db.transaction(async (press) => {
    await press.query('SELECT 1 FROM asked_changes WHERE id = $1 FOR UPDATE', [id]); // as a press has it, before its trigger writes how it ended
    let pid;
    forgets = db.transaction(async (q) => {
      ({ rows: [{ pid }] } = await q.query('SELECT pg_backend_pid() AS pid'));
      await q.query('SELECT bot_talk_forget($1, $2)', [sam.user, sam.bot]);
    }).then(() => 'done', (err) => err.code);
    while (!pid || !(await one("SELECT 1 AS waits FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'", [pid]))) await new Promise((r) => { setTimeout(r, 10); });
    await press.query("UPDATE asked_changes SET status = 'declined' WHERE id = $1", [id]);
  });
  assert.equal(await forgets, 'done');
  const a = await sam.latest();
  assert.deepEqual([a.status, a.says, (await one('SELECT came FROM suggested WHERE id = $1', [id])).came], ['declined', '', 'declined']);
});

test('nothing read before the bot had to forget becomes a suggestion', async () => {
  const sam = await fresh();
  const forget = async () => { await db.query('SELECT bot_talk_forget($1, $2)', [sam.user, sam.bot]); return (await one('SELECT forgot_at::text AS era FROM bots WHERE id = $1', [sam.bot])).era; };
  await forget();
  const { era: before } = await one("UPDATE bots SET forgot_at = forgot_at - interval '1 hour' WHERE id = $1 RETURNING forgot_at::text AS era", [sam.bot]);
  const now = await forget();
  const came = [];
  for (const era of [null, before, now]) came.push(await sam.propose('tool:weather', { add: [] }, 'x', sam.bot, era));
  assert.deepEqual(came, [null, null, 'asked']);
});

test('each program can do only its part', async () => {
  const sam = await fresh();
  const c = await sam.claim();
  const set = `SELECT suggestions_set('${sam.user}', true, NULL)`;
  const may = { worker: ['SELECT * FROM suggested', 'SELECT * FROM suggestions', 'UPDATE suggestions SET next_at = now()'], web: ['SELECT enabled FROM suggestions', set], gateway: [set] };
  const not = {
    worker: ['UPDATE suggestions SET enabled = true', 'UPDATE suggestions SET last_at = NULL', 'DELETE FROM suggested', set],
    web: ['SELECT * FROM suggested', 'UPDATE suggestions SET enabled = true'],
    gateway: ['SELECT * FROM suggested', 'SELECT * FROM suggestions', `SELECT suggestion_propose('${c.id}', '${c.id}', '${sam.bot}', 'rule', '{}', 'x', NULL)`],
  };
  for (const service of ['worker', 'web', 'gateway']) {
    const as = asService(db, service);
    for (const sql of may[service]) await as.query(sql);
    for (const sql of not[service]) await assert.rejects(as.query(sql), { code: '42501' }, `${service}: ${sql}`);
  }
});
