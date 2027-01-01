// Making and changing a rule on a bot's page: what is saved, who may, and that it goes off as one from the chat does.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { migrateUp } from '@archie/db';
import { ruleSpec } from '@archie/triggers';
import { asService, openTestDb } from '../../../packages/db/test/helpers.js';
import { findSession, openSession } from '../src/access.js';
import { createOwnRules } from '../src/own-rules.js';
import { createWeb } from '../src/server.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());

let n = 0;
/** Sam with two bots, scout with its own apps, and Kim with one. */
async function start(t, { passes = true, slack = true, discord = true } = {}) {
  const one = async (sql, args) => (await db.query(sql, args)).rows[0].id;
  const person = async () => {
    const id = await one('INSERT INTO users DEFAULT VALUES RETURNING id');
    await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'slack', 'T1', $2)", [id, `U${id}`]);
    return id;
  };
  const bot = (user, name, home = { surface: 'slack', workspaceId: 'T1', externalUserId: 'U7' }) => one("INSERT INTO bots (user_id, name, ready_at, home_channel) VALUES ($1, $2, now(), $3) RETURNING id", [user, name, home && JSON.stringify(home)]);
  const [sam, kim] = [await person(), await person()];
  const w = { sam, kim, scout: await bot(sam, 'scout'), ledger: await bot(sam, 'ledger'), theirs: await bot(kim, 'kims'), addBot: bot };
  n += 1;
  if (slack) await db.query("INSERT INTO bot_slack_apps (bot_id, user_id, app_id, team_id, bot_user_id, app_name, version, channels) VALUES ($1, $2, $3, $4, $5, 'App', 7, true)", [w.scout, sam, `A${n}`, `T${n}`, `UB${n}`]);
  if (discord) await db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version) VALUES ($1, $2, $3, $4, 'App', 8)", [w.scout, sam, `${n}000`, `${n}001`]);
  const rules = createOwnRules({ db: asService(db, 'web'), passes });
  w.make = (more, o, user = sam) => rules.make(user, { botId: w.scout, on: 'mention', who: 'anyone', words: ['refund'], do: 'message', ...more }, o);
  w.change = (id, more, o, user = sam) => rules.change(user, { id, enabled: true, botId: w.scout, on: 'mention', who: 'anyone', words: ['refund'], do: 'message', ...more }, o);
  w.fire = async (id, key) => (await asService(db, 'gateway').query("SELECT rule_fire($1, 'slack', 7, $2, $3, 'a refund please', false) AS came", [id, key, JSON.stringify({ surface: 'slack', botId: w.scout, gen: 7 })])).rows[0].came;
  w.rows = async (bot = w.scout) => (await db.query("SELECT id, spec, enabled, next_run_at FROM triggers WHERE bot_id = $1 AND kind = 'rule' ORDER BY created_at, id", [bot])).rows;
  w.no = (code, more, o, user) => assert.rejects(w.make(more, o, user), { code }, JSON.stringify(more));
  return w;
}

test('what was chosen is what is saved, as the same rule from the chat would be', async (t) => {
  const w = await start(t);
  await db.query('UPDATE bots SET hands_off = true WHERE id = $1', [w.scout]);
  await db.query("UPDATE bots SET display_name = 'The Ledger' WHERE id = $1", [w.ledger]);
  const asked = [
    { who: 'others', words: [' Refund ', 'refund', 'price'] }, { on: 'channel', app: 'slack', words: [], about: 'late parcels' }, { on: 'channel', app: 'discord', do: 'remind', later: 'monday' },
    { do: 'reply', reply: 'Write to Ana.' },
  ];
  for (const more of asked) {
    const id = await w.make(more);
    const row = (await w.rows()).find((r) => r.id === id);
    assert.deepEqual([row.spec, row.enabled, row.next_run_at], [ruleSpec({ on: 'mention', who: 'anyone', words: ['refund'], do: 'message', ...more }), true, null]);
  }
  // The name of the other bot is the one in the database, whatever else is sent.
  const id = await w.make({ do: 'pass', pass: w.ledger, job: 'add it up', bot: { id: w.theirs, name: 'x' }, extra: 1 });
  assert.deepEqual((await w.rows()).find((r) => r.id === id).spec, { on: 'mention-pass', who: 'anyone', words: ['refund'], do: 'pass', bot: { id: w.ledger, name: 'The Ledger' }, job: 'add it up' });
});

test('it goes off for the next message that fits, once for each', async (t) => {
  const w = await start(t);
  const id = await w.make();
  const fire = async (key) => (await asService(db, 'gateway').query("SELECT rule_fire($1, 'slack', 7, $2, $3, 'a refund please', false) AS came", [id, key, JSON.stringify({ surface: 'slack', botId: w.scout, gen: 7 })])).rows[0].came;
  assert.deepEqual([await fire('slack:C1:1'), await fire('slack:C1:1'), await fire('slack:C1:2')], ['sent', 'seen', 'sent']);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM runs WHERE trigger_id = $1', [id])).rows[0].n, 2);
});

test('only for a bot of one’s own that is there, and only while still signed in', async (t) => {
  const w = await start(t);
  await w.no('no_such_bot', {}, {}, w.kim);
  for (const botId of [w.theirs, 'x', undefined, null, [w.scout]]) await w.no('no_such_bot', { botId });
  const claim = async () => { throw Object.assign(new Error('over'), { code: 'signed_out' }); };
  await w.no('signed_out', {}, { claim });
  await db.query('UPDATE bots SET home_channel = NULL WHERE id = $1', [w.scout]);
  await w.no('no_home');
  await db.query('UPDATE bots SET deleted_at = now() WHERE id = $1', [w.scout]);
  await w.no('no_such_bot');
  assert.deepEqual([...await w.rows(), ...await w.rows(w.theirs)], []);
});

test('it needs an app of its own that hears those channels', async (t) => {
  const none = await start(t, { slack: false, discord: false });
  await none.no('rule_app');
  const slack = await start(t, { discord: false });
  await slack.no('rule_discord', { on: 'channel', app: 'discord' });
  await slack.make({ on: 'channel', app: 'slack' });
  await db.query('UPDATE bot_slack_apps SET channels = false WHERE bot_id = $1', [slack.scout]);
  await slack.no('rule_app', { words: ['other'] });
  const discord = await start(t, { slack: false });
  await discord.no('rule_slack', { on: 'channel', app: 'slack' });
  await discord.make({});
});

test('passing on needs its switch, a place for the answer and a bot of one’s own, and never turns the switch on', async (t) => {
  const w = await start(t);
  const pass = (to, more) => ({ do: 'pass', pass: to, ...more });
  await w.no('pass_off', pass(w.ledger));
  assert.equal((await db.query('SELECT hands_off FROM bots WHERE id = $1', [w.scout])).rows[0].hands_off, false);
  await db.query('UPDATE bots SET hands_off = true WHERE id = $1', [w.scout]);
  for (const to of [w.theirs, w.scout, 'x', null]) await w.no('pass_which', pass(to));
  await w.no('bad_request', { do: 'pass' });
  await w.no('bad_request', { pass: w.ledger });
  const open = await w.addBot(w.sam, 'open', { surface: 'slack', workspaceId: 'T1', channelId: 'C1' });
  await w.no('pass_home', pass(open));
  await db.query('UPDATE bots SET deleted_at = now() WHERE id = $1', [w.ledger]);
  await w.no('pass_which', pass(w.ledger));
  const closed = await start(t, { passes: false });
  await db.query('UPDATE bots SET hands_off = true WHERE id = $1', [closed.scout]);
  await closed.no('pass_not_here', pass(closed.ledger));
  assert.deepEqual([...await w.rows(), ...await closed.rows()], []);
});

test('ten for a bot, also when two are made at once, and none twice', async (t) => {
  const w = await start(t);
  for (let i = 0; i < 9; i += 1) await w.make({ words: [`word${i}`] });
  await w.no('same_rule', { words: ['word3'] });
  const two = await Promise.allSettled(['a', 'b'].map((word) => w.make({ words: [word] })));
  assert.deepEqual(two.map((r) => r.reason?.code ?? r.status).sort(), ['fulfilled', 'too_many_rules']);
  assert.equal((await w.rows()).length, 10);
});

test('one that does the same is not made twice: whatever the order and capitals of its words, what the other bot was called, and where it was made', async (t) => {
  const w = await start(t);
  await db.query('UPDATE bots SET hands_off = true WHERE id = $1', [w.scout]);
  // As the card in the chat saves one (asked_changes): the words as they were said there.
  const chat = (spec) => db.query("INSERT INTO triggers (bot_id, kind, spec) VALUES ($1, 'rule', $2)", [w.scout, JSON.stringify(ruleSpec({ on: 'mention', who: 'anyone', do: 'message', ...spec }))]);
  await chat({ words: ['Refund', 'late parcel'] });
  for (const words of [['Refund', 'late parcel'], ['late parcel', 'Refund'], ['LATE  PARCEL', 'refund', 'Late parcel']]) await w.no('same_rule', { words });
  await chat({ words: ['bill'], do: 'pass', bot: { id: w.ledger, name: 'ledger' } });
  await db.query("UPDATE bots SET display_name = 'Books' WHERE id = $1", [w.ledger]);
  await w.no('same_rule', { words: ['Bill'], do: 'pass', pass: w.ledger });
  // What does something else is another rule.
  const third = await w.addBot(w.sam, 'third');
  for (const more of [{ words: ['refund'] }, { words: ['refund', 'late parcel'], who: 'others' }, { words: ['refund', 'late parcel'], about: 'money' }, { words: ['refund', 'late parcel'], on: 'channel', app: 'slack' },
    { words: ['bill'], do: 'pass', pass: w.ledger, job: 'add it up' }, { words: ['bill'], do: 'pass', pass: third }]) await w.make(more);
  assert.equal((await w.rows()).length, 8);
});

test('a session that ran out while this waited saves nothing', async (t) => {
  const w = await start(t);
  await w.no('signed_out', {}, { claim: async () => ({ expiresAt: Date.now() - 1000 }) });
  assert.deepEqual(await w.rows(), []);
  await w.make({}, { claim: async () => ({ expiresAt: Date.now() + 60_000 }) });
});

test('a change puts a new one in its place: as far up the list, on or off as it was, and the old one never goes off again', async (t) => {
  const w = await start(t);
  const [a, b] = [await w.make({ words: ['a'] }), await w.make({ words: ['b'] })];
  const a2 = await w.change(a, { words: ['a'], do: 'reply', reply: 'Hello.' });
  assert.notEqual(a2, a);
  let rows = await w.rows();
  assert.deepEqual(rows.map((r) => [r.id, r.spec.do, r.enabled]), [[a2, 'reply', true], [b, 'message', true]]);
  assert.deepEqual(rows[0].spec, ruleSpec({ on: 'mention', who: 'anyone', words: ['a'], do: 'reply', reply: 'Hello.' }));
  assert.deepEqual([await w.fire(a, 'slack:C1:1'), await w.fire(a2, 'slack:C1:1')], ['off', 'sent']);
  await db.query('UPDATE triggers SET enabled = false WHERE id = $1', [b]);
  const b2 = await w.change(b, { enabled: false, words: ['c'] });
  rows = await w.rows();
  assert.deepEqual(rows.map((r) => [r.id, r.enabled]), [[a2, true], [b2, false]]);
  // The same again changes nothing, its id neither.
  assert.equal(await w.change(b2, { enabled: false, words: ['c'] }), b2);
  assert.deepEqual(await w.rows(), rows);
});

test('a changed rule stays off in the channels it was off in', async (t) => {
  const w = await start(t);
  const id = await w.make();
  await asService(db, 'web').query("INSERT INTO rule_skips (rule_id, bot_id, surface, channel_id, name) VALUES ($1, $2, 'slack', 'C1', 'general')", [id, w.scout]);
  const last = await w.change(await w.change(id, { words: ['a'] }), { words: ['b'] });
  assert.deepEqual((await db.query('SELECT rule_id, channel_id FROM rule_skips WHERE bot_id = $1', [w.scout])).rows, [{ rule_id: id, channel_id: 'C1' }]);
  const fire = async (channelId, key) => (await asService(db, 'gateway').query("SELECT rule_fire($1, 'slack', 7, $2, $3, 'b', false) AS came", [last, key, JSON.stringify({ surface: 'slack', botId: w.scout, gen: 7, channelId })])).rows[0].came;
  assert.deepEqual([await fire('C1', '1'), await fire('C2', '2')], ['off', 'sent']);
});

test('one that was turned on or off meanwhile isn’t changed: its owner was told otherwise', async (t) => {
  const w = await start(t);
  const id = await w.make();
  const before = await w.rows();
  const reply = { do: 'reply', reply: 'Hello.' };
  await assert.rejects(w.change(id, { ...reply, enabled: false }), { code: 'rule_turned' });
  for (const enabled of [undefined, null, 'true', 1]) await assert.rejects(w.change(id, { ...reply, enabled }), { code: 'bad_request' });
  assert.deepEqual(await w.rows(), before);
  await db.query('UPDATE triggers SET enabled = false WHERE id = $1', [id]);
  await assert.rejects(w.change(id, reply), { code: 'rule_turned' });
  await assert.rejects(w.change(id, {}), { code: 'rule_turned' }, 'also when nothing else would change');
  await w.change(id, { ...reply, enabled: false });
  assert.deepEqual((await w.rows()).map((r) => [r.spec.do, r.enabled]), [['reply', false]]);
});

test('what the old rule has done counts for the one in its place: no message twice, and the same 20 an hour', async (t) => {
  const w = await start(t);
  let id = await w.make();
  assert.equal(await w.fire(id, 'slack:C1:0'), 'sent');
  for (const more of [{ do: 'reply', reply: 'Hello.' }, {}]) { // changed, and put back
    id = await w.change(id, more);
    assert.equal(await w.fire(id, 'slack:C1:0'), 'seen', 'Slack sent it again');
  }
  const came = [];
  for (let i = 1; i <= 20; i += 1) {
    if (i === 10) id = await w.change(id, { words: ['invoice'] });
    came.push(await w.fire(id, `slack:C1:${i}`));
  }
  assert.deepEqual(came, [...Array(19).fill('sent'), 'held']);
  // Another one has its own.
  assert.equal(await w.fire(await w.make({ words: ['else'] }), 'slack:C1:0'), 'sent');
});

test('a rule that was at its limit before the upgrade is still at it once changed, and put back', async (t) => {
  const w = await start(t);
  let id = await w.make();
  for (let i = 0; i < 20; i += 1) await w.fire(id, `slack:C1:${i}`);
  // As the version before made them: some done, some still waiting.
  await db.query("UPDATE runs SET event = event - 'first' WHERE bot_id = $1", [w.scout]);
  await db.query("UPDATE runs SET status = 'succeeded', finished_at = now() WHERE id IN (SELECT id FROM runs WHERE bot_id = $1 LIMIT 12)", [w.scout]);
  for (const words of [['invoice'], ['refund']]) {
    id = await w.change(id, { words });
    assert.equal(await w.fire(id, `slack:C1:new ${words}`), 'held');
  }
});

test('what still waits by the old rule is called off, as when it is deleted', async (t) => {
  const w = await start(t);
  const id = await w.make();
  await w.fire(id, 'slack:C1:1');
  const run = async () => (await db.query("SELECT status, event->'news' AS news FROM runs WHERE bot_id = $1", [w.scout])).rows;
  assert.equal((await run())[0].status, 'queued');
  await w.change(id, { words: ['invoice'] });
  assert.equal((await run())[0].status, 'cancelled');
  assert.ok(!(await run())[0].news?.text, 'and what was written is gone');
});

test('a change that can’t be saved leaves the old one as it is', async (t) => {
  const w = await start(t, { discord: false });
  const [a, b] = [await w.make({ words: ['a'] }), await w.make({ words: ['b'] })];
  const before = await w.rows();
  const no = (code, id, more, o, user) => assert.rejects(w.change(id, more, o, user), { code }, code);
  await no('same_rule', a, { words: ['B'] });
  await no('rule_discord', a, { on: 'channel', app: 'discord' });
  await no('pass_off', a, { do: 'pass', pass: w.ledger });
  await no('no_such_bot', a, {}, {}, w.kim);
  await no('signed_out', a, {}, { claim: async () => ({ expiresAt: Date.now() - 1000 }) });
  await assert.rejects(w.change(a, { words: ['<b>'] }), /plain letters/);
  // Another bot's rule, one of another kind, one that is gone, and nothing that is one.
  const { rows: [other] } = await db.query("INSERT INTO triggers (bot_id, kind, spec) SELECT $1, 'rule', spec FROM triggers WHERE id = $2 RETURNING id", [w.ledger, a]);
  const { rows: [plan] } = await db.query("INSERT INTO triggers (bot_id, kind, spec) VALUES ($1, 'task', '{\"prompt\":\"x\"}') RETURNING id", [w.scout]);
  for (const id of [other.id, plan.id, w.scout, 'x', undefined, null, [a]]) await no('rule_gone', id, {});
  assert.deepEqual(await w.rows(), before);
  const a2 = await w.change(a, { words: ['c'] });
  await no('rule_gone', a, { words: ['d'] });
  assert.deepEqual((await w.rows()).map((r) => r.id), [a2, b]);
  // Making one never takes another's place, whatever is sent.
  await w.make({ id: a2, words: ['e'] });
  assert.equal((await w.rows()).length, 3);
});

test('the last of ten can be changed, and of two changes at once one is saved', async (t) => {
  const w = await start(t);
  const ids = [];
  for (let i = 0; i < 10; i += 1) ids.push(await w.make({ words: [`word${i}`] }));
  ids[9] = await w.change(ids[9], { words: ['other'] });
  const two = await Promise.allSettled(['x', 'y'].map((word) => w.change(ids[9], { words: [word] })));
  assert.deepEqual(two.map((r) => r.reason?.code ?? r.status).sort(), ['fulfilled', 'rule_gone']);
  assert.equal((await w.rows()).length, 10);
});

const several = { skip: !process.env.TEST_DATABASE_URL && 'needs several connections (TEST_DATABASE_URL)' };
/** Another program's transaction: does what it is given, and stays open until it is told to end. */
async function other(run) {
  let end;
  const open = new Promise((ok) => { end = ok; });
  let began;
  const ready = new Promise((ok) => { began = ok; });
  const over = db.transaction(async (tx) => { await run(tx); began(tx); await open; });
  over.catch(() => {});
  return { tx: await Promise.race([ready, over]), end: () => { end(); return over; } };
}
/** Until this many wait for a lock of somebody else's. */
async function waiting(n = 1) {
  for (let i = 0; i < 200; i += 1) {
    if ((await db.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0')).rows[0].n >= n) return;
    await new Promise((ok) => { setTimeout(ok, 20); });
  }
  assert.fail('nobody waits');
}

test('unlinking a chat account at the same moment: one after the other, never both stuck', several, async (t) => {
  const w = await start(t);
  // As account_disconnect takes them: the list alone, and then the owner.
  const unlink = await other((tx) => tx.query("SELECT pg_advisory_xact_lock('people_policy'::regclass::oid::bigint)"));
  const made = w.make({}, { claim: (tx) => tx.query("SELECT pg_advisory_xact_lock_shared('people_policy'::regclass::oid::bigint)").then(() => undefined) });
  made.catch(() => {});
  await waiting();
  await unlink.tx.query('SELECT 1 FROM users WHERE id = $1 FOR SHARE', [w.sam]);
  await unlink.end();
  await made;
  assert.equal((await w.rows()).length, 1);
});

test('a real session that runs out while this waits for the bot saves nothing', several, async (t) => {
  const w = await start(t);
  const id = await openSession(db, w.sam);
  const hold = await other((tx) => tx.query('SELECT 1 FROM bots WHERE id = $1 FOR UPDATE', [w.scout]));
  await db.query("UPDATE web_sessions SET expires_at = clock_timestamp() + interval '1500 milliseconds' WHERE user_id = $1", [w.sam]);
  let good;
  const made = w.make({}, { claim: async (tx) => { good = await findSession(tx, id, { hold: true }); return good; } });
  made.catch(() => {});
  await waiting();
  assert.ok(good, 'it was still good when this began');
  await new Promise((ok) => { setTimeout(ok, Math.max(0, good.expiresAt - Date.now()) + 200); });
  await hold.end();
  await assert.rejects(made, { code: 'signed_out' });
  assert.deepEqual(await w.rows(), []);
});

test('Channels turned off at the same moment: before this, and there is no rule, or after all of it', several, async (t) => {
  const w = await start(t, { discord: false });
  const off = 'SELECT slack_app_channels($1, $2, 7, false)';
  const first = await other((tx) => tx.query(off, [w.sam, w.scout]));
  const late = w.make();
  late.catch(() => {});
  await waiting();
  await first.end();
  await assert.rejects(late, { code: 'rule_app' });
  assert.deepEqual(await w.rows(), []);
  await db.query('SELECT slack_app_channels($1, $2, 7, true)', [w.sam, w.scout]);
  // The save waits for the bot, with the app in hand: the switch waits for the save.
  const hold = await other((tx) => tx.query('SELECT 1 FROM bots WHERE id = $1 FOR UPDATE', [w.scout]));
  const made = w.make();
  made.catch(() => {});
  await waiting();
  const order = [];
  const turned = db.transaction((tx) => tx.query(off, [w.sam, w.scout])).then(() => order.push('off'));
  await waiting(2);
  assert.deepEqual(order, []);
  await hold.end();
  await Promise.all([made.then(() => order.push('made')), turned]);
  assert.deepEqual(order.sort(), ['made', 'off']);
  assert.equal((await w.rows()).length, 1);
});

test('a message that comes as a rule is changed goes by the old one or the new one, never both', several, async (t) => {
  const w = await start(t);
  const id = await w.make();
  // The change is made but not over: the message waits for it, and then the old one is no more.
  let go;
  const held = new Promise((ok) => { go = ok; });
  let there;
  const reached = new Promise((ok) => { there = ok; });
  const slow = { query: (...a) => db.query(...a), transaction: (fn) => db.transaction(async (tx) => { const out = await fn(tx); there(); await held; return out; }) };
  const changed = createOwnRules({ db: slow }).change(w.sam, { id, enabled: true, botId: w.scout, on: 'mention', who: 'anyone', words: ['please'], do: 'message' });
  await reached;
  const fired = w.fire(id, 'slack:C1:1');
  await waiting();
  go();
  const id2 = await changed;
  assert.deepEqual([await fired, await w.fire(id2, 'slack:C1:1')], ['off', 'sent']);
  // The message first: the change waits for it, and calls it off while nobody has taken it up.
  const first = await other((tx) => tx.query("SELECT rule_fire($1, 'slack', 7, 'slack:C1:2', $2, 'please', false)", [id2, JSON.stringify({ surface: 'slack', botId: w.scout, gen: 7 })]));
  const next = w.change(id2, { words: ['later'] });
  next.catch(() => {});
  await waiting();
  await first.end();
  await next;
  assert.equal((await db.query("SELECT count(*)::int AS n FROM runs WHERE bot_id = $1 AND status = 'queued'", [w.scout])).rows[0].n, 0);
});

test('the page makes one with a session of its own, from its own address only, and is told what is wrong with a text', async (t) => {
  const w = await start(t);
  const origin = 'https://archie.example';
  const serve = async (ownRules) => {
    const server = createWeb({ db, origin, oauth: {}, onboarding: {}, allowed: () => true, ownRules });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise((resolve) => { server.close(resolve); }));
    return async (body, session, from = origin, what = 'create') => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/rules/${what}`, { method: 'POST', headers: { origin: from, 'content-type': 'application/json', ...(session ? { cookie: `__Host-archie_session=${session}` } : {}) }, body: JSON.stringify(body) });
      return [res.status, await res.json()];
    };
  };
  const call = await serve(createOwnRules({ db: asService(db, 'web'), passes: true }));
  const [mine, theirs] = [await openSession(db, w.sam), await openSession(db, w.kim)];
  const rule = { botId: w.scout, on: 'mention', who: 'anyone', words: ['refund'], do: 'message' };
  assert.equal((await call(rule))[0], 401);
  assert.equal((await call(rule, mine, 'https://other.example'))[0], 403);
  assert.deepEqual(await call(rule, theirs), [409, { error: 'no_such_bot' }]);
  for (const [more, says] of [[{ words: ['<b>'] }, /plain letters/], [{ words: 'refund' }, /at most 5/], [{ do: 'reply' }, /Give the reply/], [{ do: 'reply', reply: 'x'.repeat(501) }, /at most 500/], [{ about: 7 }, /what it should be about/], [{ who: 'sam' }, /anyone/],
    [{ do: 'run' }, /can only/], [{ on: 'all' }, /can only start/], [{ on: 'channel' }, /for Slack or for Discord/], [{ do: 'remind', later: 'never' }, /remind you/]]) {
    const [status, { error, message }] = await call({ ...rule, ...more }, mine);
    assert.deepEqual([status, error], [200, 'bad_trigger']);
    assert.match(message, says);
  }
  assert.deepEqual(await w.rows(), []);
  const [status, { ok, id }] = await call(rule, mine);
  assert.deepEqual([status, ok, (await w.rows()).map((r) => r.id)], [200, true, [id]]);
  // And changes it, under the same conditions.
  const change = (more, ...o) => call({ ...rule, id, enabled: true, words: ['invoice'], ...more }, ...o);
  assert.equal((await change({}, undefined, origin, 'change'))[0], 401);
  assert.equal((await change({}, mine, 'https://other.example', 'change'))[0], 403);
  assert.deepEqual(await change({}, theirs, origin, 'change'), [409, { error: 'no_such_bot' }]);
  assert.equal((await change({ words: ['<b>'] }, mine, origin, 'change'))[1].error, 'bad_trigger');
  const [, changed] = await change({}, mine, origin, 'change');
  assert.deepEqual((await w.rows()).map((r) => [r.id, r.spec.words]), [[changed.id, ['invoice']]]);
  assert.deepEqual(await change({}, mine, origin, 'change'), [409, { error: 'rule_gone' }]);
  assert.deepEqual(await (await serve(null))(rule, mine), [409, { error: 'not_configured' }]);
});
