// A bot's switches, read and set from a form in chat (migration 0051), with the rights the gateway has.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { migrateUp } from '@archie/db';
import { asService, openTestDb } from './helpers.js';

let db; let gw; let n = 0;
before(async () => { db = await openTestDb(); await migrateUp(db); gw = asService(db, 'gateway'); });
after(() => db.close());

async function world() {
  n++;
  const { rows: [{ id: user }] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
  const { rows: [{ id: bot }] } = await db.query("INSERT INTO bots (user_id, name, job, ready_at) VALUES ($1, 'scout', 'x', now()) RETURNING id", [user]);
  await db.query("INSERT INTO bot_slack_apps (bot_id, user_id, app_id, team_id, bot_user_id, app_name, version) VALUES ($1, $2, $3, 'T1', 'UBOT', 'App', 3)", [bot, user, `ASW${n}`]);
  await db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version) VALUES ($1, $2, $3, $3, 'App', 5)", [bot, user, String(777111111111111111n + BigInt(n))]);
  const now = async (who = user) => (await gw.query('SELECT bot_switches($1, $2) AS x', [who, bot])).rows[0].x;
  const set = async (changes, who = user) => (await gw.query('SELECT bot_switches_set($1, $2, $3) AS x', [who, bot, JSON.stringify(changes)])).rows[0].x;
  return { user, bot, now, set };
}
const slack = (name, was, to, gen = 3) => ({ app: 'slack', gen, name, was, to });
const discord = (name, was, to, gen = 5) => ({ app: 'discord', gen, name, was, to });
const both = (name, was, to) => ({ app: null, gen: null, name, was, to });
const OFF = { slack: { gen: 3, channels: 'off', guests: 'off', joins: 'off' }, discord: { gen: 5, guests: 'off', joins: 'off' }, read_channels: 'off', web_search: 'off' };

test('every switch goes on, to another level and off again', async () => {
  const w = await world();
  assert.deepEqual(await w.now(), OFF);
  const on = [slack('channels', 'off', 'on'), slack('guests', 'off', 'less'), slack('joins', 'off', 'chatty'), discord('guests', 'off', 'more'), discord('joins', 'off', 'quiet'), both('read_channels', 'off', 'on'), both('web_search', 'off', 'on')];
  assert.equal(await w.set(on), 'done');
  const all = { slack: { gen: 3, channels: 'on', guests: 'less', joins: 'chatty' }, discord: { gen: 5, guests: 'more', joins: 'quiet' }, read_channels: 'on', web_search: 'on' };
  assert.deepEqual(await w.now(), all);
  assert.equal(await w.set(on), 'done', 'the same once more');
  assert.deepEqual(await w.now(), all);
  assert.equal(await w.set([slack('joins', 'chatty', 'normal'), discord('guests', 'more', 'less')]), 'done');
  assert.deepEqual([(await w.now()).slack.joins, (await w.now()).discord.guests], ['normal', 'less']);
  const rev = async () => (await db.query('SELECT guest_tools_rev AS r FROM bots WHERE id = $1', [w.bot])).rows[0].r;
  const before = await rev();
  assert.equal(await w.set([slack('guests', 'less', 'off'), slack('joins', 'normal', 'off'), slack('channels', 'on', 'off'), discord('guests', 'less', 'off'), discord('joins', 'quiet', 'off'), both('read_channels', 'on', 'off'), both('web_search', 'on', 'off')]), 'done');
  assert.deepEqual(await w.now(), OFF);
  assert.equal(await rev(), before + 1, 'taking the web search away ends what was given');
});

test('all or none: one that was changed since, an app that was replaced, or one that cannot be, changes nothing', async () => {
  const w = await world();
  const fine = both('read_channels', 'off', 'on');
  for (const bad of [slack('channels', 'on', 'on2'), discord('guests', 'less', 'more'), discord('guests', 'off', 'more', 4), slack('guests', 'off', 'less'), discord('channels', 'off', 'on'), both('name', 'off', 'on')]) {
    assert.equal(await w.set([fine, bad]), 'changed', JSON.stringify(bad));
    assert.deepEqual(await w.now(), OFF);
  }
  await db.query("UPDATE bot_slack_apps SET status = 'disabled' WHERE bot_id = $1", [w.bot]);
  assert.equal((await w.now()).slack, null);
  assert.equal(await w.set([slack('channels', 'off', 'on')]), 'changed');
});

test('only for the bot of that person, while it and they are there, and only by those two ways', async () => {
  const [w, other] = [await world(), await world()];
  assert.equal(await w.now(other.user), null);
  assert.equal(await w.set([both('read_channels', 'off', 'on'), discord('guests', 'off', 'less')], other.user), 'gone');
  assert.deepEqual(await w.now(), OFF);
  for (const sql of ['UPDATE bots SET read_channels = true', 'SELECT guests_level FROM bot_slack_apps', 'SELECT guest_tools FROM bots', "SELECT slack_app_guests(gen_random_uuid(), gen_random_uuid(), 1, true)"]) await assert.rejects(gw.query(sql), /permission denied/);
  for (const role of ['web', 'worker']) await assert.rejects(asService(db, role).query('SELECT bot_switches($1, $2)', [w.user, w.bot]), /permission denied/);
  await db.query('UPDATE bots SET deleted_at = now() WHERE id = $1', [w.bot]);
  assert.deepEqual([await w.now(), await w.set([both('read_channels', 'off', 'on')])], [null, 'gone']);
});
