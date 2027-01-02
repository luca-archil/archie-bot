import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { migrateUp, migrateDown, listMigrations, appliedVersions, MIGRATIONS_DIR } from '@archie/db';
import { TRIGGER_KINDS, RUN_STATUSES, SIGN_IN_SURFACES, SURFACES, USAGE_KINDS } from '@archie/core';
import { openTestDb, tableNames } from './helpers.js';

const TABLES = ['asked_cards', 'asked_changes', 'asked_notes', 'background_run_days', 'bot_alone', 'bot_check_ins', 'bot_connections', 'bot_discord_apps', 'bot_slack_apps', 'bots', 'channel_limits', 'chores', 'connect_links', 'connection_secrets', 'connections', 'digest_answers', 'digest_bots', 'digests', 'discord_secrets', 'discord_unlinks', 'folder_bots_ever', 'gateway_copy_ack', 'guest_days', 'guest_messages', 'guest_reminders', 'hooks', 'identities', 'join_looks', 'live_sessions', 'machine_slots', 'oauth_states', 'owner_dms', 'page_files', 'page_inbox', 'page_messages', 'people', 'people_changes', 'people_policy', 'people_proposals', 'profile_facts', 'profiles', 'push_devices', 'push_notices', 'quiet_channels', 'quiet_new', 'relay_grants', 'reminder_cards', 'rule_skips', 'run_launches', 'runs', 'schema_migrations', 'shared_folder_bots', 'shared_folders', 'slack_managed_approvals', 'slack_managed_children', 'slack_managed_consumptions', 'slack_managed_executions', 'slack_managed_icons', 'slack_managed_install_links', 'slack_managed_intents', 'slack_managed_meta', 'slack_managed_oauth_states', 'slack_managed_settings', 'slack_managed_slots', 'slack_managed_steps', 'slack_managed_transitions', 'slack_unlinks', 'standing_approvals', 'suggested', 'suggestions', 'surface_events', 'talk', 'threads', 'tool_approvals', 'tool_cards', 'tool_notes', 'triggers', 'usage_events', 'user_locks', 'users', 'wake_command_results', 'web_sessions', 'where_i_am'];

test('schema migrates up, down and up again', async () => {
  const db = await openTestDb();
  try {
    const all = (await listMigrations()).map((m) => m.version);
    assert.deepEqual(await migrateUp(db), all);
    assert.deepEqual(await tableNames(db), TABLES);
    assert.deepEqual(await migrateUp(db), [], 'second up is a no-op');

    assert.deepEqual(await migrateDown(db, { steps: Infinity }), [...all].reverse());
    assert.deepEqual(await tableNames(db), ['schema_migrations']);
    assert.deepEqual(await appliedVersions(db), []);

    assert.deepEqual(await migrateUp(db), all);
    assert.deepEqual(await tableNames(db), TABLES);
  } finally {
    await db.close();
  }
});

test('schema enforces ownership, unique names and one running run per bot', async () => {
  const db = await openTestDb();
  try {
    await migrateUp(db);
    const one = async (sql, params) => (await db.query(sql, params)).rows[0];
    const user = await one(`INSERT INTO users (display_name) VALUES ('ada') RETURNING id`);
    const bot = await one(`INSERT INTO bots (user_id, name, job) VALUES ($1, 'inbox', 'triage email') RETURNING id`, [user.id]);

    await assert.rejects(db.query(`INSERT INTO bots (user_id, name) VALUES ($1, 'inbox')`, [user.id]), /unique|duplicate/i);
    await assert.rejects(db.query(`INSERT INTO bots (user_id, name) VALUES ($1, 'Bad Name!')`, [user.id]), /check/i);
    // A deleted bot frees its name.
    await db.query(`UPDATE bots SET deleted_at = now() WHERE id = $1`, [bot.id]);
    const again = await one(`INSERT INTO bots (user_id, name) VALUES ($1, 'inbox') RETURNING id`, [user.id]);

    await db.query(`INSERT INTO runs (user_id, bot_id, trigger_kind, status) VALUES ($2, $1, 'message', 'running')`, [again.id, user.id]);
    await db.query(`INSERT INTO runs (user_id, bot_id, trigger_kind) VALUES ($2, $1, 'message')`, [again.id, user.id]); // queued is fine
    await assert.rejects(
      db.query(`INSERT INTO runs (user_id, bot_id, trigger_kind, status) VALUES ($2, $1, 'schedule', 'running')`, [again.id, user.id]),
      /unique|duplicate/i,
    );
    await assert.rejects(db.query(`INSERT INTO runs (user_id, bot_id, trigger_kind) VALUES ($2, $1, 'carrier-pigeon')`, [again.id, user.id]), /check/i);

    // Deleting a user removes everything they own.
    await db.query(`DELETE FROM users WHERE id = $1`, [user.id]);
    assert.equal((await one(`SELECT count(*)::int AS n FROM bots`)).n, 0);
    assert.equal((await one(`SELECT count(*)::int AS n FROM runs`)).n, 0);
  } finally {
    await db.close();
  }
});

test('bot_connections only links a bot to a connection of the same user', async () => {
  const db = await openTestDb();
  try {
    await migrateUp(db);
    const one = async (sql, params) => (await db.query(sql, params)).rows[0];
    const ada = await one(`INSERT INTO users (display_name) VALUES ('ada') RETURNING id`);
    const bob = await one(`INSERT INTO users (display_name) VALUES ('bob') RETURNING id`);
    const adaBot = await one(`INSERT INTO bots (user_id, name) VALUES ($1, 'inbox') RETURNING id`, [ada.id]);
    const adaConn = await one(`INSERT INTO connections (user_id, provider, secret_ref) VALUES ($1, 'google', 'vault:a') RETURNING id`, [ada.id]);
    const bobConn = await one(`INSERT INTO connections (user_id, provider, secret_ref) VALUES ($1, 'google', 'vault:b') RETURNING id`, [bob.id]);

    await db.query(`INSERT INTO bot_connections (user_id, bot_id, connection_id) VALUES ($1, $2, $3)`, [ada.id, adaBot.id, adaConn.id]);
    // Ada's bot with Bob's connection: rejected whichever owner the row claims.
    for (const owner of [ada.id, bob.id]) {
      await assert.rejects(
        db.query(`INSERT INTO bot_connections (user_id, bot_id, connection_id) VALUES ($1, $2, $3)`, [owner, adaBot.id, bobConn.id]),
        /foreign key/i,
      );
    }
    assert.equal((await one(`SELECT count(*)::int AS n FROM bot_connections`)).n, 1);
  } finally {
    await db.close();
  }
});

test('runs and usage only reference rows of the same bot / user; deletes clear just the reference', async () => {
  const db = await openTestDb();
  try {
    await migrateUp(db);
    const one = async (sql, params) => (await db.query(sql, params)).rows[0];
    const count = async (sql, params) => (await one(sql, params)).n;
    const ada = await one(`INSERT INTO users (display_name) VALUES ('ada') RETURNING id`);
    const bob = await one(`INSERT INTO users (display_name) VALUES ('bob') RETURNING id`);
    const inbox = await one(`INSERT INTO bots (user_id, name) VALUES ($1, 'inbox') RETURNING id`, [ada.id]);
    const prices = await one(`INSERT INTO bots (user_id, name) VALUES ($1, 'prices') RETURNING id`, [ada.id]);
    const bobBot = await one(`INSERT INTO bots (user_id, name) VALUES ($1, 'mail') RETURNING id`, [bob.id]);
    const pricesWatch = await one(`INSERT INTO triggers (bot_id, kind) VALUES ($1, 'watch') RETURNING id`, [prices.id]);
    const inboxDaily = await one(`INSERT INTO triggers (bot_id, kind) VALUES ($1, 'schedule') RETURNING id`, [inbox.id]);

    // runs: user must own the bot; trigger must be the same bot's.
    const insertRun = (userId, botId, triggerId) =>
      db.query(`INSERT INTO runs (user_id, bot_id, trigger_id, trigger_kind) VALUES ($1, $2, $3, 'schedule') RETURNING id`, [userId, botId, triggerId]);
    const run = (await insertRun(ada.id, inbox.id, inboxDaily.id)).rows[0];
    await assert.rejects(insertRun(ada.id, inbox.id, pricesWatch.id), /foreign key/i, 'trigger of another bot');
    await assert.rejects(insertRun(bob.id, inbox.id, null), /foreign key/i, 'run claims a user who does not own the bot');

    // usage_events: bot and run must belong to the user being charged.
    const insertUsage = (userId, botId, runId) =>
      db.query(`INSERT INTO usage_events (user_id, bot_id, run_id, kind, quantity) VALUES ($1, $2, $3, 'model_tokens', 10)`, [userId, botId, runId]);
    await insertUsage(ada.id, inbox.id, run.id);
    await insertUsage(ada.id, null, null);
    await assert.rejects(insertUsage(bob.id, inbox.id, null), /foreign key/i, 'charge bob for ada\'s bot');
    await assert.rejects(insertUsage(bob.id, bobBot.id, run.id), /foreign key/i, 'charge bob for ada\'s run');
    await assert.rejects(insertUsage(bob.id, null, run.id), /foreign key/i, 'charge bob for ada\'s run, no bot');

    // Deleting the trigger keeps the run (and its bot) and clears only trigger_id.
    await db.query(`DELETE FROM triggers WHERE id = $1`, [inboxDaily.id]);
    const after = await one(`SELECT bot_id, trigger_id FROM runs WHERE id = $1`, [run.id]);
    assert.deepEqual(after, { bot_id: inbox.id, trigger_id: null });

    // Deleting the bot deletes its runs; usage rows stay, charged to the same user, with references cleared.
    await db.query(`DELETE FROM bots WHERE id = $1`, [inbox.id]);
    assert.equal(await count(`SELECT count(*)::int AS n FROM runs`), 0);
    const usage = (await db.query(`SELECT user_id, bot_id, run_id FROM usage_events ORDER BY id`)).rows;
    assert.deepEqual(usage, [
      { user_id: ada.id, bot_id: null, run_id: null },
      { user_id: ada.id, bot_id: null, run_id: null },
    ]);
  } finally {
    await db.close();
  }
});

test('appliedVersions is read-only: no ledger means nothing applied, and none is created', async () => {
  const db = await openTestDb();
  try {
    assert.deepEqual(await appliedVersions(db), []);
    assert.deepEqual(await tableNames(db), []);
  } finally {
    await db.close();
  }
});

test('CHECK lists in the schema match the constants in @archie/core', async () => {
  const sql = await readFile(path.join(MIGRATIONS_DIR, '0001_init.up.sql'), 'utf8');
  const checkList = (column) => {
    const m = new RegExp(`${column}\\s+IN \\(([^)]*)\\)`).exec(sql);
    assert.ok(m, `no CHECK list for ${column}`);
    return m[1].split(',').map((s) => s.trim().replace(/^'|'$/g, ''));
  };
  const places = await readFile(path.join(MIGRATIONS_DIR, '0054_page_chat.up.sql'), 'utf8');
  const lists = [...places.matchAll(/surface IN \(([^)]*)\)/g)].map((m) => m[1].replaceAll("'", '').split(', '));
  assert.deepEqual(lists, [[...SURFACES], [...SURFACES]], 'identities and threads');
  assert.deepEqual(checkList('surface'), [...SIGN_IN_SURFACES], 'as it began, and as connect_links still is');
  const rules = await readFile(path.join(MIGRATIONS_DIR, '0079_rules.up.sql'), 'utf8');
  const kinds = [...rules.matchAll(/CHECK \((?:trigger_)?kind IN \(([^)]*)\)/g)].map((m) => m[1].replaceAll("'", '').split(', '));
  assert.deepEqual(kinds, [[...TRIGGER_KINDS], [...TRIGGER_KINDS]], 'triggers and runs');
  assert.deepEqual(checkList('status'), ['active', 'revoked', 'error']); // connections.status (first match)
  assert.match(sql, new RegExp(`status IN \\(${RUN_STATUSES.map((s) => `'${s}'`).join(', ')}\\)`));
  assert.match(sql, new RegExp(`kind IN \\(${USAGE_KINDS.map((s) => `'${s}'`).join(', ')}\\)`));
});

test('0054: undone, it takes what was said on archie\'s own page and leaves the rest', async () => {
  const db = await openTestDb();
  try {
    await migrateUp(db);
    const { rows: [user] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
    const { rows: [bot] } = await db.query("INSERT INTO bots (user_id, name, job) VALUES ($1, 'a', 'x') RETURNING id", [user.id]);
    const account = (surface, who, at = '') => db.query('INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, $2, $3, $4)', [user.id, surface, at, who]);
    for (const [surface, who, at] of [['web', 'U1'], ['web', user.id, 'T1'], ['imessage', '1']]) await assert.rejects(account(surface, who, at), { code: '23514' }, surface);
    await assert.rejects(db.query("INSERT INTO connect_links (token_hash, surface, external_user_id, expires_at) VALUES ('h', 'web', $1, now())", [user.id]), { code: '23514' });
    for (const [surface, who, at] of [['slack', 'U1', 'T1'], ['web', user.id]]) {
      await account(surface, who, at);
      await db.query("INSERT INTO threads (surface, workspace_id, channel_id, thread_id, user_id, bot_id) VALUES ($1, '', 'c', 't', $2, $3)", [surface, user.id, bot.id]);
    }
    await migrateDown(db, { steps: (await listMigrations()).filter((m) => m.version >= '0054').length });
    for (const table of ['identities', 'threads']) assert.deepEqual((await db.query(`SELECT surface FROM ${table}`)).rows, [{ surface: 'slack' }], table);
    await assert.rejects(account('web', user.id), { code: '23514' });
    await migrateUp(db);
    await account('web', user.id);
  } finally { await db.close(); }
});

test('0005: bots there are get their owner as home, one set already stays, and it can be undone', async () => {
  const db = await openTestDb();
  try {
    await migrateUp(db);
    const later = (await listMigrations()).filter((m) => m.version >= '0005').length;
    await migrateDown(db, { steps: later });
    const { rows: [user] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
    await db.query(`INSERT INTO identities (user_id, surface, workspace_id, external_user_id, created_at)
      VALUES ($1, 'discord', '', '123456', now()), ($1, 'slack', 'T1', 'U1', now() - interval '1 day')`, [user.id]);
    await db.query(`INSERT INTO bots (user_id, name, job, home_channel) VALUES ($1, 'a', 'x', NULL), ($1, 'b', 'x', '{"channelId":"C1"}')`, [user.id]);
    const homes = async () => (await db.query('SELECT home_channel AS h FROM bots ORDER BY name')).rows.map((r) => r.h);
    await migrateUp(db);
    assert.deepEqual(await homes(), [{ surface: 'slack', workspaceId: 'T1', externalUserId: 'U1' }, { channelId: 'C1' }]);
    assert.equal((await db.query('SELECT time_zone FROM users')).rows[0].time_zone, null);
    await migrateDown(db, { steps: later });
    assert.deepEqual(await homes(), [null, { channelId: 'C1' }]);
  } finally {
    await db.close();
  }
});

test('migrator: a failing migration rolls back and is not recorded', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'archie-mig-'));
  await writeFile(path.join(dir, '0001_ok.up.sql'), 'CREATE TABLE a (id int);');
  await writeFile(path.join(dir, '0001_ok.down.sql'), 'DROP TABLE a;');
  await writeFile(path.join(dir, '0002_bad.up.sql'), 'CREATE TABLE b (id int); SELECT no_such_function();');
  await writeFile(path.join(dir, '0002_bad.down.sql'), 'DROP TABLE b;');
  const db = await openTestDb();
  try {
    await assert.rejects(migrateUp(db, { dir }), /no_such_function/);
    assert.deepEqual(await appliedVersions(db), ['0001']);
    assert.deepEqual(await tableNames(db), ['a', 'schema_migrations']);
  } finally {
    await db.close();
  }
});

test('migrator: refuses a migration without a down file', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'archie-mig-'));
  await writeFile(path.join(dir, '0001_only_up.up.sql'), 'SELECT 1;');
  await assert.rejects(listMigrations(dir), /needs both/);
});

test('0085 takes what nobody knows any more as known: a folder somebody had, and what runs from before had_mail read', async () => {
  const db = await openTestDb();
  try {
    await migrateUp(db);
    const to = (await listMigrations()).filter((m) => m.version >= '0085').length;
    const one = async (sql, params) => (await db.query(sql, params)).rows[0];
    const person = async (disk) => {
      const { id } = await one('INSERT INTO users (shared_disk_id) VALUES ($1) RETURNING id', [disk]);
      const bots = [];
      for (const name of ['a', 'b']) bots.push((await one('INSERT INTO bots (user_id, name) VALUES ($1, $2) RETURNING id', [id, name])).id);
      return { id, bots };
    };
    const [had, never] = [await person('dsk-1'), await person(null)];
    await db.query("UPDATE schema_migrations SET applied_at = applied_at + interval '1 day' WHERE version = '0076'"); // it is 0071 that counts
    // When each bot's one run was, from when 0071 was set up.
    const when = { before: ['-2 days', '-47 hours'], across: ['-5 minutes', '5 seconds'], between: ['1 second', '2 seconds'], after: ['3 days', '4 days'], going: ['-1 minute', null], none: null };
    for (const [name, at] of Object.entries(when)) {
      const bot = (await one('INSERT INTO bots (user_id, name) VALUES ($1, $2) RETURNING id', [never.id, name])).id;
      if (at) await db.query(`INSERT INTO runs (bot_id, user_id, trigger_kind, status, created_at, finished_at) SELECT $1, $2, 'message', 'succeeded', applied_at + $3::interval, applied_at + $4::interval
        FROM schema_migrations WHERE version = '0071'`, [bot, never.id, ...at]);
    }
    const again = async () => { await migrateDown(db, { steps: to }); await migrateUp(db); };
    const unknown = async () => (await db.query('SELECT name FROM bots WHERE user_id = $1 AND mail_unknown ORDER BY name', [never.id])).rows.map((r) => r.name);

    await again();
    const shared = async (p) => (await one('SELECT count(*)::int AS n FROM folder_bots_ever x JOIN folder_bots_ever y USING (folder_id) WHERE x.bot_id = $1 AND y.bot_id = $2', p.bots)).n > 0;
    assert.deepEqual([await shared(had), await shared(never)], [true, false]);
    assert.deepEqual(await unknown(), ['across', 'after', 'between', 'going'], 'each that ran since Gmail, however close the steps were, and none that was over before');
    assert.equal((await one('SELECT count(*)::int AS n FROM runs WHERE had_mail')).n, 0, 'which is not the same as known');
  } finally {
    await db.close();
  }
});
