// A bot's own Slack app: its two tokens are checked with Slack, sealed as one secret in the vault for own apps, and never shown.
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { migrateUp } from '@archie/db';
import { unpackTokens } from '@archie/slack';
import { asService, openTestDb } from '../../../packages/db/test/helpers.js';
import { appFence, createDiscordApps } from '../src/discord-apps.js';
import { createSlackApps } from '../src/slack-apps.js';

const TOKENS = { botToken: 'xoxb-1-fake-bot', appToken: 'xapp-1-fake-app' };
async function start(t, { reserved, attach } = {}) {
  const db = await openTestDb();
  t.after(() => db.close());
  await migrateUp(db);
  const { rows: [{ id: userId }] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
  await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'slack', 'T1', 'U7')", [userId]);
  await db.query("INSERT INTO bots (user_id, name, job, display_name) VALUES ($1, 'notes', 'x', 'My Notes'), ($1, 'other', 'y', NULL)", [userId]);
  const web = asService(db, 'web');
  const sealed = new Map();
  const vault = { get: async (k) => sealed.get(k) ?? null, set: async (k, v, { allowed }) => { if (!await allowed()) return false; sealed.set(k, v); return true; }, delete: async (k) => { sealed.delete(k); } };
  const logged = [];
  const log = (...a) => logged.push(a);
  const slack = { app: { appId: 'A1', teamId: 'T1', botUserId: 'UBOT', name: 'Notes' }, error: null, during: null };
  const inspect = async (given) => { assert.deepEqual(given, TOKENS); await slack.during?.(); if (slack.error) throw slack.error; return slack.app; };
  const { sweep } = createDiscordApps({ db: web, vault, log, inspect: async () => { throw new Error('not used'); } });
  const apps = createSlackApps({ db: web, vault, attach, inspect, reserved, sweep, log });
  const row = async () => (await db.query('SELECT * FROM bot_slack_apps')).rows[0];
  return { db, web, userId, sealed, apps, logged, slack, row };
}

test('own Slack app: saved as one secret under its generation, replaced by new tokens, and removed with nothing left', async (t) => {
  const { db, web, userId, sealed, apps, logged, row } = await start(t);
  assert.deepEqual(await apps.set(userId, 'notes', { botToken: ` ${TOKENS.botToken}\n`, appToken: TOKENS.appToken }), { appName: 'Notes' }, 'only the name comes back');
  const one = await row();
  assert.deepEqual([one.status, one.team_id, one.bot_user_id, one.app_name], ['ok', 'T1', 'UBOT', 'Notes']);
  assert.deepEqual([...sealed.keys()], [`slack/${userId}/${one.bot_id}/A1/${one.version}`]);
  assert.deepEqual(unpackTokens([...sealed.values()][0]), TOKENS);
  const fence = appFence(web, { surface: 'slack', botId: one.bot_id, gen: one.version });
  await fence();
  await apps.set(userId, 'notes', TOKENS);
  await assert.rejects(fence(), { fenced: true }, 'what was made for the old tokens is over');
  assert.deepEqual([...sealed.keys()], [`slack/${userId}/${one.bot_id}/A1/${(await row()).version}`], 'the old secret is gone');
  await apps.remove(userId, 'notes');
  assert.equal(await row(), undefined);
  assert.equal(sealed.size, 0);
  assert.equal((await db.query('SELECT 1 FROM discord_secrets')).rows.length, 0);
  assert.ok(!JSON.stringify([one, logged]).includes('fake'), 'no token in the row or the log');
});

test('own Slack app: what Slack or archie refuses has its own reason and leaves nothing behind', async (t) => {
  const { userId, sealed, apps, slack, row } = await start(t, { reserved: { appIds: ['ASHARED'] } });
  const refused = (code, more) => Object.assign(new Error('no'), { refused: true, code, ...more });
  for (const code of ['bad_bot_token', 'bad_app_token', 'missing_scope', 'other_app']) {
    slack.error = refused(code);
    await assert.rejects(apps.set(userId, 'notes', TOKENS), { code: `slack_${code}` });
  }
  slack.error = new Error('socket hang up');
  await assert.rejects(apps.set(userId, 'notes', TOKENS), { code: 'slack_unreachable' });
  slack.error = null;
  await assert.rejects(apps.set(userId, 'nobody', TOKENS), { code: 'no_such_bot' });
  const good = slack.app;
  slack.app = { ...good, appId: 'ASHARED' };
  await assert.rejects(apps.set(userId, 'notes', TOKENS), { code: 'slack_reserved_app' });
  slack.app = { ...good, teamId: 'T2' };
  await assert.rejects(apps.set(userId, 'notes', TOKENS), { code: 'slack_other_workspace' }, 'the owner is not known there');
  assert.equal(sealed.size, 0);
  slack.app = good;
  await apps.set(userId, 'notes', TOKENS);
  await assert.rejects(apps.set(userId, 'other', TOKENS), { code: 'slack_app_taken' });
  assert.equal(sealed.size, 1);
  assert.equal((await row()).status, 'ok');
});

test('own Slack app: removed while Slack was being asked, or signed out before the end, the save does nothing', async (t) => {
  const { userId, sealed, apps, slack, row } = await start(t);
  slack.during = () => apps.remove(userId, 'notes');
  await assert.rejects(apps.set(userId, 'notes', TOKENS), { code: 'changed' });
  slack.during = null;
  let asked = 0;
  await assert.rejects(apps.set(userId, 'notes', TOKENS, { claim: async () => { asked += 1; if (asked === 3) throw new Error('signed out'); } }), /signed out/);
  assert.equal(await row(), undefined);
  assert.equal(sealed.size, 0);
});

test('own Slack app: the link holds the bot\'s shown name and no secret; switched off, nothing is taken', async (t) => {
  const { userId, apps } = await start(t);
  const url = new URL(await apps.link(userId, 'notes'));
  assert.equal(url.origin, 'https://api.slack.com');
  assert.equal(JSON.parse(url.searchParams.get('manifest_json')).display_information.name, 'My Notes');
  await assert.rejects(apps.link(userId, 'nobody'), { code: 'no_such_bot' });
  const off = await start(t, { attach: false });
  await assert.rejects(off.apps.set(off.userId, 'notes', TOKENS), { code: 'slack_off' });
  await assert.rejects(off.apps.link(off.userId, 'notes'), { code: 'slack_off' });
});

test('own Slack app: its owner switches channels on and off from the page they see, and nobody else', async (t) => {
  const { userId, apps, row } = await start(t);
  await apps.set(userId, 'notes', TOKENS);
  const { bot_id: id, version } = await row();
  await assert.rejects(apps.permit(randomUUID(), { id, version }, 'channels', true), { code: 'changed' });
  await assert.rejects(apps.permit(userId, { id, version: version - 1 }, 'channels', true), { code: 'changed' });
  await assert.rejects(apps.permit(userId, { id: 'notes', version }, 'channels', true), { code: 'changed' });
  for (const odd of ['sync', 'toString']) await assert.rejects(apps.permit(userId, { id, version }, odd, true), { code: 'no_such_permission' });
  for (const p of ['guests', 'joins']) await assert.rejects(apps.permit(userId, { id, version }, p, true), { code: 'changed' }, `${p} only where it answers in channels`);
  assert.equal((await row()).channels, false);
  await apps.permit(userId, { id, version }, 'channels', true);
  assert.deepEqual([(await row()).channels, (await row()).guests], [true, false]);
  for (const p of ['guests', 'joins']) await assert.rejects(apps.permit(randomUUID(), { id, version }, p, true), { code: 'changed' });
  await apps.permit(userId, { id, version }, 'guests', true);
  assert.deepEqual([(await row()).guests, (await row()).joins], [true, false], 'one does not bring the other');
  await apps.permit(userId, { id, version }, 'joins', true);
  assert.equal((await row()).joins, true);
  await apps.level(userId, { id, version }, 'joins', 'quiet');
  await apps.level(userId, { id, version }, 'guests', 'more');
  await assert.rejects(apps.level(randomUUID(), { id, version }, 'joins', 'chatty'), { code: 'changed' });
  await assert.rejects(apps.level(userId, { id, version }, 'joins', 'more'), { code: 'no_such_level' });
  assert.deepEqual([(await row()).joins_level, (await row()).guests_level], ['quiet', 'more']);
  await apps.permit(userId, { id, version }, 'channels', false);
  assert.deepEqual([(await row()).channels, (await row()).guests, (await row()).joins], [false, false, false]);
});

test('the fence for a place also refuses while the bot is silent in that channel, and lets go when that ends', async (t) => {
  const { db, web, userId, apps, row } = await start(t);
  await apps.set(userId, 'notes', TOKENS);
  const { bot_id: botId, version: gen } = await row();
  const [there, elsewhere, any] = [{ channelId: 'C1' }, { channelId: 'C2' }, null].map((at) => appFence(web, { surface: 'slack', botId, gen, at }));
  await there();
  await db.query("INSERT INTO quiet_channels (bot_id, surface, channel_id, name) VALUES ($1, 'slack', 'C1', 'general')", [botId]);
  await assert.rejects(there(), { fenced: true, refused: true });
  await elsewhere();
  await any();
  await db.query('DELETE FROM quiet_channels WHERE bot_id = $1', [botId]);
  await there();
});
