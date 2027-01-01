// The channels a bot is silent in: what is let in there all the same is over at once, and none of its words are kept.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { migrateUp } from '../src/index.js';
import { asService, openTestDb } from './helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());
const one = async (sql, params) => (await db.query(sql, params)).rows[0];

async function world() {
  const user = (await one('INSERT INTO users DEFAULT VALUES RETURNING id')).id;
  const bot = async (name) => (await one("INSERT INTO bots (user_id, name, job, ready_at) VALUES ($1, $2, 'x', now()) RETURNING id", [user, name])).id;
  const [a, b] = [await bot('scout'), await bot('notes')];
  await asService(db, 'web').query("INSERT INTO quiet_channels (bot_id, surface, channel_id, name) VALUES ($1, 'discord', 'c9', 'general')", [a]);
  return { user, a, b, to: (more) => ({ surface: 'discord', channelId: 'c9', threadId: 't1', botId: a, ...more }) };
}

test('silent is one bot in one channel of one service, its threads too; each service may ask, and the gateway sees no more than that', async () => {
  const w = await world();
  for (const service of ['gateway', 'web', 'worker']) {
    const quiet = async (to) => (await asService(db, service).query('SELECT quiet_there($1) AS q', [to && JSON.stringify(to)])).rows[0].q;
    assert.deepEqual([await quiet(w.to()), await quiet(w.to({ channelId: 'c8' })), await quiet(w.to({ surface: 'slack' })), await quiet(w.to({ botId: w.b })), await quiet(w.to({ channelId: undefined })), await quiet(null)], [true, false, false, false, false, false], service);
  }
  for (const service of ['gateway', 'worker']) await assert.rejects(asService(db, service).query('SELECT channel_id FROM quiet_channels'), /permission denied/);
  await assert.rejects(asService(db, 'worker').query('DELETE FROM quiet_channels'), /permission denied/);
  await assert.rejects(asService(db, 'worker').query("INSERT INTO quiet_channels (bot_id, surface, channel_id, name) VALUES ($1, 'slack', 'C1', 'x')", [w.a]), /permission denied/);
});

test('a bot that is deleted is forgotten there, by whoever deletes it, and only that one', async () => {
  for (const service of ['web', 'worker']) {
    const w = await world();
    await db.query("INSERT INTO quiet_channels (bot_id, surface, channel_id, name) VALUES ($1, 'slack', 'C1', 'plans'), ($2, 'slack', 'C1', 'plans')", [w.a, w.b]);
    const left = async () => (await db.query('SELECT bot_id FROM quiet_channels WHERE bot_id IN ($1, $2)', [w.a, w.b])).rows.map((r) => r.bot_id);
    await asService(db, service).query("UPDATE bots SET name = 'other' WHERE id = $1", [w.a]);
    assert.equal((await left()).length, 3, 'a change of another kind');
    await asService(db, service).query('UPDATE bots SET deleted_at = coalesce(deleted_at, now()) WHERE id = $1', [w.a]);
    assert.deepEqual(await left(), [w.b], service);
  }
});

test('a run for a silent channel is over as it is made, wherever its place is written, and keeps no words', async () => {
  const w = await world();
  const run = (kind, event, to) => one('INSERT INTO runs (user_id, bot_id, trigger_kind, event, reply_to) VALUES ($1, $2, $3, $4, $5) RETURNING status, event, finished_at IS NOT NULL AS over', [w.user, w.a, kind, JSON.stringify(event), to && JSON.stringify(to)]);
  const news = (more) => ({ to: w.to(more), text: 'secret words' });
  const made = { told: (m) => run('rule', { kind: 'rule', news: news(m) }), passed: (m) => run('rule', { kind: 'rule', news: { passing: news(m) } }), judged: (m) => run('rule', { kind: 'rule', news: { unjudged: news(m) } }), asked: (m) => run('message', { text: 'secret words', files: ['secret words'] }, w.to(m)) };
  for (const [what, make] of Object.entries(made)) {
    const quiet = await make();
    assert.deepEqual([quiet.status, quiet.over], ['cancelled', true], what);
    assert.doesNotMatch(JSON.stringify(quiet.event), /secret/, what);
    const heard = await make({ channelId: 'c8' });
    assert.deepEqual([heard.status, heard.over], ['queued', false], what);
    assert.match(JSON.stringify(heard.event), /secret/, what);
  }
  assert.equal((await run('message', { text: 'hi' }, null)).status, 'queued', 'one without a place');
});

test('somebody else\'s message and a look at the talk are dropped there, and only there', async () => {
  const w = await world();
  const guest = (to) => one("INSERT INTO guest_messages (user_id, bot_id, gen, guests_rev, dedupe_key, guest, reply_to, text) VALUES ($1, $2, 1, 1, $3, 'g1', $4, 'secret words') RETURNING status, text", [w.user, w.a, randomUUID(), JSON.stringify(to)]);
  const join = (to) => one("INSERT INTO join_looks (user_id, bot_id, gen, joins_rev, place, reply_to, due_at) VALUES ($1, $2, 1, 1, $3, $4, now()) RETURNING status", [w.user, w.a, randomUUID(), JSON.stringify(to)]);
  const dropped = await guest(w.to());
  assert.equal(dropped.status, 'dropped');
  assert.doesNotMatch(dropped.text, /secret/);
  assert.equal((await guest(w.to({ channelId: 'c8' }))).text, 'secret words');
  assert.deepEqual([(await join(w.to())).status, (await join(w.to({ channelId: 'c8' }))).status], ['dropped', 'queued']);
});

test('silent in new channels: everywhere but in those it knows, never in a direct message, and only that bot and that service', async () => {
  const w = await world();
  const web = asService(db, 'web');
  await web.query("INSERT INTO quiet_new (bot_id, surface, known) VALUES ($1, 'discord', '{c8,c9}'), ($1, 'slack', '{C8}')", [w.a]);
  for (const service of ['gateway', 'web', 'worker']) {
    const quiet = async (more) => (await asService(db, service).query('SELECT quiet_there($1) AS q', [JSON.stringify(w.to(more))])).rows[0].q;
    for (const [more, is, why] of [
      [{ channelId: 'c7' }, true, 'a new one'], [{ channelId: 'c7', private: false }, true, 'a new one, said to be no direct message'], [{ channelId: 'c7', private: 'true' }, true, 'nor is that one'],
      [{ channelId: 'c7', threadId: undefined }, true, 'a new one, and no thread is told'], [{ channelId: 'c8' }, false, 'one it knows'], [{}, true, 'one it knows and is silent in'],
      [{ channelId: 'd1', threadId: 'd1' }, false, 'a direct message'], [{ channelId: 'd1', private: true }, false, 'a direct message'], [{ channelId: undefined }, false, 'no channel'], [{ channelId: 'c7', botId: w.b }, false, 'another bot'],
      [{ surface: 'slack', channelId: 'C7' }, true, 'a new one in Slack'], [{ surface: 'slack', channelId: 'C7', threadId: 'C7' }, true, 'what only tells a direct message in Discord'],
      [{ surface: 'slack', channelId: 'C8' }, false, 'one it knows in Slack'], [{ surface: 'slack', channelId: 'D7' }, false, 'a direct message in Slack'], [{ surface: 'web', channelId: 'c7' }, false, 'the page']]) assert.equal(await quiet(more), is, `${service}: ${why}`);
  }
  for (const service of ['gateway', 'worker']) await assert.rejects(asService(db, service).query('SELECT known FROM quiet_new'), /permission denied/);
  for (const sql of ["UPDATE quiet_new SET known = '{c7}'", 'DELETE FROM quiet_new']) await assert.rejects(asService(db, 'worker').query(sql), /permission denied/);
  const run = await one("INSERT INTO runs (user_id, bot_id, trigger_kind, event, reply_to) VALUES ($1, $2, 'message', '{\"text\":\"secret words\"}', $3) RETURNING status, event", [w.user, w.a, JSON.stringify(w.to({ channelId: 'c7' }))]);
  assert.deepEqual([run.status, run.event], ['cancelled', {}], 'what is let in there all the same is over at once');
  await web.query("UPDATE quiet_new SET known = known || 'c7'::text WHERE bot_id = $1 AND surface = 'discord'", [w.a]);
  assert.equal((await one('SELECT quiet_there($1) AS q', [JSON.stringify(w.to({ channelId: 'c7' }))])).q, false);
  await asService(db, 'worker').query('UPDATE bots SET deleted_at = now() WHERE id = $1', [w.a]);
  assert.equal((await one('SELECT count(*)::int AS n FROM quiet_new WHERE bot_id = $1', [w.a])).n, 0, 'a deleted bot is forgotten there too');
});
