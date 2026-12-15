import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { migrateUp, migrateDown, listMigrations, appliedVersions, MIGRATIONS_DIR } from '@archie/db';
import { TRIGGER_KINDS, RUN_STATUSES, SURFACES, USAGE_KINDS } from '@archie/core';
import { openTestDb, tableNames } from './helpers.js';

const TABLES = ['bot_connections', 'bots', 'connections', 'identities', 'runs', 'schema_migrations', 'triggers', 'usage_events', 'users'];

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

    await db.query(`INSERT INTO runs (bot_id, trigger_kind, status) VALUES ($1, 'message', 'running')`, [again.id]);
    await db.query(`INSERT INTO runs (bot_id, trigger_kind) VALUES ($1, 'message')`, [again.id]); // queued is fine
    await assert.rejects(
      db.query(`INSERT INTO runs (bot_id, trigger_kind, status) VALUES ($1, 'schedule', 'running')`, [again.id]),
      /unique|duplicate/i,
    );
    await assert.rejects(db.query(`INSERT INTO runs (bot_id, trigger_kind) VALUES ($1, 'carrier-pigeon')`, [again.id]), /check/i);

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
  assert.deepEqual(checkList('surface'), [...SURFACES]);
  assert.deepEqual(checkList('kind'), [...TRIGGER_KINDS]);
  assert.deepEqual(checkList('trigger_kind'), [...TRIGGER_KINDS]);
  assert.deepEqual(checkList('status'), ['active', 'revoked', 'error']); // connections.status (first match)
  assert.match(sql, new RegExp(`status IN \\(${RUN_STATUSES.map((s) => `'${s}'`).join(', ')}\\)`));
  assert.match(sql, new RegExp(`kind IN \\(${USAGE_KINDS.map((s) => `'${s}'`).join(', ')}\\)`));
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
