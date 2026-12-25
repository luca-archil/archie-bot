// Everything a bot's owner can let it, or other people, do: all of it off until they switch it on, and none of it possible through another switch.
// What each switch means has its own tests (guests, joins and slack-apps here; guests, worker and relay in the other packages). This one is about all of them together.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { GUEST_TOOLS, migrateUp } from '@archie/db';
import { asService, openTestDb } from './helpers.js';

let db;
before(async () => { db = await openTestDb(); await migrateUp(db); });
after(() => db.close());

/** The switches, by where they are kept. A new one goes here, and into the test below or the one in apps/worker/test/guests.test.js that shows it does nothing while it is off. */
const SWITCHES = {
  bots: ['guest_tools', 'read_channels'],
  bot_discord_apps: ['guests', 'joins'],
  bot_slack_apps: ['channels', 'guests', 'joins'],
};
/** Kept there too, but they let nobody do anything: what archie noted, and whether the app looks like the bot. */
const NOTES = { bots: ['had_tools'], bot_discord_apps: ['is_public', 'sync_profile', 'told'], bot_slack_apps: [] };

async function world() {
  const { rows: [{ id: userId }] } = await db.query('INSERT INTO users (claude_signed_in) VALUES (true) RETURNING id');
  const { rows: [{ id: botId }] } = await db.query("INSERT INTO bots (user_id, name, job, ready_at) VALUES ($1, 'scout', 'x', now()) RETURNING id", [userId]);
  const app = String(BigInt(`0x${randomUUID().slice(0, 8)}`) + 111111111111111111n);
  await db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version) VALUES ($1, $2, $3, $3, 'App', 1)", [botId, userId, app]);
  await db.query("INSERT INTO bot_slack_apps (bot_id, user_id, app_id, team_id, bot_user_id, app_name, version) VALUES ($1, $2, $3, 'T1', 'UBOT', 'App', 1)", [botId, userId, `A${app}`]);
  const [web, gateway] = [asService(db, 'web'), asService(db, 'gateway')];
  const flip = async (service, what, on) => (await web.query(`SELECT ${service}_app_${what}($1, $2, 1, $3) AS n`, [userId, botId, on])).rows[0].n;
  const rev = async (service, what) => (await db.query(`SELECT ${what}_rev AS rev FROM bot_${service}_apps WHERE bot_id = $1`, [botId])).rows[0].rev;
  /** What the gateway asks when somebody else writes to the bot, and when people talk where it is. */
  const uses = {
    guests: async (service) => (await gateway.query(`SELECT ${service}_guest_admit($1, 1, $2, $3, $4, '{}', 'hi') AS ok`, [botId, await rev(service, 'guests'), randomUUID(), randomUUID()])).rows[0].ok,
    joins: async (service) => (await gateway.query(`SELECT ${service}_join_look($1, 1, $2, $3, '{}') AS ok`, [botId, await rev(service, 'joins'), randomUUID()])).rows[0].ok,
  };
  return { botId, flip, uses };
}

test('every switch there is is known here, and a new bot has all of them off', async () => {
  const { botId } = await world();
  for (const [table, names] of Object.entries(SWITCHES)) {
    const { rows } = await db.query("SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND data_type IN ('boolean', 'ARRAY') ORDER BY 1", [table]);
    assert.deepEqual(rows.map((r) => r.name), [...names, ...NOTES[table]].sort(), `${table}: a new permission needs a line above, and a test that it does nothing while it is off`);
    const { rows: [row] } = await db.query(`SELECT * FROM ${table} WHERE ${table === 'bots' ? 'id' : 'bot_id'} = $1`, [botId]);
    for (const name of names) assert.deepEqual(row[name], name === 'guest_tools' ? [] : false, `${table}.${name}`);
  }
  assert.deepEqual(GUEST_TOOLS, ['web_search', 'linear'], 'a new tool for others needs a test that it is not there while it is off (apps/worker/test/guests.test.js)');
});

const APP_SWITCHES = [['discord', 'guests'], ['discord', 'joins'], ['slack', 'guests'], ['slack', 'joins']];
for (const [service, what] of APP_SWITCHES) {
  test(`${service} ${what}: off, it can't be used with everything else on; on, it can`, async () => {
    const w = await world();
    assert.equal(await w.uses[what](service), false, 'a new bot');
    await db.query('UPDATE bots SET read_channels = true, guest_tools = $2 WHERE id = $1', [w.botId, GUEST_TOOLS]);
    assert.equal(await w.flip('slack', 'channels', true), 1);
    for (const [s, other] of APP_SWITCHES) if (s !== service || other !== what) assert.equal(await w.flip(s, other, true), 1, `${s} ${other}`);
    assert.equal(await w.uses[what](service), false, 'everything else is on');
    for (const [s, other] of APP_SWITCHES) if (s !== service || other !== what) assert.equal(await w.uses[other](s), true, `${s} ${other} is on`);
    assert.equal(await w.flip(service, what, true), 1);
    assert.equal(await w.uses[what](service), true);
    await w.flip(service, what, false);
    assert.equal(await w.uses[what](service), false, 'off again');
  });
}

test('Slack channels off: neither others nor joining in work there, and on Discord both go on', async () => {
  const w = await world();
  await w.flip('slack', 'channels', true);
  for (const [service, what] of APP_SWITCHES) await w.flip(service, what, true);
  await w.flip('slack', 'channels', false);
  for (const [service, what] of APP_SWITCHES) assert.equal(await w.uses[what](service), service === 'discord', `${service} ${what}`);
});
