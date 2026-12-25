// Somebody else asks a bot for a reminder: what is set, shown and cancelled, for whom, and what is said about it.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { migrateUp, REMINDER_LIMITS } from '@archie/db';
import { takeReminder } from '../src/asked-reminders.js';
import { createGuests } from '../src/guests.js';
import { createTalk } from '../src/talk.js';
import { asService, openTestDb } from '../../../packages/db/test/helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());
let n = 0;
const NONE = { add: null, cancel: [], list: false, time_zone: null, ask: null };
async function world({ on = true } = {}) {
  n += 1;
  await db.query('DELETE FROM guest_messages');
  const { rows: [{ id: userId }] } = await db.query("INSERT INTO users (claude_signed_in, time_zone) VALUES (true, 'Asia/Tokyo') RETURNING id");
  const { rows: [{ id: botId }] } = await db.query("INSERT INTO bots (user_id, name, ready_at, guest_reminders) VALUES ($1, 'scout', now(), $2) RETURNING id", [userId, on]);
  const appId = String(222222222222222222n + BigInt(n));
  await db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version, guests) VALUES ($1, $2, $3, $3, 'App', 1, true)", [botId, userId, appId]);
  const w = { botId, said: [], plans: [], given: [], bot: '[reminder]', plan: NONE, during: async () => {}, before: async () => {} };
  const worker = asService(db, 'worker');
  const rows = async (sql, params) => { await w.before(sql); return (await worker.query(sql, params)).rows; };
  const guests = createGuests({ rows, talk: createTalk({ rows }), invited: async () => true, LEASE: "now() + interval '1 minute'", log: () => {},
    surfaceOf: async () => ({ reply: async (to, text, { last }) => { await last(); w.said.push(text); } }),
    provisioner: { guestReply: async (u, b, o) => {
      if (!o.plan) { w.given.push(o); return { ok: true, reply: w.bot }; }
      w.plans.push(o.plan.input);
      await w.during();
      return { ok: true, reply: typeof w.plan === 'string' ? w.plan : JSON.stringify({ ...NONE, ...w.plan }) };
    } } });
  w.ask = async (text, plan, { guest = 'g1', channelId = 'c1' } = {}) => {
    w.plan = plan;
    await db.query(`INSERT INTO guest_messages (user_id, bot_id, gen, guests_rev, dedupe_key, guest, reply_to, text, created_at) VALUES ($1, $2, 1, (SELECT guests_rev FROM bot_discord_apps WHERE bot_id = $2), $3, $4, $5, $6, clock_timestamp())`,
      [userId, botId, randomUUID(), guest, JSON.stringify({ surface: 'discord', via: `discord:${appId}`, channelId, threadId: 't1' }), text]);
    const g = await guests.take();
    await guests.answer(g, { id: g.claim_id, signal: new AbortController().signal, check: async () => {} });
    return w.said.at(-1);
  };
  w.kept = async () => (await db.query('SELECT guest, words, due_at AS due FROM guest_reminders WHERE bot_id = $1 ORDER BY due_at, created_at', [botId])).rows;
  return w;
}
const OFF_AND_ON = [false, true].map((on) => `UPDATE bot_discord_apps SET guests = ${on} WHERE bot_id = $1`);
const soon = (words, minutes = 20) => ({ add: { in_minutes: minutes, words } });

test('the line is taken out of the reply, and only a line of its own counts', () => {
  assert.deepEqual(takeReminder('Sure.\n[Reminder] \n'), { asked: true, text: 'Sure.' });
  assert.deepEqual(takeReminder('write [reminder] there'), { asked: false, text: 'write [reminder] there' });
});

test('off, which it is by itself: the bot isn\'t told of it, and the line does nothing', async () => {
  const w = await world({ on: false });
  assert.equal(await w.ask('remind me', soon('tea')), '[reminder]');
  assert.deepEqual([w.given[0].reminders, w.plans, await w.kept()], [undefined, [], []]);
});

test('in 20 minutes: set for who asked, and what is said is what was set, under the bot\'s own words', async () => {
  const w = await world();
  w.bot = 'Arr.\n[reminder]';
  assert.equal(await w.ask('remind me in 20 minutes of tea', soon('tea')), 'Arr.\n\nI\'ll remind you in 20 minutes: “tea”');
  const [{ due, ...r }, ...more] = await w.kept();
  assert.deepEqual([r, more, w.given[0].reminders], [{ guest: 'g1', words: 'tea' }, [], true]);
  assert.ok(Math.abs(due - Date.now() - 20 * 60_000) < 30_000);
  assert.deepEqual([w.plans[0].message, w.plans[0].time_zone, w.plans[0].waiting], ['remind me in 20 minutes of tea', null, []], 'the owner\'s time zone isn\'t given');
  assert.match(await w.ask('and in 2 hours', soon('x', 120)), /in 2 hours/);
  assert.match(await w.ask('and in a day', soon('x', 1440)), /in 1 day:/);
});

test('by the clock: it asks for the city, and knows it from then on, for that person in that channel only', async () => {
  const w = await world();
  const day = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
  const add = { at: `${day}T15:00`, words: 'send the report' };
  assert.match(await w.ask('remind me at 3', { add }), /^Which city/);
  assert.match(await w.ask('Nowhere', { add, time_zone: 'Mars/Base' }), /don't know that time zone/);
  assert.deepEqual(await w.kept(), []);
  assert.match(await w.ask('Berlin', { add, time_zone: 'Europe/Berlin' }), /at 15:00 \(Europe\/Berlin\): “send the report”$/);
  assert.deepEqual(w.plans.at(-1).earlier, ['remind me at 3', 'Nowhere']);
  const [{ due }] = await w.kept();
  assert.equal(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit' }).format(due), '15:00');
  await db.query('DELETE FROM guest_messages WHERE bot_id = $1', [w.botId]); // as after a day: the reminder still has it
  await w.ask('hi', {});
  assert.equal(w.plans.at(-1).time_zone, 'Europe/Berlin');
  await w.ask('hi', {}, { channelId: 'c2' });
  await w.ask('hi', {}, { guest: 'g2' });
  assert.deepEqual(w.plans.slice(-2).map((p) => p.time_zone), [null, null]);
});

test('they see and cancel their own of that channel, never anybody else\'s, and the plan can\'t reach further', async () => {
  const w = await world();
  await w.ask('a', soon('mine', 20));
  await w.ask('b', soon('elsewhere', 30), { channelId: 'c2' });
  await w.ask('c', soon('THEIRS', 10), { guest: 'g2' });
  const list = await w.ask('what do I have?', { list: true });
  assert.match(list, /^Your reminders here:\n• .* \(UTC\): “mine”\nYou have 1 more in other channels\. /);
  assert.deepEqual(w.plans.at(-1).waiting.map((r) => [r.number, r.words]), [[1, 'mine']]);
  for (const cancel of [[2], [0], ['x'], [1, 3], [true], [[1]], ['1'], [1.5], [null]]) assert.match(await w.ask('cancel', { cancel }), /don't know which one/);
  assert.equal((await w.kept()).length, 3);
  assert.equal(await w.ask('cancel that', { cancel: [1, 1] }), 'Cancelled: “mine”');
  assert.deepEqual((await w.kept()).map((r) => r.words), ['THEIRS', 'elsewhere']);
  await w.ask('d', soon('old', 40));
  assert.match(await w.ask('not that, tea, and show me', { ...soon('tea'), cancel: [1], list: true }), /\nCancelled: “old”\nYour reminders here:\n• [^\n]*“tea”\nYou have 1 more/);
  assert.match(await w.ask('what do I have?', { list: true }, { guest: 'g3' }), /^You have no reminders here\.$/);
});

test('one that is being sent can\'t be cancelled any more', async () => {
  const w = await world();
  await w.ask('a', soon('tea'));
  w.during = () => db.query('UPDATE guest_reminders SET sent = true WHERE bot_id = $1', [w.botId]);
  assert.equal(await w.ask('cancel', { cancel: [1] }), 'Too late to cancel: “tea”');
  assert.equal((await w.kept()).length, 1);
});

test('the limits, and a change that can\'t be made leaves what there was', async () => {
  const w = await world();
  for (let i = 0; i < REMINDER_LIMITS.perPerson; i++) await w.ask('x', soon(`r${i}`, 20 + i));
  assert.match(await w.ask('make it 30', { ...soon('new'), cancel: [1] }), /5 reminders waiting/);
  assert.equal((await w.kept())[0].words, 'r0');
  await w.ask('x', { cancel: [2] });
  assert.equal(await w.ask('make it 30', { ...soon('new', 60), cancel: [1] }), 'I\'ll remind you in 1 hour: “new”\nCancelled: “r0”');
  const other = { guest: 'g2' };
  assert.match(await w.ask('x', soon('x'.repeat(REMINDER_LIMITS.text + 1)), other), /too long/);
  assert.match(await w.ask('x', { add: { at: '2020-01-01T09:00', words: 'x' }, time_zone: 'Europe/Berlin' }, other), /over already/);
  assert.match(await w.ask('x', soon('x', 400 * 1440), other), /more than a year/);
  assert.match(await w.ask('x', { add: { at: 'soon', words: 'x' } }, other), /couldn't tell when/);
  assert.equal((await w.kept()).length, 4);
});

test('what isn\'t a plan, or asks for nothing, changes nothing', async () => {
  const w = await world();
  for (const bad of ['no', '[]', '{"add": 5}', '{"cancel": "all"}']) assert.match(await w.ask('x', bad), /couldn't work out/);
  assert.match(await w.ask('x', {}), /didn't find a reminder/);
  assert.equal(await w.ask('x', { ask: 'What about?' }), 'What about?');
  assert.deepEqual(await w.kept(), []);
});

test('switched off while it is worked out: nothing is set', async () => {
  const w = await world();
  w.during = () => db.query('UPDATE bots SET guest_reminders = false WHERE id = $1', [w.botId]);
  assert.match(await w.ask('x', soon('tea')), /can't set reminders here/);
  const v = await world();
  v.during = () => db.query('UPDATE bot_discord_apps SET guests = false WHERE bot_id = $1', [v.botId]);
  assert.equal(await v.ask('x', soon('tea')), undefined, 'nobody is let in any more: nothing is said either');
  assert.deepEqual([await w.kept(), await v.kept()], [[], []]);
});

test('access or the claim lost right before it is cancelled: it stays', async () => {
  for (const lose of ['UPDATE bot_discord_apps SET guests = false WHERE bot_id = $1', OFF_AND_ON,
    "UPDATE guest_messages SET claim_id = gen_random_uuid() WHERE bot_id = $1 AND status = 'running'", "UPDATE guest_messages SET lease_until = now() - interval '1 second' WHERE bot_id = $1 AND status = 'running'"]) {
    const w = await world();
    await w.ask('a', soon('tea'));
    let lost = 0;
    w.before = async (sql) => { if (/DELETE FROM guest_reminders/.test(sql)) { lost++; for (const sql of [lose].flat()) await db.query(sql, [w.botId]); } };
    await w.ask('cancel', { cancel: [1] });
    assert.deepEqual([lost, (await w.kept()).map((r) => r.words), w.said.some((s) => /Cancelled/.test(s))], [1, ['tea'], false], lose);
  }
});

test('others off and on again: what was asked before is not shown and can\'t be cancelled, as it won\'t be sent', async () => {
  const w = await world();
  await w.ask('a', soon('old'));
  for (const sql of OFF_AND_ON) await db.query(sql, [w.botId]);
  assert.equal(await w.ask('what do I have?', { list: true }), 'You have no reminders here.');
  assert.deepEqual(w.plans.at(-1).waiting, []);
  assert.match(await w.ask('cancel', { cancel: [1] }), /don't know which one/);
});

test('a change is made whole or not at all, and a list that can\'t be read doesn\'t hide what was done', async () => {
  const w = await world();
  await w.ask('a', soon('old'));
  await db.query("CREATE FUNCTION no_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no'; END $$");
  await db.query('CREATE TRIGGER no_delete BEFORE DELETE ON guest_reminders FOR EACH ROW EXECUTE FUNCTION no_delete()');
  try { assert.match(await w.ask('tea instead', { ...soon('tea'), cancel: [1] }), /nothing has changed/); } finally {
    await db.query('DROP TRIGGER no_delete ON guest_reminders');
    await db.query('DROP FUNCTION no_delete()');
  }
  assert.deepEqual((await w.kept()).map((r) => r.words), ['old']);
  let lists = 0;
  w.before = async (sql) => { if (/^SELECT id, words/.test(sql) && ++lists === 2) throw new Error('down'); };
  assert.match(await w.ask('tea too, and list', { ...soon('tea'), list: true }), /: “tea”\nI couldn't get your list just now\.$/);
});

test('the second Claude gets the asker\'s own earlier words only', async () => {
  const w = await world();
  await w.ask('words of person one', {}, { guest: 'g1' });
  await w.ask('mine first', {}, { guest: 'g2' });
  await w.ask('remind me', {}, { guest: 'g2' });
  assert.deepEqual(w.plans.at(-1).earlier, ['mine first']);
});
