// What its owner tells a bot in a channel reaches its notes: their own message and nothing else.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { migrateUp } from '@archie/db';
import { channelNote, createChannelNotes, NOTE_MAX, noteOf, previewWithoutNote, takeNote } from '../src/channel-note.js';
import { asService, openTestDb } from '../../../packages/db/test/helpers.js';
import { forgetting, memoryArgv, memoryInput, readMemory } from '../../../packages/provision/src/memory-files.js';

const CLAIM = '00000000-0000-4000-8000-000000000001';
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
  assert.deepEqual(n, { file: 'facts/told-2027-01-01-abcdef12.md', text: '# Told by the user in a channel on 2027-01-01, in their words\n\nThe demo\nis on Friday\n', line: '- [told-2027-01-01-abcdef12](facts/told-2027-01-01-abcdef12.md)' });
});

test('a note that names other notes goes with its line when it is deleted', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'archie-told-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'memory/facts'), { recursive: true });
  const index = '# Memory\n- [Tone](facts/tone.md): short answers\n- told: a story\n';
  for (const [name, text] of Object.entries({ 'index.md': index, 'facts/tone.md': 'Short.', 'facts/told.md': 'A story.', user: 'x' })) writeFileSync(path.join(root, 'memory', name), text);
  const run = (what) => { const r = spawnSync(process.execPath, memoryArgv(root).slice(3), { input: memoryInput(what), encoding: 'utf8' }); return readMemory({ stdout: r.stdout, exitCode: r.status }); };
  const add = noteOf('tone.md and facts/told.md are about my plum', { id: 'abcdef12-0000', day: '2027-01-01' });
  assert.deepEqual(run({ add }).files.find((f) => f.path === add.file).lines, [add.line]);
  assert.ok(!JSON.stringify(run(forgetting({ file: add.file }))).includes('plum'));
  assert.equal(readFileSync(path.join(root, 'memory/index.md'), 'utf8'), index);
});

test('kept once its claim stands; a secret, a long text, what was forgotten since and a broken disk are said as they are', async () => {
  const { rows: [{ id: userId }] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
  const { rows: [{ id: botId }] } = await db.query("INSERT INTO bots (user_id, name, ready_at) VALUES ($1, 'scout', now()) RETURNING id", [userId]);
  const [added, logged] = [[], []];
  let disk = async (add) => ({ files: [{ path: add.file, text: add.text, lines: [add.line] }], lines: [], more: false });
  const notes = createChannelNotes({ rows: async (sql, params) => (await asService(db, 'worker').query(sql, params)).rows, log: (...a) => logged.push(a),
    provisioner: { botMemory: async (user, bot, { add }, { claim }) => { assert.deepEqual([user, bot], [userId, botId]); await claim(); added.push(add); return disk(add); } } });
  const say = async (text, { check = async () => {}, before = async () => {}, fence, to = { surface: 'discord', channelId: 'c1', threadId: 'c1' } } = {}) => {
    await db.query("UPDATE runs SET status = 'succeeded', lease_until = NULL WHERE bot_id = $1 AND status = 'running'", [botId]);
    const { rows: [run] } = await db.query("INSERT INTO runs (user_id, bot_id, trigger_kind, event, status, claim_id, lease_until) VALUES ($1, $2, 'message', $3, 'running', $4, now() + interval '1 minute') RETURNING id", [userId, botId, { kind: 'message', text }, CLAIM]);
    await before();
    return notes.keep({ id: run.id, user_id: userId, bot_id: botId, event: { kind: 'message', text } }, { id: CLAIM, check }, to, fence);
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
  // Each of these happens right after the app was last asked about, so only the look at the write itself can see it.
  await db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version) VALUES ($1, $2, '77', '77', 'App', 1)", [botId, userId]);
  await db.query("INSERT INTO bot_slack_apps (bot_id, user_id, app_id, team_id, bot_user_id, app_name, version, channels) VALUES ($1, $2, 'A77', 'T1', 'U77', 'App', 1, true)", [botId, userId]);
  const discord = { surface: 'discord', via: 'discord:77', gen: 1, channelId: 'c1', threadId: 't1' };
  const slack = { surface: 'slack', via: 'slack:A77', gen: 1, workspaceId: 'T1', channelId: 'C1', threadId: '1.1' };
  const late = async (to, sql, params = [botId]) => { n = 0; return say('my plum', { to, fence: async () => { if (++n === 2) await db.query(sql, params); } }); };
  const quiet = "INSERT INTO quiet_channels (bot_id, surface, channel_id, name) VALUES ($1, $2, $3, 'general')";
  for (const to of [discord, slack]) {
    assert.match(await say('fine', { to }), /^Noted\./, to.surface);
    assert.match(await late(to, quiet, [botId, to.surface, to.channelId]), /couldn't note/, `${to.surface}: made silent there`);
    await db.query('DELETE FROM quiet_channels');
    assert.match(await late(to, "UPDATE runs SET claim_id = gen_random_uuid() WHERE bot_id = $1 AND status = 'running'"), /couldn't note/, `${to.surface}: another worker has it`);
  }
  assert.match(await late(slack, 'UPDATE bot_slack_apps SET channels = false WHERE bot_id = $1'), /couldn't note/, 'channels switched off');
  assert.match(await late(discord, 'UPDATE bot_discord_apps SET version = 2 WHERE bot_id = $1'), /couldn't note/, 'another app');
  assert.match(await say('fine'), /^Noted\./, 'through the shared app all of that says nothing');
  added.length = 1;
  await assert.rejects(say('my plum', { check: async () => { throw new Error('claim lost'); } }), /claim lost/);
  assert.equal(added.length, 1);
  disk = async () => ({ files: [], lines: [], more: true });
  assert.match(await say('my plum'), /couldn't note/, 'not called noted when the index does not name it');
  disk = async () => { throw new Error('no sandbox'); };
  assert.match(await say('my plum'), /couldn't note/);
  assert.ok(!/plum|hunter2/.test(JSON.stringify(logged)), 'no text in the log');
});
