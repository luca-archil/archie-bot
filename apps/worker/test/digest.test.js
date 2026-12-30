// The morning digest: which answers wait for it, what it looks like, when it goes out, and that nothing is lost or said twice.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { migrateUp } from '@archie/db';
import { digestFor, waitsForDigest } from '../src/digest.js';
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
  const keep = async (name, said, { due = '1 second' } = {}) => db.query("INSERT INTO digest_answers (run_id, user_id, bot_id, said, day, due_at) VALUES ($1, $2, $3, $4, current_date, now() - $5::interval)", [(await run(name)).id, user, bots[name], said, due]);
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
  assert.deepEqual(digestMessages(all, split(4000)), [{ text: 'Your morning digest, from 2 bots.\n\n**Scout**\none\n\ntwo\n\n**Minutes**\nthree\n\nTo answer one of them, write to that bot itself.', runs: ['one', 'two', 'three'] }]);
  const long = digestMessages([answer('Scout', 'a'.repeat(60)), answer('Scout', 'b'.repeat(60)), answer('Scout', 'c'.repeat(300))], split(100));
  assert.deepEqual(long.map((m) => [m.text.slice(0, 11), m.runs.length]), [['Your mornin', 1], ['**Scout**\nb', 1], ['**Scout**\nc', 1], ['To answer o', 0]]);
});

/** One look of a fresh step, and what it sent. */
async function look({ dm = async () => {}, allowed = () => true, most = 4000, on = ['slack', 'discord'] } = {}) {
  const [sent, logged] = [[], []];
  const surfaces = Object.fromEntries(on.map((name) => [name, { parts: split(most), dm: async (to, text, o) => { await o.check(); await dm(text, sent.length); sent.push({ to: to.surface, text }); } }]));
  await createDigestStep({ db: asService(db, 'worker'), surfaces, allowed, log: (event, fields) => logged.push(`${event} ${JSON.stringify(fields)}`) }).tick();
  for (let i = 0, was; i < 200; i += 1) { await sleep(10); const now = JSON.stringify((await db.query('SELECT claim_id FROM digests')).rows) + sent.length; if (i > 15 && now === was) break; was = now; }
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

test('switched off, what waited comes at once', async () => {
  const p = await person();
  await p.keep('scout', 'for later', { due: '-3 hours' });
  assert.equal((await look()).sent.length, 0);
  await db.query('UPDATE digests SET enabled = false');
  assert.equal((await look()).sent.length, 1);
});

test('refused, it is tried again later from where it was; without a clear answer it isn\'t sent twice', async () => {
  const p = await person({ names: ['scout', 'minutes'] });
  await p.keep('scout', 'a'.repeat(80)); await p.keep('minutes', 'b'.repeat(80));
  const no = await look({ most: 130, dm: async (_text, n) => { if (n === 1) throw Object.assign(new Error('no'), { refused: true }); } });
  assert.deepEqual([no.sent.length, (await p.left()).length, (await p.digest()).later], [1, 1, true]);
  assert.equal((await look()).sent.length, 0, 'not at once');
  await db.query('UPDATE digests SET lease_until = NULL');
  const again = await look();
  assert.equal(again.sent.length, 1);
  assert.ok(again.sent[0].text.includes('bbb') && !again.sent[0].text.includes('aaa'), 'only the rest');
  await p.keep('scout', 'maybe there');
  await look({ dm: async () => { throw new Error('timeout'); } });
  assert.deepEqual(await p.left(), []);
  assert.ok(!JSON.stringify(no.logged).includes('bbb'), 'and no log says what was in it');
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
