import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { RUNTIME_RIGHTS, RUNTIME_ROLES, connect, migrateUp, runtimeLayoutSql } from '@archie/db';
import { checkRights, expected, ownAppRows } from '../live-rights.js';
import { describeFailure } from '../hosting-reason.js';
import { loginsOnStart, retireLaunchLogins } from '../runtime-logins.js';

const testDb = process.env.TEST_DATABASE_URL;
const real = { skip: !testDb && 'needs TEST_DATABASE_URL (a real server)', timeout: 90_000 };
const quiet = () => {};

/** A database of its own: the group roles are the server's, so other tests' schemas would count as more than the layout gives. */
async function database(t) {
  const name = `archie_rights_${randomBytes(6).toString('hex')}`;
  const server = await connect(testDb);
  await server.query(`CREATE DATABASE ${name}`);
  const url = new URL(testDb);
  url.pathname = `/${name}`;
  const adminUrl = url.toString();
  const db = await connect(adminUrl);
  t.after(async () => {
    try { await retireLaunchLogins({ adminUrl, log: quiet }); } finally {
      await db.close();
      await server.query(`DROP DATABASE ${name} WITH (FORCE)`);
      await server.close();
    }
  });
  await migrateUp(db);
  const urls = await loginsOnStart({ adminUrl, limits: { attempts: 1, connectTimeoutMs: 10_000, workTimeoutMs: 30_000, closeTimeoutMs: 2000, waitMs: 0 }, log: quiet });
  return { db, logins: Object.fromEntries(Object.entries(urls).map(([k, u]) => [k, new URL(u).username])) };
}

test('the rights a check compares with cannot be changed by who reads them, all the way down', () => {
  const before = runtimeLayoutSql();
  assert.throws(() => { RUNTIME_RIGHTS.reads.gateway.users.push('email'); }, TypeError);
  assert.throws(() => { RUNTIME_RIGHTS.writes.gateway.users = 'IUD'; }, TypeError);
  assert.throws(() => { RUNTIME_RIGHTS.noRead.worker.length = 0; }, TypeError);
  assert.throws(() => { RUNTIME_RIGHTS.columnUpdates.worker.users.sort(); }, TypeError);
  assert.equal(runtimeLayoutSql(), before);
});

test('what is expected of the gateway names no secret table, and of the others no managed Slack one', () => {
  const gateway = expected('gateway');
  for (const table of ['discord_secrets', 'connection_secrets', 'tool_approvals', 'web_sessions']) {
    assert.deepEqual([gateway.table(table, 'r'), gateway.column(table, 'id', 'r')], [[], []], table);
  }
  assert.deepEqual(gateway.column('users', 'created_at', 'r'), ['UPDATE'], 'the lock\'s column, not readable');
  assert.deepEqual(expected('web').table('slack_managed_x', 'r'), []);
  assert.deepEqual(expected('worker').table('web_sessions', 'r'), []);
});

test('live logins that a start made can do exactly the layout; one right more or less is found, whoever it comes through', real, async (t) => {
  const { db, logins } = await database(t);
  await checkRights(db, logins);
  const l = logins;
  const role = RUNTIME_ROLES;
  await db.query('CREATE SCHEMA elsewhere');
  await db.query('CREATE TABLE elsewhere.notes (id serial)');
  await db.query("CREATE FUNCTION open_door() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'");
  await db.query('REVOKE ALL ON FUNCTION open_door() FROM PUBLIC');
  await db.query("CREATE FUNCTION plain() RETURNS int LANGUAGE sql AS 'SELECT 1'");
  await db.query('CREATE ROLE rights_extra NOLOGIN');
  t.after(() => db.query('DROP ROLE IF EXISTS rights_extra').catch(quiet));
  await checkRights(db, l); // none of that opens anything
  const cases = [
    // [what is wrong, how it is put right, program, part]
    [`GRANT SELECT ON discord_secrets TO ${role.gateway}`, `REVOKE SELECT ON discord_secrets FROM ${role.gateway}`, 'gateway', 'table'],
    ['GRANT SELECT (ref) ON discord_secrets TO PUBLIC', 'REVOKE SELECT (ref) ON discord_secrets FROM PUBLIC', 'gateway', 'column'],
    [`GRANT SELECT (home_disk_id) ON users TO "${l.gateway}"`, `REVOKE SELECT (home_disk_id) ON users FROM "${l.gateway}"`, 'gateway', 'column'],
    [`REVOKE SELECT (id) ON bots FROM ${role.gateway}`, `GRANT SELECT (id) ON bots TO ${role.gateway}`, 'gateway', 'column'],
    [`GRANT INSERT ON bot_discord_apps TO ${role.web}`, `REVOKE INSERT ON bot_discord_apps FROM ${role.web}`, 'web', 'table'],
    [`GRANT SELECT ON web_sessions TO ${role.worker}`, `REVOKE SELECT ON web_sessions FROM ${role.worker}`, 'worker', 'table'],
    [`GRANT UPDATE (deleting_at) ON users TO ${role.worker}`, `REVOKE UPDATE (deleting_at) ON users FROM ${role.worker}`, 'worker', 'column'],
    [`GRANT TRUNCATE ON runs TO ${role.web}`, `REVOKE TRUNCATE ON runs FROM ${role.web}`, 'web', 'table'],
    [`GRANT SELECT ON runs TO ${role.web} WITH GRANT OPTION`, `REVOKE GRANT OPTION FOR SELECT ON runs FROM ${role.web}`, 'web', 'table'],
    // The same rights as the layout's, with the right to hand them on.
    [`GRANT SELECT (id) ON bots TO ${role.gateway} WITH GRANT OPTION`, `REVOKE GRANT OPTION FOR SELECT (id) ON bots FROM ${role.gateway}`, 'gateway', 'column'],
    [`GRANT USAGE ON SEQUENCE connections_gen_seq TO ${role.web} WITH GRANT OPTION`, `REVOKE GRANT OPTION FOR USAGE ON SEQUENCE connections_gen_seq FROM ${role.web}`, 'web', 'sequence'],
    [`GRANT EXECUTE ON FUNCTION discord_app_mark_told(uuid, integer) TO ${role.gateway} WITH GRANT OPTION`, `REVOKE GRANT OPTION FOR EXECUTE ON FUNCTION discord_app_mark_told(uuid, integer) FROM ${role.gateway}`, 'gateway', 'routine'],
    [`GRANT EXECUTE ON FUNCTION plain() TO ${role.worker} WITH GRANT OPTION`, `REVOKE ALL ON FUNCTION plain() FROM ${role.worker}`, 'worker', 'routine'],
    [`GRANT USAGE ON SCHEMA public TO ${role.web} WITH GRANT OPTION`, `REVOKE GRANT OPTION FOR USAGE ON SCHEMA public FROM ${role.web}`, 'web', 'schema'],
    ['GRANT SELECT ON elsewhere.notes TO PUBLIC', 'REVOKE SELECT ON elsewhere.notes FROM PUBLIC', 'gateway', 'table'],
    ['GRANT USAGE ON SEQUENCE elsewhere.notes_id_seq TO PUBLIC', 'REVOKE USAGE ON SEQUENCE elsewhere.notes_id_seq FROM PUBLIC', 'gateway', 'sequence'],
    [`GRANT USAGE ON SEQUENCE discord_app_generation TO ${role.web}`, `REVOKE USAGE ON SEQUENCE discord_app_generation FROM ${role.web}`, 'web', 'sequence'],
    ['GRANT CREATE ON SCHEMA public TO PUBLIC', 'REVOKE CREATE ON SCHEMA public FROM PUBLIC', 'gateway', 'schema'],
    [`REVOKE USAGE ON SCHEMA public FROM ${role.web}, PUBLIC`, `GRANT USAGE ON SCHEMA public TO ${role.web}, PUBLIC`, 'web', 'schema'],
    [`DO $$ BEGIN EXECUTE format('GRANT CREATE ON DATABASE %I TO ${role.worker}', current_database()); END $$`, `DO $$ BEGIN EXECUTE format('REVOKE CREATE ON DATABASE %I FROM ${role.worker}', current_database()); END $$`, 'worker', 'database'],
    ['GRANT EXECUTE ON FUNCTION open_door() TO PUBLIC', 'REVOKE EXECUTE ON FUNCTION open_door() FROM PUBLIC', 'gateway', 'routine'],
    [`GRANT EXECUTE ON FUNCTION discord_secret_abandon(uuid, text) TO ${role.gateway}`, `REVOKE EXECUTE ON FUNCTION discord_secret_abandon(uuid, text) FROM ${role.gateway}`, 'gateway', 'routine'],
    [`REVOKE EXECUTE ON FUNCTION discord_app_mark_told(uuid, integer) FROM ${role.gateway}`, `GRANT EXECUTE ON FUNCTION discord_app_mark_told(uuid, integer) TO ${role.gateway}`, 'gateway', 'routine'],
    ['GRANT EXECUTE ON FUNCTION pg_read_file(text) TO PUBLIC', 'REVOKE EXECUTE ON FUNCTION pg_read_file(text) FROM PUBLIC', 'gateway', 'system'],
    [`GRANT SELECT ON pg_authid TO ${role.worker}`, `REVOKE SELECT ON pg_authid FROM ${role.worker}`, 'worker', 'system'],
    [`GRANT SET ON PARAMETER session_replication_role TO ${role.web}`, `REVOKE SET ON PARAMETER session_replication_role FROM ${role.web}`, 'web', 'parameter'],
    [`GRANT pg_read_all_data TO ${role.gateway}`, `REVOKE pg_read_all_data FROM ${role.gateway}`, 'gateway', 'member'],
    [`GRANT rights_extra TO "${l.web}"`, `REVOKE rights_extra FROM "${l.web}"`, 'web', 'member'],
    [`REVOKE ${role.web} FROM "${l.web}"`, `GRANT ${role.web} TO "${l.web}"`, 'web', 'member'],
    [`ALTER ROLE "${l.worker}" CREATEROLE`, `ALTER ROLE "${l.worker}" NOCREATEROLE`, 'worker', 'login'],
    [`ALTER ROLE "${l.web}" BYPASSRLS`, `ALTER ROLE "${l.web}" NOBYPASSRLS`, 'web', 'login'],
    [`ALTER ROLE "${l.web}" NOLOGIN`, `ALTER ROLE "${l.web}" LOGIN`, 'web', 'login'],
    [`ALTER FUNCTION plain() OWNER TO ${role.gateway}`, 'ALTER FUNCTION plain() OWNER TO CURRENT_USER', 'gateway', 'owner'],
  ];
  for (const [wrong, right, service, part] of cases) {
    await db.query(wrong);
    const error = await checkRights(db, l).then(() => assert.fail(`not found: ${wrong}`), (e) => e);
    assert.deepEqual([error.code, error.service, error.part], ['RIGHTS_DIFFER', service, part], wrong);
    assert.equal(describeFailure(error), `Reason: UNCODED (${service} ${part})`);
    await db.query(right);
    await checkRights(db, l).catch((e) => assert.fail(`not put right (${e.service} ${e.part} ${e.message}): ${right}`));
  }
  await assert.rejects(checkRights(db, { ...l, web: l.worker }), { code: 'RIGHTS_DIFFER', service: 'web' }, 'another program\'s login');
});

test('rows of an own Discord app are seen, also when a table is not there yet', real, async (t) => {
  const { db } = await database(t);
  assert.equal(await ownAppRows(db), false);
  await db.query("INSERT INTO gateway_copy_ack (runtime, holds, host, dir) VALUES (gen_random_uuid(), '{}', 'h', 'd')");
  assert.equal(await ownAppRows(db), true);
  await db.query('DROP TABLE gateway_copy_ack');
  assert.equal(await ownAppRows(db), false);
});
