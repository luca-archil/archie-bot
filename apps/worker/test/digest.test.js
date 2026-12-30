// The morning digest: which answers wait for it, what it looks like, when it goes out, and that nothing is lost or said twice.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { migrateUp } from '@archie/db';
import { digestFor, keepForDigest, waitsForDigest } from '../src/digest.js';
import createDigestStep, { digestMessages } from '../src/steps/digest.js';
import { asService, openTestDb } from '../../../packages/db/test/helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());
beforeEach(() => db.query('DELETE FROM users'));
const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const rows = async (sql, params) => (await asService(db, 'worker').query(sql, params)).rows;

test('an answer waits from midnight to the digest\'s time where its person is, on the days it is sent, and until it was', () => {
  const d = { minute: 510, weekdays: false, sent: null, zone: 'America/New_York' };
  const when = (now, more = {}, started = now) => digestFor({ ...d, ...more }, { now: new Date(now), started: new Date(started) });
  const monday = { day: '2027-01-04', due: new Date('2027-01-04T13:30Z') };
  assert.equal(when('2027-01-04T04:59Z')?.day, undefined, 'one minute before midnight there');
  assert.deepEqual(when('2027-01-04T05:00Z'), monday);
  assert.deepEqual(when('2027-01-04T13:29Z'), monday);
  assert.equal(when('2027-01-04T13:30Z'), null, 'its time');
  assert.deepEqual(when('2027-01-04T13:44Z', {}, '2027-01-04T13:29Z'), monday, 'begun before, and the digest waits for it');
  assert.equal(when('2027-01-04T13:45Z', {}, '2027-01-04T13:29Z'), null, 'but not longer than that');
  assert.equal(when('2027-01-04T06:00Z', { sent: '2027-01-04' }), null, 'sent today already');
  assert.deepEqual(when('2027-01-04T06:00Z', { sent: '2027-01-03' }), monday);
  assert.equal(when('2027-01-03T06:00Z', { weekdays: true }), null, 'a Sunday');
  assert.ok(when('2027-01-04T06:00Z', { weekdays: true }) && when('2027-01-03T06:00Z'));
  // The clock goes forward that night: 8:30 is an hour earlier.
  assert.equal(+when('2027-03-14T06:00Z').due, Date.parse('2027-03-14T12:30Z'));
});

/** Somebody with a digest that is due all day, and bots that are in it. */
async function person({ names = ['scout'], surface = 'slack', zone = 'UTC', on = true, accounts = ['slack'] } = {}) {
  const { id: user } = await one('INSERT INTO users DEFAULT VALUES RETURNING id');
  for (const a of accounts) await db.query('INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, $2, $3, $4)', [user, a, a === 'slack' ? 'T1' : '', `${a}-${user}`]);
  await db.query('INSERT INTO digests (user_id, enabled, minute, surface, time_zone) VALUES ($1, $2, 1439, $3, $4)', [user, on, surface, zone]);
  const bots = {};
  for (const [i, name] of names.entries()) { // each made a second after the one before
    bots[name] = (await one("INSERT INTO bots (user_id, name, display_name, ready_at, created_at) VALUES ($1, $2, initcap($2), now(), now() - interval '1 hour' + $3 * interval '1 second') RETURNING id", [user, name, i])).id;
    await db.query('INSERT INTO digest_bots (bot_id, user_id) VALUES ($1, $2)', [bots[name], user]);
  }
  const run = async (name, { kind = 'schedule', trigger = true, status = 'succeeded', ago = '1 hour' } = {}) => {
    const t = trigger ? (await one("INSERT INTO triggers (bot_id, kind, spec, enabled) VALUES ($1, $2, '{}', false) RETURNING id", [bots[name], kind])).id : null;
    return (await one("INSERT INTO runs (user_id, bot_id, trigger_kind, trigger_id, status, created_at) VALUES ($1, $2, $3, $4, $5, now() - $6::interval) RETURNING *", [user, bots[name], kind, t, status, ago]));
  };
  const keep = async (name, said, { due = '1 second', ago = 0 } = {}) => db.query("INSERT INTO digest_answers (run_id, user_id, bot_id, name, said, day, due_at) VALUES ($1, $2, $3, (SELECT coalesce(display_name, name) FROM bots WHERE id = $3), $4, current_date - $6::int, now() - $5::interval)", [(await run(name)).id, user, bots[name], said, due, ago]);
  const left = async () => (await db.query('SELECT said FROM digest_answers WHERE user_id = $1 ORDER BY created_at', [user])).rows.map((r) => r.said);
  const digest = () => one('SELECT *, sent_on = current_date AS today, lease_until > now() AS later FROM digests WHERE user_id = $1', [user]);
  return { user, bots, run, keep, left, digest };
}
const HOME = { surface: 'slack', workspaceId: 'T1', externalUserId: 'U1' };

test('only what a schedule or a watch of a bot in it brings to a direct message waits', async () => {
  const p = await person({ names: ['scout', 'minutes'] });
  const noon = new Date(new Date().setUTCHours(12, 0, 0, 0));
  const waits = async (run, to = HOME) => !!await waitsForDigest(rows, { ...run, to }, noon);
  assert.ok(await waits(await p.run('scout')));
  assert.ok(await waits(await p.run('minutes', { kind: 'watch' })));
  assert.ok(!await waits(await p.run('scout', { kind: 'task' })), 'a task is for an exact time');
  assert.ok(!await waits(await p.run('scout', { trigger: false })));
  assert.ok(!await waits({ ...await p.run('scout'), reply_to: HOME }), 'somebody is waiting for it');
  assert.ok(!await waits(await p.run('scout'), { ...HOME, channelId: 'C1' }), 'a channel');
  assert.ok(!await waits(await p.run('scout'), { surface: 'web', workspaceId: '', externalUserId: 'U1' }), 'archie\'s own page');
  await db.query('DELETE FROM digest_bots WHERE bot_id = $1', [p.bots.minutes]);
  assert.ok(!await waits(await p.run('minutes')), 'a bot that isn\'t in it');
  await db.query('UPDATE digests SET enabled = false');
  assert.ok(!await waits(await p.run('scout')), 'switched off');
});

const split = (most) => (text) => text.match(new RegExp(`[^]{1,${most}}`, 'g'));
const answer = (bot, said, run = said) => ({ run_id: run, bot_id: bot, name: bot, said });
test('one message with a part for each bot, and more only when it doesn\'t fit', () => {
  const all = [answer('Scout', 'one'), answer('Scout', 'two'), answer('Minutes', 'three')];
  assert.deepEqual(digestMessages(all, split(4000)), [{ from: 0, text: 'Your morning digest, from 2 bots.\n\n**Scout**\none\n\ntwo\n\n**Minutes**\nthree\n\nTo answer one of them, write to that bot itself.', runs: ['one', 'two', 'three'] }]);
  const long = digestMessages([answer('Scout', 'a'.repeat(60)), answer('Scout', 'b'.repeat(60)), answer('Scout', 'c'.repeat(300))], split(100));
  assert.deepEqual(long.map((m) => [m.text.slice(0, 11), m.runs.length]), [['Your mornin', 1], ['**Scout**\nb', 1], ['**Scout**\nc', 1], ['To answer o', 0]]);
});

/** One look of a fresh step, and what it sent. */
async function look({ dm = async () => {}, allowed = () => true, most = 4000, on = ['slack', 'discord'], as = asService(db, 'worker') } = {}) {
  const [sent, logged] = [[], []];
  // The step goes on by itself after tick(). It is done once nothing it asked for is still on its way: it starts the next thing as soon as the last one is there.
  let open = 0;
  const counted = (f) => async (...a) => { open += 1; try { return await f(...a); } finally { open -= 1; } };
  const send = async (to, text, o) => { await o.check(); await o.last({ opening: true }); await o.last(); await dm(text, sent.length); sent.push({ to: to.surface, text }); };
  const surfaces = Object.fromEntries(on.map((name) => [name, { parts: split(most), dm: counted(send) }]));
  await createDigestStep({ db: { query: counted((...a) => as.query(...a)) }, surfaces, allowed: counted(allowed), log: (event, fields) => logged.push(`${event} ${JSON.stringify(fields)}`) }).tick();
  do await sleep(1); while (open);
  return { sent, logged };
}

test('it goes out once, to the chosen service, and what was in it is forgotten', async () => {
  const p = await person({ names: ['scout', 'minutes'], surface: 'discord', accounts: ['slack', 'discord'] });
  const other = await person();
  await p.keep('minutes', 'three notes'); await p.keep('scout', 'two flats');
  await other.keep('scout', 'not yet', { due: '-1 hour' });
  const { sent, logged } = await look();
  assert.deepEqual(sent.map((s) => s.to), ['discord']);
  assert.match(sent[0].text, /^Your morning digest, from 2 bots\.\n\n\*\*Scout\*\*\ntwo flats\n\n\*\*Minutes\*\*\nthree notes\n/);
  assert.deepEqual([await p.left(), await other.left(), logged], [[], ['not yet'], []]);
  assert.ok((await p.digest()).today && !(await p.digest()).claim_id && !(await other.digest()).sent_on);
  assert.equal((await look()).sent.length, 0);
});

test('it waits for a bot that is still working, but not for ever, and not for what was begun later', async () => {
  const p = await person();
  await p.keep('scout', 'early', { due: '1 minute' });
  const { id } = await p.run('scout', { status: 'running', ago: '10 minutes' });
  assert.equal((await look()).sent.length, 0);
  await db.query("UPDATE digest_answers SET due_at = now() - interval '16 minutes'");
  await db.query("UPDATE runs SET created_at = now() - interval '20 minutes' WHERE id = $1", [id]);
  assert.equal((await look()).sent.length, 1);
  await p.keep('scout', 'next', { due: '1 minute' });
  await db.query('UPDATE runs SET created_at = now() WHERE id = $1', [id]);
  assert.equal((await look()).sent.length, 1);
});

test('while all bots are paused it waits, also if that was pressed just before it is sent, and comes when they are turned back on', async () => {
  const p = await person();
  await p.keep('scout', 'two flats');
  const pause = (on) => db.query('UPDATE users SET paused_at = CASE WHEN $2 THEN now() END WHERE id = $1', [p.user, on]);
  await pause(true);
  assert.equal((await look()).sent.length, 0);
  await pause(false);
  assert.equal((await look({ allowed: async () => { await pause(true); return true; } })).sent.length, 0, 'pressed right before');
  assert.deepEqual(await p.left(), ['two flats']);
  await pause(false);
  assert.equal((await look()).sent.length, 1);
});

test('switched off, what waited comes at once', async () => {
  const p = await person();
  await p.keep('scout', 'for later', { due: '-3 hours' });
  assert.equal((await look()).sent.length, 0);
  await db.query('UPDATE digests SET enabled = false');
  assert.equal((await look()).sent.length, 1);
});

const no = () => { throw Object.assign(new Error('no'), { refused: true }); };
const soon = () => db.query('UPDATE digests SET lease_until = NULL');

test('refused, it is tried again later from where it was; without a clear answer it isn\'t sent twice', async () => {
  const p = await person({ names: ['scout', 'minutes'] });
  await p.keep('scout', 'a'.repeat(80)); await p.keep('minutes', 'z'.repeat(80)); // no id in a log has a z
  const first = await look({ most: 130, dm: async (_text, n) => { if (n === 1) no(); } });
  assert.deepEqual([first.sent.length, (await p.left()).length, (await p.digest()).later], [1, 1, true]);
  assert.equal((await look()).sent.length, 0, 'not at once');
  await soon();
  const again = await look();
  assert.equal(again.sent.length, 1);
  assert.ok(again.sent[0].text.includes('zzz') && !again.sent[0].text.includes('aaa'), 'only the rest');
  await p.keep('scout', 'maybe there');
  const unclear = await look({ dm: async () => { throw new Error('timeout'); } });
  assert.deepEqual(await p.left(), []);
  assert.match(unclear.logged.join(), /may not have arrived/);
  assert.ok(!JSON.stringify([first.logged, unclear.logged]).includes('zzz') && !unclear.logged.join().includes('maybe there'), 'and no log says what was in it');
});

const LONG = Array.from({ length: 40 }, (_, i) => `line${String(i).padStart(2, '0')};`).join(''); // three parts of 100
const text = (...looks) => looks.flatMap((l) => l.sent.map((s) => s.text)).join('');
for (const [how, fail, lost] of [['refused', no, false], ['without a clear answer', () => { throw new Error('timeout'); }, true]]) {
  test(`a later part of one long answer ${how}: the rest of it still comes, and nothing twice`, async () => {
    const p = await person();
    await p.keep('scout', LONG);
    const first = await look({ most: 100, dm: async (_t, n) => { if (n === 1 && !fail.done) { fail.done = true; fail(); } } });
    assert.equal(first.sent.length, lost ? 3 : 1);
    await soon();
    const all = text(first, await look({ most: 100 }));
    for (const line of LONG.match(/line\d\d/g)) assert.ok(all.split(line).length <= 2, `${line} twice`);
    assert.equal(all.includes('line39'), true);
    if (!lost) assert.ok(all.includes(LONG), 'all of it');
    assert.deepEqual(await p.left(), []);
  });
}

test('a worker that stops in the middle: another goes on after the part that may be there', async () => {
  const p = await person();
  await p.keep('scout', LONG);
  // Its worker is gone while the second part is on its way: nothing after that is written down.
  let gone = false;
  const real = asService(db, 'worker');
  const dying = { query: async (...a) => { if (gone) throw new Error('gone'); return real.query(...a); } };
  const first = await look({ most: 100, as: dying, dm: async (_t, n) => { if (n === 1) gone = true; } });
  assert.equal(first.sent.length, 2);
  assert.ok((await p.digest()).claim_id && (await p.left()).length === 1);
  assert.equal((await look({ most: 100 })).sent.length, 0, 'not while it may still be at it');
  await soon();
  const second = await look({ most: 100 });
  assert.match(second.logged.join(), /may not have arrived/);
  assert.ok(text(first, second).includes(LONG), 'each part once, in order');
  assert.deepEqual(await p.left(), []);
});

test('an account unlinked, or a bot deleted, after the message was made and before it is sent: it doesn\'t go there, or without it', async () => {
  const p = await person({ names: ['scout', 'minutes'], accounts: ['slack', 'discord'] });
  await p.keep('scout', 'from scout'); await p.keep('minutes', 'from minutes');
  const before = (sql, params) => { let done = false; return async () => { if (!done) { done = true; await db.query(sql, params); } return true; }; };
  // allowed is asked once to choose, then before each request: the change comes in between.
  const late = (change) => { let n = 0; return async () => { n += 1; return n < 2 || change(); }; };
  const gone = await look({ allowed: late(before("DELETE FROM identities WHERE user_id = $1 AND surface = 'slack'", [p.user])) });
  assert.equal(gone.sent.length, 0);
  assert.equal((await p.left()).length, 2);
  const deleted = await look({ allowed: late(before('UPDATE bots SET deleted_at = now() WHERE id = $1', [p.bots.scout])) });
  assert.equal(deleted.sent.length, 0);
  const { sent } = await look();
  assert.deepEqual(sent.map((s) => s.to), ['discord']);
  assert.ok(sent[0].text.includes('from minutes') && !sent[0].text.includes('from scout'));
  await p.keep('minutes', 'one more');
  assert.equal((await look({ allowed: late(before('UPDATE users SET deleting_at = now() WHERE id = $1', [p.user])) })).sent.length, 0, 'an account that is being deleted');
});

test('a bot that gets another name in the middle of a long answer: it goes on where it was', async () => {
  for (const name of ['X', 'A much longer name than before']) {
    const p = await person();
    await p.keep('scout', LONG);
    const first = await look({ most: 100, dm: async (_t, n) => { if (n === 1) no(); } });
    await db.query('UPDATE bots SET display_name = $2 WHERE id = $1', [p.bots.scout, name]);
    await soon();
    assert.equal(text(first, await look({ most: 100 })).split('This was')[0], `**Scout**\n${LONG}`);
    await db.query('DELETE FROM users');
  }
});

test('yesterday\'s answer of a bot that is deleted now doesn\'t hold up today\'s', async () => {
  const p = await person({ names: ['scout', 'minutes'] });
  await p.keep('scout', 'old', { ago: 1 }); await p.keep('minutes', 'new');
  await db.query('UPDATE bots SET deleted_at = now() WHERE id = $1', [p.bots.scout]);
  const { sent } = await look();
  assert.equal(sent.length, 1);
  assert.ok(sent[0].text.includes('new') && !sent[0].text.includes('old'));
  assert.ok((await p.digest()).today);
});

test('what is left of yesterday\'s doesn\'t take today\'s with it', async () => {
  const p = await person();
  await p.keep('scout', 'old', { ago: 1 });
  await p.keep('scout', 'new', { due: '-3 hours' });
  const { sent } = await look();
  assert.equal(sent.length, 1);
  assert.ok(sent[0].text.includes('old') && !sent[0].text.includes('new'));
  assert.deepEqual([await p.left(), (await p.digest()).today], [['new'], false], 'today\'s is still open');
});

test('an answer that finds the digest closed or switched off goes out by itself', async () => {
  const p = await person();
  const noon = new Date(new Date().setUTCHours(12, 0, 0, 0));
  const claim = { id: '00000000-0000-4000-8000-000000000001' };
  const ready = async () => { await db.query("UPDATE runs SET status = 'succeeded'"); const r = await p.run('scout', { status: 'running' }); await db.query("UPDATE runs SET claim_id = $2, lease_until = now() + interval '1 minute' WHERE id = $1", [r.id, claim.id]); return { ...r, to: HOME }; };
  // Between deciding that it waits and putting it in.
  const after = (sql) => async (q, params) => { if (q.includes('INSERT')) await db.query(sql); return rows(q, params); };
  assert.equal(await keepForDigest(after('UPDATE digests SET sent_on = current_date'), await ready(), claim, 'late', noon), false);
  await db.query('UPDATE digests SET sent_on = NULL');
  assert.equal(await keepForDigest(after('UPDATE digests SET enabled = false'), await ready(), claim, 'late', noon), false);
  await db.query('UPDATE digests SET enabled = true');
  assert.equal(await keepForDigest(rows, await ready(), { id: p.user }, 'late', noon), false, 'a run that is somebody else\'s now');
  assert.deepEqual(await p.left(), []);
  assert.equal(await keepForDigest(rows, await ready(), claim, 'in time', noon), true);
  assert.deepEqual(await p.left(), ['in time']);
  assert.equal((await one('SELECT name FROM digest_answers')).name, 'Scout');
});

test('somebody who may not use archie any more, or whose bot is gone, gets nothing', async () => {
  const p = await person();
  await p.keep('scout', 'private');
  assert.equal((await look({ allowed: () => false })).sent.length, 0);
  assert.equal((await p.left()).length, 1, 'kept in case they come back');
  await db.query('UPDATE digests SET lease_until = NULL');
  await db.query('UPDATE bots SET deleted_at = now()');
  assert.equal((await look()).sent.length, 0);
  await db.query("UPDATE digest_answers SET due_at = now() - interval '3 days'");
  await look();
  assert.deepEqual(await p.left(), [], 'and not for long');
});

test('the service it was set to is gone: it goes to the other one', async () => {
  const p = await person({ surface: 'discord', accounts: ['discord', 'slack'] });
  await p.keep('scout', 'x');
  assert.deepEqual((await look({ on: ['slack'] })).sent.map((s) => s.to), ['slack']);
});
