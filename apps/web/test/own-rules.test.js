// Making a rule on a bot's page: what is saved, who may, and that it goes off as one from the chat does.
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

test('the page makes one with a session of its own, from its own address only, and is told what is wrong with a text', async (t) => {
  const w = await start(t);
  const origin = 'https://archie.example';
  const serve = async (ownRules) => {
    const server = createWeb({ db, origin, oauth: {}, onboarding: {}, allowed: () => true, ownRules });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise((resolve) => { server.close(resolve); }));
    return async (body, session, from = origin) => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/rules/create`, { method: 'POST', headers: { origin: from, 'content-type': 'application/json', ...(session ? { cookie: `__Host-archie_session=${session}` } : {}) }, body: JSON.stringify(body) });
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
  assert.deepEqual(await (await serve(null))(rule, mine), [409, { error: 'not_configured' }]);
});
