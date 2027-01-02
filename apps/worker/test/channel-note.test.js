// What its owner tells a bot in a channel reaches its notes: their own message and nothing else.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { migrateUp } from '@archie/db';
import { channelNote, createChannelNotes, NOTE_MAX, noteOf, previewWithoutNote, takeNote } from '../src/channel-note.js';
import { asService, openTestDb } from '../../../packages/db/test/helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());

test('the line the bot writes is taken out of the answer and never shows while it is written', () => {
  assert.deepEqual(takeNote('Sure.\n[note]'), { asked: true, text: 'Sure.' });
  assert.deepEqual(takeNote('[NOTE] '), { asked: true, text: '' });
  assert.deepEqual(takeNote('I write [note] there'), { asked: false, text: 'I write [note] there' });
  assert.deepEqual(takeNote(undefined), { asked: false, text: undefined });
  for (const half of ['[', '[no', '[note', '[note]']) assert.equal(previewWithoutNote(`Sure.\n${half}`).trim(), 'Sure.', half);
  assert.equal(previewWithoutNote('a [no'), 'a [no');
  assert.equal(takeNote(channelNote()).asked, false);
});

test('a note is the message as it was, and one line of the index', () => {
  const n = noteOf('The demo\nis on Friday', { id: 'abcdef12-0000', day: '2027-01-01' });
  assert.deepEqual(n, { file: 'facts/told-2027-01-01-abcdef12.md', text: '# Told by the user in a channel on 2027-01-01, in their words\n\nThe demo\nis on Friday\n', line: '- [Told 2027-01-01](facts/told-2027-01-01-abcdef12.md): The demo is on Friday' });
  assert.ok(noteOf('é'.repeat(3000), { id: 'abcdef12', day: '2027-01-01' }).line.length < 250);
});

test('kept once its claim stands; a secret, a long text, what was forgotten since and a broken disk are said as they are', async () => {
  const { rows: [{ id: userId }] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
  const { rows: [{ id: botId }] } = await db.query("INSERT INTO bots (user_id, name, ready_at) VALUES ($1, 'scout', now()) RETURNING id", [userId]);
  const [added, logged] = [[], []];
  let disk = async (add) => ({ files: [{ path: add.file, text: add.text, lines: [add.line] }], lines: [], more: false });
  const notes = createChannelNotes({ rows: async (sql, params) => (await asService(db, 'worker').query(sql, params)).rows, log: (...a) => logged.push(a),
    provisioner: { botMemory: async (user, bot, { add }, { claim }) => { assert.deepEqual([user, bot], [userId, botId]); await claim(); added.push(add); return disk(add); } } });
  const say = async (text, { check = async () => {}, before = async () => {}, fence } = {}) => {
    const { rows: [run] } = await db.query("INSERT INTO runs (user_id, bot_id, trigger_kind, event) VALUES ($1, $2, 'message', $3) RETURNING id", [userId, botId, { kind: 'message', text }]);
    await before();
    return notes.keep({ id: run.id, user_id: userId, bot_id: botId, event: { kind: 'message', text } }, { check }, fence);
  };
  assert.match(await say(' The demo is on Friday '), /^Noted\./);
  assert.match(added[0].text, /\n\nThe demo is on Friday\n$/);
  assert.match(await say('the password is hunter2'), /password or key/);
  assert.match(await say('x '.repeat(NOTE_MAX)), /too long/);
  const forgets = () => db.query('UPDATE bots SET forgot_at = clock_timestamp() WHERE id = $1', [botId]);
  assert.match(await say('my plum', { before: forgets }), /couldn't note/);
  let n = 0;
  assert.match(await say('my plum', { check: async () => { if (++n === 2) await forgets(); } }), /couldn't note/, 'also right before it is written');
  n = 0;
  const stops = () => db.query('UPDATE runs SET stop_asked_at = now() WHERE bot_id = $1', [botId]);
  assert.match(await say('my plum', { check: async () => { if (++n === 2) await stops(); } }), /couldn't note/, 'nor once they stopped it');
  n = 0;
  await assert.rejects(say('my plum', { fence: async () => { if (++n >= 2) throw new Error('another app'); } }), /another app/, 'nor for an app that was replaced while the machine woke');
  await db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version) VALUES ($1, $2, '77', '77', 'App', 1)", [botId, userId]);
  n = 0;
  assert.match(await say('my plum', { fence: async () => { if (++n === 2) await db.query('UPDATE bot_discord_apps SET version = 2 WHERE bot_id = $1', [botId]); } }), /couldn't note/, 'also when it is replaced right after it was asked about');
  await assert.rejects(say('my plum', { check: async () => { throw new Error('claim lost'); } }), /claim lost/);
  assert.equal(added.length, 1);
  disk = async () => ({ files: [], lines: [], more: true });
  assert.match(await say('my plum'), /couldn't note/, 'not called noted when the index does not name it');
  disk = async () => { throw new Error('no sandbox'); };
  assert.match(await say('my plum'), /couldn't note/);
  assert.ok(!/plum|hunter2/.test(JSON.stringify(logged)), 'no text in the log');
});
