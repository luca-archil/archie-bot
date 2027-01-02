// 0016 (a bot's own Discord app): up adds one table and touches nothing else, down removes it, and it repeats.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { migrateUp, migrateDown, listMigrations } from '@archie/db';
import { openTestDb } from './helpers.js';

const tables = async (db) => (await db.query("SELECT table_name AS t FROM information_schema.tables WHERE table_schema = current_schema() ORDER BY 1")).rows.map((r) => r.t);

test('0016: down removes only bot_discord_apps, up again is clean, and deleting a bot removes its app', async () => {
  const db = await openTestDb();
  try {
    await migrateUp(db);
    const later = (await listMigrations()).filter((m) => m.version >= '0016').length;
    await migrateDown(db, { steps: later });
    const without = await tables(db);
    assert.ok(!without.includes('bot_discord_apps'));
    const { rows: [user] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
    const { rows: [bot] } = await db.query("INSERT INTO bots (user_id, name, job) VALUES ($1, 'scout', 'x') RETURNING id", [user.id]);
    await migrateUp(db);
    assert.deepEqual((await tables(db)).filter((t) => !without.includes(t)), ['asked_cards', 'asked_changes', 'asked_notes', 'bot_alone', 'bot_check_ins', 'bot_discord_apps', 'bot_slack_apps', 'channel_limits', 'digest_answers', 'digest_bots', 'digests', 'discord_secrets', 'discord_unlinks', 'folder_bots_ever', 'gateway_copy_ack', 'guest_days', 'guest_messages', 'guest_reminders', 'hooks', 'join_looks', 'owner_dms', 'page_files', 'page_inbox', 'page_messages', 'people', 'people_changes', 'people_policy', 'people_proposals', 'push_devices', 'push_notices', 'quiet_channels', 'quiet_new', 'relay_grants', 'reminder_cards', 'rule_skips', 'shared_folder_bots', 'shared_folders',
      ...['approvals', 'children', 'consumptions', 'executions', 'icons', 'install_links', 'intents', 'meta', 'oauth_states', 'routes', 'settings', 'slots', 'steps', 'transitions'].map((t) => `slack_managed_${t}`), 'slack_unlinks', 'standing_approvals', 'suggested', 'suggestions', 'talk', 'tool_approvals', 'tool_cards', 'tool_notes', 'where_i_am']);
    await db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version) VALUES ($1, $2, '111111111111111111', '222222222222222222', 'App', 1)", [bot.id, user.id]);
    await assert.rejects(db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version) VALUES ($1, $2, '111111111111111111', '3', 'App', 2)", [bot.id, user.id]));
    const a = (await db.query("SELECT nextval('discord_app_generation')::int AS n")).rows[0].n;
    const b = (await db.query("SELECT nextval('discord_app_generation')::int AS n")).rows[0].n;
    assert.ok(b > a, 'a generation number is never given twice');
    await db.query('DELETE FROM bots WHERE id = $1', [bot.id]);
    assert.equal((await db.query('SELECT 1 FROM bot_discord_apps')).rows.length, 0);
    await migrateDown(db, { steps: later });
    assert.deepEqual(await tables(db), without);
    await migrateUp(db);
    assert.ok((await tables(db)).includes('bot_discord_apps'));
  } finally {
    await db.close();
  }
});
