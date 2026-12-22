// Who may end an account: only account_deletion_finish, for the deletion its owner confirmed, under the live claim, after everything else is
// gone (Red Team, notes/security/2026-12-22-own-app-release-gates.md). Every statement here runs under a program's own role.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RUNTIME_ROLES, connect, migrateUp } from '@archie/db';
import { openTestDb } from '../../packages/db/test/helpers.js';
import { accountRoutes } from '../../apps/web/src/api/account.js';
import { createDeleteAccount } from '../../apps/worker/src/steps/delete-account.js';

const as = (db, service) => {
  const run = (fn) => db.transaction(async (tx) => { await tx.query(`SET LOCAL ROLE ${RUNTIME_ROLES[service]}`); return fn(tx); });
  return { query: (sql, params) => run((tx) => tx.query(sql, params)), transaction: run };
};
const denied = (promise, why) => assert.rejects(promise, { code: '42501' }, why);

async function start(t) {
  const db = await openTestDb();
  t.after(() => db.close());
  await migrateUp(db);
  const one = async (sql, params) => (await db.query(sql, params)).rows[0];
  const link = (name) => db.query("INSERT INTO connect_links (token_hash, surface, workspace_id, external_user_id, expires_at) VALUES ($1, 'slack', 'T1', $2, now() + interval '1 hour')", [`link-${name}`, name]);
  const person = async (name) => {
    const { id } = await one('INSERT INTO users (display_name) VALUES ($1) RETURNING id', [name]);
    await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'slack', 'T1', $2)", [id, name]);
    const bot = (await one("INSERT INTO bots (user_id, name) VALUES ($1, 'notes') RETURNING id", [id])).id;
    await db.query("INSERT INTO bot_discord_apps (bot_id, user_id, app_id, bot_user_id, app_name, version) VALUES ($1, $2, $3, $3, 'App', nextval('discord_app_generation'))", [bot, id, name === 'ada' ? '111' : '222']);
    await db.query("INSERT INTO discord_secrets (ref, user_id, state) VALUES ($1, $2, 'active')", [`tok-${name}`, id]);
    await link(name);
    return { id, bot, name };
  };
  const [ada, bob] = [await person('ada'), await person('bob')];
  const web = as(db, 'web'); const worker = as(db, 'worker');
  const confirm = async (who) => {
    assert.deepEqual(await accountRoutes['POST /api/account/delete'](who.id, { confirm: 'delete my account', chats: [{ surface: 'slack', workspaceId: 'T1', id: who.name }] }, { db: web }), { deleting: true });
    await link(who.name); // confirming removed the first; this one was asked for after it
  };
  // As the worker takes a chore.
  const take = async (who, lease = '10 minutes') => (await worker.query(`UPDATE chores SET status = 'running', claim_id = gen_random_uuid(), lease_until = clock_timestamp() + $2::interval, attempts = attempts + 1
    WHERE user_id = $1 AND kind = 'delete_user' RETURNING *`, [who.id, lease])).rows[0];
  const ask = async (routine, user, chore, claim) => (await worker.query(`SELECT ${routine}($1, $2, $3) AS r`, [user, chore, claim])).rows[0].r;
  const finish = (job, who = job.user_id) => ask('account_deletion_finish', who, job.id, job.claim_id);
  const there = async (who) => !!(await one('SELECT 1 FROM users WHERE id = $1', [who.id]));
  const whole = async (who) => { // nothing of this person changed
    assert.ok(await there(who));
    assert.deepEqual(await one("SELECT a.status, s.state, s.closed, (SELECT count(*)::int FROM connect_links WHERE external_user_id = $2) AS links FROM bot_discord_apps a, discord_secrets s WHERE a.user_id = $1 AND s.user_id = $1", [who.id, who.name]),
      { status: 'ok', state: 'active', closed: false, links: 1 });
  };
  return { db, one, ada, bob, web, worker, confirm, take, ask, finish, there, whole };
}

test('the worker has no way of its own to delete an account, to mark one for deletion or to make up a deletion', async (t) => {
  const f = await start(t);
  await f.confirm(f.bob); // a real deletion, of someone else
  const job = await f.take(f.bob);
  for (const sql of ['DELETE FROM users', 'DELETE FROM users WHERE id = $1']) await denied(f.worker.query(sql, sql.includes('$1') ? [f.ada.id] : []), sql);
  for (const sql of ['UPDATE users SET deleting_at = now() WHERE id = $1', 'UPDATE users SET deleting_at = NULL WHERE id = $1', 'UPDATE users SET id = gen_random_uuid() WHERE id = $1', 'UPDATE chores SET user_id = $1',
    "INSERT INTO chores (user_id, kind, args, tell) VALUES ($1, 'delete_user', '{}', '{}')",
    `SELECT confirm_account_deletion($1, '[{"surface":"slack","workspaceId":"T1","id":"ada"}]')`, 'SELECT begin_account_deletion($1)',
    'SELECT discord_apps_drop($1, NULL)', 'SELECT discord_secrets_close_user($1)', 'SELECT * FROM discord_secrets_close($1, 0)', "SELECT discord_secrets_finish($1, '{}'::text[])"]) {
    await denied(f.worker.query(sql, [f.ada.id]), sql);
  }
  await denied(f.worker.query("UPDATE chores SET kind = 'delete_user'"));
  await denied(f.worker.query('SELECT account_deletion_live($1, $2, $3)', [f.bob.id, job.id, job.claim_id]));
  for (const service of ['web', 'gateway']) {
    for (const routine of ['live', 'unlink', 'close', 'finish']) await denied(as(f.db, service).query(`SELECT account_deletion_${routine}($1, $2, $3)`, [f.bob.id, job.id, job.claim_id]), `${service} ${routine}`);
    await denied(as(f.db, service).query('DELETE FROM users WHERE id = $1', [f.ada.id]), service);
  }
  // One bot's app at a time, and nothing without a bot.
  await f.worker.query('SELECT discord_bot_unlink($1, NULL)', [f.ada.id]);
  await f.worker.query('SELECT discord_bot_unlink($1, $2)', [f.ada.id, f.bob.bot]);
  await f.whole(f.ada);
  assert.equal((await f.one('SELECT status FROM bot_discord_apps WHERE bot_id = $1', [f.bob.bot])).status, 'ok');
});

test('every step refuses another owner, a forged claim, an old claim, an expired lease, a chore of another kind and an account nobody confirmed', async (t) => {
  const f = await start(t);
  await f.confirm(f.ada);
  const old = await f.take(f.ada);
  const job = await f.take(f.ada);
  const other = (await f.one("INSERT INTO chores (user_id, kind, args, tell, status, claim_id, lease_until) VALUES ($1, 'delete_bot', '{}', '{}', 'running', gen_random_uuid(), now() + interval '1 hour') RETURNING *", [f.bob.id]));
  const [none] = [crypto.randomUUID()];
  const cases = {
    'another owner': [f.bob.id, job.id, job.claim_id], 'a forged claim': [f.ada.id, job.id, none], 'a claim that was replaced': [f.ada.id, old.id, old.claim_id], 'no such chore': [f.ada.id, none, job.claim_id],
    'another kind of chore': [f.bob.id, other.id, other.claim_id], 'no claim': [f.ada.id, job.id, null], 'no chore': [f.ada.id, null, job.claim_id], 'no owner': [null, job.id, job.claim_id],
  };
  const refuses = async (why, args) => {
    assert.equal(await f.ask('account_deletion_unlink', ...args), false, `unlink: ${why}`);
    assert.equal(await f.ask('account_deletion_close', ...args), false, `close: ${why}`);
    assert.equal(await f.ask('account_deletion_finish', ...args), 'not_live', `finish: ${why}`);
    await f.whole(f.ada); await f.whole(f.bob);
  };
  for (const [why, args] of Object.entries(cases)) await refuses(why, args);
  const mine = [f.ada.id, job.id, job.claim_id];
  await f.worker.query("UPDATE chores SET lease_until = clock_timestamp() - interval '1 second' WHERE id = $1", [job.id]);
  await refuses('the lease is over', mine);
  await f.worker.query("UPDATE chores SET lease_until = NULL WHERE id = $1", [job.id]);
  await refuses('no lease', mine);
  for (const status of ['queued', 'done', 'failed']) {
    await f.worker.query("UPDATE chores SET lease_until = clock_timestamp() + interval '1 hour', status = $2 WHERE id = $1", [job.id, status]);
    await refuses(`the chore is ${status}`, mine);
  }
  await f.worker.query("UPDATE chores SET status = 'running' WHERE id = $1", [job.id]);
  await f.db.query('UPDATE users SET deleting_at = NULL WHERE id = $1', [f.ada.id]);
  await refuses('the account is not marked for deletion', mine);
});

test('an account stays while anything of it is left, and each thing left is named; then only that account goes', async (t) => {
  const f = await start(t);
  await f.confirm(f.ada);
  const job = await f.take(f.ada);
  const u = [f.ada.id];
  const stays = async (result, why) => { assert.equal(await f.finish(job), result, why); assert.ok(await f.there(f.ada), why); };
  await stays('secrets', 'the app is linked and its token name open');
  assert.equal(await f.ask('account_deletion_unlink', f.ada.id, job.id, job.claim_id), true);
  await stays('secrets', 'the token name is open');
  assert.equal(await f.ask('account_deletion_close', f.ada.id, job.id, job.claim_id), true);
  for (const [why, result, put, undo] of [
    ['a sandbox', 'resources', "UPDATE users SET sandbox_id = 's' WHERE id = $1", 'UPDATE users SET sandbox_id = NULL WHERE id = $1'],
    ['a home disk', 'resources', "UPDATE users SET home_disk_id = 'h' WHERE id = $1", 'UPDATE users SET home_disk_id = NULL WHERE id = $1'],
    ['a profile disk', 'resources', "UPDATE users SET profile_disk_id = 'p' WHERE id = $1", 'UPDATE users SET profile_disk_id = NULL WHERE id = $1'],
    ['a bot\'s disk', 'resources', "UPDATE bots SET disk_id = 'd' WHERE user_id = $1", 'UPDATE bots SET disk_id = NULL WHERE user_id = $1'],
    ['a change under way', 'resources', "INSERT INTO user_locks (user_id, change_id, change_until) VALUES ($1, gen_random_uuid(), now() + interval '1 minute')", 'DELETE FROM user_locks WHERE user_id = $1'],
    ['a change nobody answered', 'resources', "INSERT INTO user_locks (user_id, busy_id, busy_until) VALUES ($1, gen_random_uuid(), now() - interval '1 minute')", 'DELETE FROM user_locks WHERE user_id = $1'],
    ['a run at work', 'resources', "INSERT INTO user_locks (user_id, runs) VALUES ($1, jsonb_build_object('r', extract(epoch FROM now()) * 1000 + 60000))", 'DELETE FROM user_locks WHERE user_id = $1'],
    ['an open tool secret', 'secrets', "INSERT INTO connection_secrets (ref, user_id) VALUES ('tool', $1)", 'UPDATE connection_secrets SET closed = true WHERE user_id = $1'],
    ['a copy that may hold the tokens', 'copy', "INSERT INTO gateway_copy_ack (runtime, holds) VALUES ('r1', ARRAY[$1::uuid])", "UPDATE gateway_copy_ack SET holds = '{}' WHERE $1 = ANY (holds)"],
  ]) {
    await f.db.query(put, u); await stays(result, why); await f.db.query(undo, u);
  }
  await f.db.query("INSERT INTO gateway_copy_ack (runtime, holds) VALUES ('r2', ARRAY[$1::uuid])", [f.bob.id]); // someone else's
  assert.equal(await f.finish(job), 'gone');
  assert.equal(await f.there(f.ada), false);
  assert.equal(await f.one("SELECT 1 FROM connect_links WHERE external_user_id = 'ada'"), undefined);
  await f.whole(f.bob);
  assert.equal(await f.finish(job), 'not_live', 'and once');
});

test('the usual path: the owner confirms on the web, the worker deletes; a copy that still holds the tokens stops it until it is cleared', async (t) => {
  const f = await start(t);
  await f.db.query("INSERT INTO gateway_copy_ack (runtime, holds) VALUES ('r1', ARRAY[$1::uuid, $2::uuid])", [f.ada.id, f.bob.id]);
  await f.confirm(f.ada);
  const said = []; const erased = [];
  const remove = createDeleteAccount({ db: f.worker, provisioner: { async settle() {}, async deleteUser() {} }, vault: { async delete() {} }, discordVault: { async delete(ref) { erased.push(ref); } },
    tell: async (_who, text) => said.push(text), copyWaitMs: 40, copyPollMs: 20 });
  await remove(await f.take(f.ada), { check: async () => {} });
  assert.ok(await f.there(f.ada)); assert.deepEqual(said, []);
  assert.deepEqual(await f.one("SELECT status, claim_id FROM chores WHERE kind = 'delete_user'"), { status: 'queued', claim_id: null }, 'tried again later');
  await f.db.query('UPDATE gateway_copy_ack SET holds = ARRAY[$1::uuid]', [f.bob.id]);
  await remove(await f.take(f.ada), { check: async () => {} });
  assert.equal(await f.there(f.ada), false);
  assert.deepEqual([said, [...new Set(erased)]], [['Your archie account is gone.'], ['tok-ada']]);
  await f.whole(f.bob);
});

test('a final step that waited for a lock past its lease removes nothing', { skip: !process.env.TEST_DATABASE_URL && 'needs TEST_DATABASE_URL (a real server)', timeout: 30_000 }, async (t) => {
  const f = await start(t);
  await f.confirm(f.ada);
  const job = await f.take(f.ada, '1 second');
  const holder = await connect(process.env.TEST_DATABASE_URL);
  try {
    await holder.exec(`SET search_path TO ${f.db.schema}`);
    await holder.exec('BEGIN');
    await holder.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [f.ada.id]);
    const answer = f.finish(job);
    await new Promise((done) => { setTimeout(done, 1500); });
    await holder.exec('COMMIT');
    assert.equal(await answer, 'not_live');
    await f.whole(f.ada);
  } finally { await holder.close(); }
});
