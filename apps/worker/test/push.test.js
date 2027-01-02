// Notifications on phones: what gets one, what it says, where it leads, and that nothing gets two.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { migrateUp } from '@archie/db';
import createPushStep from '../src/steps/push.js';
import { asService, openTestDb } from '../../../packages/db/test/helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());
beforeEach(() => db.query('DELETE FROM users'));
const one = async (sql, params) => (await db.query(sql, params)).rows[0];

let n = 0;
/** Somebody with a bot, whose home is this chat, and this many phones. */
async function person({ home = { surface: 'slack', workspaceId: 'T1', externalUserId: 'U1' }, phones = 1 } = {}) {
  const { id: user } = await one('INSERT INTO users DEFAULT VALUES RETURNING id');
  await db.query('INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, $2, $3, $4)', [user, home.surface, home.workspaceId, `U${++n}`]);
  const { id: bot } = await one("INSERT INTO bots (user_id, name, display_name, home_channel, ready_at) VALUES ($1, 'scout', 'Scout', $2, now()) RETURNING id", [user, JSON.stringify(home)]);
  const at = [];
  for (let i = 0; i < phones; i += 1) {
    const id = `s${++n}`; at.push(`https://push.example/${id}`);
    await db.query("INSERT INTO web_sessions (id_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '1 day')", [id, user]);
    await db.query('INSERT INTO push_devices (session_hash, user_id, endpoint, p256dh, auth) VALUES ($1, $2, $3, $4, $5)', [id, user, at[i], 'p'.repeat(87), 'a'.repeat(22)]);
  }
  const run = async () => (await one("INSERT INTO runs (user_id, bot_id, trigger_kind) VALUES ($1, $2, 'message') RETURNING id", [user, bot])).id;
  const change = async ({ age = '1 minute', left = '1 hour', ref = { channelId: 'D9', messageId: '1' }, surface = 'web', status = 'pending' } = {}) => (await one(`INSERT INTO asked_changes
      (user_id, bot_id, run_id, changes, says, status, created_at, expires_at, card_surface, card_workspace, card_ref) VALUES ($1, $2, $3, '{}', 'a secret plan', $4, now() - $5::interval, now() + $6::interval, $7, 'T1', $8) RETURNING id`,
  [user, bot, await run(), status, age, left, surface, ref && JSON.stringify(ref)])).id;
  const tool = async () => {
    const { id } = await one("INSERT INTO connections (user_id, provider, secret_ref) VALUES ($1, $2, 'x') RETURNING id", [user, `p${++n}`]);
    await db.query(`INSERT INTO tool_approvals (user_id, bot_id, run_id, connection_id, tool, args_json, digest, created_at, expires_at, card_surface, card_workspace, card_ref)
      VALUES ($1, $2, $3, $4, 'delete_all', '{}', 'd', now() - interval '1 minute', now() + interval '1 hour', 'web', '', '{"channelId":"x"}')`, [user, bot, await run(), id]);
  };
  const wrote = (ago, status = 'waiting') => db.query(`INSERT INTO bot_check_ins (user_id, bot_id, enabled, time_zone, quiet_from, quiet_to, status, said_at, claim_id, lease_until)
    VALUES ($1, $2, true, 'UTC', 0, 1, $4, now() - $3::interval, CASE WHEN $4 = 'running' THEN gen_random_uuid() END, CASE WHEN $4 = 'running' THEN now() END)
    ON CONFLICT (bot_id) DO UPDATE SET said_at = excluded.said_at, status = excluded.status, claim_id = excluded.claim_id, lease_until = excluded.lease_until`, [user, bot, ago, status]);
  return { user, bot, at, change, tool, wrote };
}

/** One look of a fresh step, and what it sent. */
async function look({ answer = () => 'sent', allowed = () => true, settle = 100, ...more } = {}) {
  const [sent, logged] = [[], []];
  const chats = { slack: { chatUrl: ({ workspaceId }) => `https://slack.example/${workspaceId}` }, web: { chatUrl: ({ bot }) => `/#chat=${bot}` }, discord: {} };
  // A step says when it began, not when it is through: it is once nothing it asked for is open and nothing new came for a moment.
  const [real, open] = [asService(db, 'worker'), { now: 0, last: Date.now() }];
  const seen = (f) => async (...a) => { open.now += 1; try { return await f(...a); } finally { open.now -= 1; open.last = Date.now(); } };
  const { push = async (device, notice, o) => { sent.push({ to: device.endpoint, notice, ...o }); return answer(device, sent.length); }, ...rest } = more;
  const step = createPushStep({
    db: { ...real, query: seen((...a) => real.query(...a)) }, surfaceOf: async (to) => chats[to.surface], origin: 'https://archie.example', allowed: seen(allowed), againMs: 1,
    log: (event, fields) => logged.push(`${event} ${JSON.stringify(fields)}`),
    push: push && seen(push), ...rest,
  });
  await step.tick();
  for (const end = Date.now() + 20_000; open.now || Date.now() - open.last < settle;) { assert.ok(Date.now() < end, 'the step came to no end'); await sleep(10); }
  return { sent, logged };
}

test('a waiting question goes to every phone of its person once, says whose it is and not what it asks', async () => {
  const p = await person({ phones: 2 });
  await person();
  await p.change();
  const { sent, logged } = await look();
  assert.deepEqual(sent.map((s) => s.to).sort(), [...p.at].sort());
  const ids = (await db.query('SELECT id FROM push_devices WHERE user_id = $1', [p.user])).rows.map((r) => r.id);
  assert.deepEqual(sent.map((s) => s.notice.to).sort(), ids.sort(), 'each with which switching on it is for');
  delete sent[0].notice.to;
  assert.deepEqual(sent[0].notice, { title: 'Scout', body: 'Needs your OK', tag: `ask:${p.bot}`, url: 'https://archie.example/#chat=scout' });
  assert.ok(sent[0].urgent && sent[0].ttl > 3500 && sent[0].ttl <= 3600, 'and no longer than it can be answered');
  assert.deepEqual(logged, []);
  assert.equal((await look()).sent.length, 0, 'also not after the worker starts again');
});

test('what goes by itself after a minute is said as that, and for no longer than it can be stopped', async () => {
  const p = await person();
  await p.tool();
  /** Its card went out so many seconds ago. */
  const out = async (ago) => { await db.query('DELETE FROM push_notices'); await db.query("UPDATE tool_approvals SET alone_id = gen_random_uuid(), shown = '{\"sends\":60000}', card_after = now() + interval '1 minute' - $2 * interval '1 second' WHERE user_id = $1", [p.user, ago]); };
  await out(20);
  const { sent } = await look();
  assert.deepEqual(sent.map((s) => [s.notice.body, s.notice.tag, s.urgent, s.ttl > 30 && s.ttl <= 40]), [['Is about to send something', `ask:${p.bot}`, true, true]]);
  for (const ago of [59, 70]) { await out(ago); assert.deepEqual((await look()).sent, [], `${ago} s: nothing to stop any more`); }
  await out(55); // about 5 s left, and the service is busy until less than 3 are
  const again = await look({ answer: () => { throw Object.assign(new Error('busy'), { name: 'PushBusy' }); }, againMs: 2500, settle: 3000 });
  assert.equal(again.sent.length, 1, 'tried once, and not again when it is over');
});

test('a question from a tool on archie\'s own page opens that bot\'s chat there', async () => {
  const p = await person();
  await p.tool();
  const { sent } = await look();
  assert.deepEqual(sent.map((s) => [s.notice.body, s.notice.url]), [['Needs your OK', 'https://archie.example/#chat=scout']]);
  assert.ok(!JSON.stringify(sent).includes('delete_all'));
});

test('a question that is asked in a chat service first is told there, not here', async () => {
  const p = await person();
  for (const surface of ['slack', 'discord']) await p.change({ surface });
  assert.deepEqual((await look()).sent, []);
});

test('not for a question just asked, answered, old, over or not shown yet', async () => {
  const p = await person();
  for (const o of [{ age: '2 seconds' }, { status: 'done' }, { age: '20 minutes' }, { left: '-1 second' }, { ref: null }]) await p.change(o);
  assert.deepEqual((await look()).sent, []);
});

test('a check-in: once each time the bot wrote, not while it still may turn out unsent', async () => {
  const p = await person({ home: { surface: 'discord', workspaceId: '', externalUserId: '7' } });
  await p.wrote('1 second', 'running');
  assert.deepEqual((await look()).sent, []);
  await p.wrote('5 minutes');
  const { sent } = await look();
  assert.deepEqual(sent.map(({ notice: { to, ...said } }) => { assert.ok(to); return said; }), [{ title: 'Scout', body: 'Wrote to you', tag: `in:${p.bot}`, url: 'https://archie.example/' }]);
  assert.equal((await look()).sent.length, 0);
  await p.wrote('1 second');
  assert.equal((await look()).sent.length, 1, 'the next one is another');
  await p.wrote('1 hour');
  assert.equal((await look()).sent.length, 0);
});

test('nobody who may not use archie any more, or is being deleted, gets one; without a key there are none', async () => {
  const p = await person();
  await p.change();
  assert.equal((await look({ allowed: () => false })).sent.length, 0);
  assert.equal((await look({ push: null })).sent.length, 0);
  await db.query('UPDATE users SET deleting_at = now() WHERE id = $1', [p.user]);
  assert.equal((await look()).sent.length, 0);
  await db.query('UPDATE users SET deleting_at = NULL WHERE id = $1', [p.user]);
  assert.equal((await look()).sent.length, 1, 'and nothing of that used it up');
});

test('a phone that is gone is forgotten; a busy service is tried once more; neither keeps the other phones waiting', async () => {
  const p = await person({ phones: 3 });
  await p.change();
  const { sent, logged } = await look({ answer: (device) => {
    if (device.endpoint === p.at[0]) return 'gone';
    if (device.endpoint === p.at[1]) throw Object.assign(new Error(`no answer from ${device.endpoint}`), { name: 'PushBusy' });
    return 'sent';
  } });
  assert.deepEqual(p.at.map((at) => sent.filter((s) => s.to === at).length), [1, 2, 1]);
  assert.deepEqual((await db.query('SELECT endpoint FROM push_devices ORDER BY 1')).rows.map((r) => r.endpoint), p.at.slice(1).sort());
  assert.deepEqual(logged, ['notification not sent {"error":"PushBusy"}'], 'and the address of a phone is not logged');
});

test('signed out or switched on again while it waited to try once more: nothing goes to that sign-in, and the new one stays', async () => {
  for (const [what, then] of [['signed out', 'DELETE FROM web_sessions WHERE user_id = $1'], ['taken off the list', null], ['being deleted', 'UPDATE users SET deleting_at = now() WHERE id = $1'], ['on again', "UPDATE push_devices SET id = gen_random_uuid() WHERE user_id = $1"]]) {
    const p = await person();
    await p.change();
    let listed = true;
    const tried = [];
    await look({ allowed: () => listed, push: async (device) => {
      tried.push(device.endpoint);
      if (then) await db.query(then, [p.user]); else listed = false;
      throw Object.assign(new Error('busy'), { name: 'PushBusy' });
    } });
    assert.deepEqual(tried, p.at, what);
  }
  const p = await person();
  await p.change();
  await look({ answer: async () => { await db.query('UPDATE push_devices SET id = gen_random_uuid()'); return 'gone'; } });
  assert.equal((await db.query('SELECT 1 FROM push_devices WHERE user_id = $1', [p.user])).rows.length, 1);
});

test('a sign-in with a chat account that may not use archie any more gets none, the person\'s other one does', async () => {
  const p = await person({ phones: 2 });
  await p.change();
  const [{ external_user_id: mine }] = (await db.query('SELECT external_user_id FROM identities WHERE user_id = $1', [p.user])).rows;
  await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'discord', '', '77')", [p.user]);
  await db.query("UPDATE web_sessions SET opened_by = CASE WHEN 'https://push.example/' || id_hash = $2 THEN 'discord:77' ELSE $3 END WHERE user_id = $1", [p.user, p.at[0], `slack:${mine}`]);
  assert.deepEqual((await look({ allowed: ({ surface }) => surface === 'slack' })).sent.map((s) => s.to), [p.at[1]]);
});

test('signed out while the list is asked about them: nothing is sent', async () => {
  const p = await person();
  await p.change();
  const [{ external_user_id: mine }] = (await db.query('SELECT external_user_id FROM identities WHERE user_id = $1', [p.user])).rows;
  await db.query('UPDATE web_sessions SET opened_by = $2 WHERE user_id = $1', [p.user, `slack:${mine}`]);
  let asked = 0;
  const { sent } = await look({ allowed: async () => { asked += 1; if (asked === 3) await db.query('DELETE FROM web_sessions WHERE user_id = $1', [p.user]); return true; } });
  assert.deepEqual([asked, sent], [3, []], 'once to choose, then for the account they signed in with and for them');
});

test('no answer in time may mean that it was taken: it is not sent again', async () => {
  const p = await person();
  await p.change();
  const { sent, logged } = await look({ answer: () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); } });
  assert.deepEqual([sent.length, logged], [1, ['notification not sent {"error":"TimeoutError"}']]);
});
