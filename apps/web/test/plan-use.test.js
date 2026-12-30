// What uses the Claude plan: kept with the worker's own login, asked for with the web server's, on a real database.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { keepUse, migrateUp, planUseSql, tokensOf, weightOf } from '@archie/db';
import { planUse } from '../src/api/plan-use.js';
import { asService, openTestDb } from '../../../packages/db/test/helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());

const one = async (sql, params) => (await db.query(sql, params)).rows[0]?.id;
const newUser = () => one('INSERT INTO users DEFAULT VALUES RETURNING id::text');
const newBot = (user, name) => one('INSERT INTO bots (user_id, name, job) VALUES ($1, $2, $3) RETURNING id::text', [user, name, 'x']);
const newRun = (user, bot, kind = 'message', trigger = null) => one("INSERT INTO runs (user_id, bot_id, trigger_id, trigger_kind, status) VALUES ($1, $2, $3, $4, 'succeeded') RETURNING id::text", [user, bot, trigger, kind]);
const look = async (user, claim = async () => {}) => planUse['POST /api/plan-use']({ id: user }, {}, { db: await asService(db, 'web'), claim });
const words = (n) => ({ inputTokens: n });

test('a kind of token counts by what it takes, and the migration is built from its text', () => {
  const usage = { inputTokens: 10, outputTokens: 10, cacheReadTokens: 1000, cacheCreationTokens: 10, costUsd: 9 };
  assert.deepEqual([tokensOf(usage), weightOf(usage), tokensOf(null), weightOf({ inputTokens: -5, outputTokens: 'x' })], [1030, 130, 0, 0]);
  assert.equal(readFileSync(new URL('../../../packages/db/migrations/0063_plan_use.up.sql', import.meta.url), 'utf8'), planUseSql());
});

test('by bot, and within it by what it was for, the most first; nobody else’s, and nothing older', async () => {
  const [user, other] = [await newUser(), await newUser()];
  const [owl, fox, gone] = [await newBot(user, 'owl'), await newBot(user, 'fox'), await newBot(user, 'gone')];
  const keep = keepUse(await asService(db, 'worker'));
  const trigger = await one(`INSERT INTO triggers (bot_id, kind, spec) VALUES ($1, 'schedule', '{"prompt":"tell me the news"}') RETURNING id::text`, [owl]);
  assert.deepEqual(await look(user), { days: 7, since: null, bots: [] });
  const asked = await newRun(user, owl);
  for (const id of [asked, asked]) await keep({ userId: user, botId: owl, id, usage: words(5) }); // two parts of one answer
  for (let i = 0; i < 3; i++) await keep({ userId: user, botId: owl, id: await newRun(user, owl, 'schedule', trigger), usage: words(20) });
  await keep({ userId: user, botId: owl, id: await newRun(user, owl, 'task'), usage: words(4) }); // its plan is gone
  await keep({ userId: user, botId: owl, id: trigger, usedFor: 'guest', usage: words(6) });
  await keep({ userId: user, botId: fox, id: trigger, usedFor: 'check_in', usage: words(15) });
  await keep({ userId: user, botId: gone, id: await newRun(user, gone), usage: words(5) });
  await db.query('UPDATE bots SET deleted_at = now() WHERE id = $1', [gone]);
  await keep({ userId: user, botId: await newBot(other, 'theirs'), id: trigger, usedFor: 'join', usage: words(50) }); // not this person's bot
  await keep({ userId: user, botId: owl, id: trigger, usedFor: 'join', usage: null }); // nothing came back
  await db.query("INSERT INTO usage_events (user_id, bot_id, kind, quantity) VALUES ($1, $2, 'model_tokens', 999)", [user, owl]); // from before it was weighed
  const got = await look(user);
  assert.ok(got.since instanceof Date);
  assert.deepEqual(got.bots, [
    { bot: owl, share: 0.8, for: [
      { kind: 'schedule', plan: trigger, text: 'tell me the news', times: 3, share: 0.6 }, { kind: 'message', times: 1, share: 0.1 }, { kind: 'guest', times: 1, share: 0.06 }, { kind: 'task', times: 1, share: 0.04 }] },
    { bot: fox, share: 0.15, for: [{ kind: 'check_in', times: 1, share: 0.15 }] },
    { bot: null, share: 0.05, for: [] },
  ]);
  assert.deepEqual((await look(other)).bots, []);
  await db.query("UPDATE usage_events SET recorded_at = now() - interval '8 days' WHERE user_id = $1 AND weight IS NOT NULL AND used_for IS DISTINCT FROM 'check_in'", [user]);
  const later = await look(user);
  assert.deepEqual([later.since, later.bots.map((b) => [b.bot, b.share])], [null, [[fox, 1]]], 'a full week is counted by now');
});

test('not for a session that ended meanwhile', async () => {
  const ended = new Error('ended');
  await assert.rejects(look(await newUser(), async () => { throw ended; }), ended);
});
