// Builder's own checks for the scoped-login layout (QA's acceptance tests are in runtime-roles.test.js).
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RUNTIME_ROLES, RUNTIME_WRITES, RUNTIME_ROUTINES, runtimeLayoutSql, runtimeRoutinesSql, migrateUp, applyRuntimeLayout, requireRuntimeLogin } from '@archie/db';
import { openTestDb } from '../../packages/db/test/helpers.js';

const migrated = async () => { const db = await openTestDb(); await migrateUp(db); return db; };

test('migration 0025 is exactly the routines and the layout that runtime.js builds', () => {
  const file = readFileSync('packages/db/migrations/0025_runtime_roles.up.sql', 'utf8');
  assert.ok(file.endsWith(`${runtimeRoutinesSql()}\n${runtimeLayoutSql()}`), 'regenerate 0025 from runtimeRoutinesSql() and runtimeLayoutSql()');
});

test('every declared write is a real grant, and every grant is declared', async () => {
  const db = await migrated();
  try {
    for (const [service, tables] of Object.entries(RUNTIME_WRITES)) {
      const { rows } = await db.query(`SELECT c.relname FROM pg_class c WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind = 'r'
        AND (has_table_privilege($1, c.oid, 'INSERT') OR has_table_privilege($1, c.oid, 'DELETE') OR has_any_column_privilege($1, c.oid, 'UPDATE')) ORDER BY 1`, [RUNTIME_ROLES[service]]);
      assert.deepEqual(rows.map((r) => r.relname), [...tables].sort(), `${service}: the writes it has are the writes it declares`);
    }
  } finally { await db.close(); }
});

test('the programs have no right on the Discord own-app tables beyond the gateway status reports; the routines do the writing', async () => {
  const db = await migrated();
  try {
    for (const service of ['web', 'worker']) {
      for (const table of ['bot_discord_apps', 'discord_secrets']) {
        for (const privilege of ['INSERT', 'DELETE']) assert.equal((await db.query('SELECT has_table_privilege($1, $2::regclass, $3) AS ok', [RUNTIME_ROLES[service], table, privilege])).rows[0].ok, false, `${service} ${privilege} ${table}`);
        assert.equal((await db.query("SELECT has_any_column_privilege($1, $2::regclass, 'UPDATE') AS ok", [RUNTIME_ROLES[service], table])).rows[0].ok, false, `${service} UPDATE ${table}`);
      }
    }
    for (const [signature, services] of Object.entries(RUNTIME_ROUTINES)) {
      for (const service of Object.keys(RUNTIME_ROLES)) {
        const { rows } = await db.query('SELECT has_function_privilege($1, $2::regprocedure, \'EXECUTE\') AS ok', [RUNTIME_ROLES[service], signature]);
        assert.equal(rows[0].ok, services.includes(service), `${service} execute ${signature}`);
      }
      const { rows } = await db.query("SELECT has_function_privilege('public', $1::regprocedure, 'EXECUTE') AS pub, p.prosecdef, p.proconfig FROM pg_proc p WHERE p.oid = $1::regprocedure", [signature]);
      assert.equal(rows[0].pub, false, `PUBLIC cannot execute ${signature}`);
      assert.equal(rows[0].prosecdef, true);
      assert.ok(rows[0].proconfig?.some((c) => /^search_path=pg_catalog, .*pg_temp$/.test(c)), `${signature} pins its search path`);
    }
  } finally { await db.close(); }
});

test('the Discord routines do what the programs\' own SQL did: attach, rotate, drop, sweep', async () => {
  const db = await migrated();
  try {
    const user = crypto.randomUUID(); const bot = crypto.randomUUID();
    await db.query('INSERT INTO users (id, display_name) VALUES ($1, $2)', [user, 'u']);
    await db.query('INSERT INTO bots (id, user_id, name) VALUES ($1, $2, $3)', [bot, user, 'b']);
    const ref = (gen) => `discord/${user}/${bot}/111/${gen}`;
    const gen = async () => (await db.query("SELECT nextval('discord_app_generation')::int AS g")).rows[0].g;
    const attach = async (g, was, old) => (await db.query('SELECT discord_app_attach($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS n', [bot, user, '111', '222', 'App', false, g, was, ref(g), old])).rows[0].n;
    const g1 = await gen();
    assert.equal((await db.query('SELECT discord_secret_reserve($1, $2) AS ok', [user, ref(g1)])).rows[0].ok, true);
    assert.equal(await attach(g1, null, null), 1, 'first attach');
    assert.equal((await db.query('SELECT state FROM discord_secrets WHERE ref = $1', [ref(g1)])).rows[0].state, 'active');
    const g2 = await gen();
    await db.query('SELECT discord_secret_reserve($1, $2)', [user, ref(g2)]);
    assert.equal(await attach(g2, g1 + 5, ref(g1)), 0, 'a stale generation changes nothing');
    assert.equal(await attach(g2, g1, ref(g1)), 1, 'rotation');
    assert.equal((await db.query('SELECT state FROM discord_secrets WHERE ref = $1', [ref(g1)])).rows[0].state, 'retired');
    await db.query('SELECT discord_apps_drop($1, $2)', [user, bot]);
    const { rows: [app] } = await db.query('SELECT status, version FROM bot_discord_apps WHERE bot_id = $1', [bot]);
    assert.equal(app.status, 'disabled'); assert.ok(app.version > g2);
    const { rows: closed } = await db.query('SELECT ref FROM discord_secrets_close($1, 0)', [user]);
    assert.deepEqual(closed.map((r) => r.ref).sort(), [ref(g1), ref(g2)].sort());
    await db.query('SELECT discord_secrets_finish($1, $2::text[])', [user, closed.map((r) => r.ref)]);
    assert.equal(Number((await db.query('SELECT count(*) AS n FROM discord_secrets')).rows[0].n), 0);
    assert.equal(Number((await db.query('SELECT count(*) AS n FROM bot_discord_apps')).rows[0].n), 0);
  } finally { await db.close(); }
});

test('applyRuntimeLayout is safe to run twice and keeps the layout', async () => {
  const db = await migrated();
  try {
    await applyRuntimeLayout(db); await applyRuntimeLayout(db);
    const { rows } = await db.query('SELECT has_function_privilege($1, \'discord_apps_drop(uuid, uuid)\'::regprocedure, \'EXECUTE\') AS ok', [RUNTIME_ROLES.web]);
    assert.equal(rows[0].ok, true);
    await assert.rejects(requireRuntimeLogin(db, 'web'), /isolated/);
    await assert.rejects(requireRuntimeLogin(db, 'nobody'), /unknown runtime service/);
  } finally { await db.close(); }
});
