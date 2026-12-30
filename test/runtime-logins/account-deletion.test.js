// Who may end an account: only account_deletion_finish, for the deletion its owner confirmed, under the live claim, after everything else is
// gone (Red Team, notes/security/2026-12-22-own-app-release-gates.md). Every statement here runs under a program's own role.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RUNTIME_ROLES, connect, listMigrations, migrateDown, migrateUp } from '@archie/db';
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
  const take = async (who, lease = 600_000) => {
    const { rows: [job] } = await worker.query('SELECT * FROM account_deletion_take($1)', [lease]);
    assert.equal(job?.user_id, who.id);
    return job;
  };
  const expire = (job) => db.query("UPDATE chores SET lease_until = clock_timestamp() - interval '1 second' WHERE id = $1", [job.id]); // as the admin: time passes
  const ask = async (routine, user, chore, claim) => (await worker.query(`SELECT ${routine}($1, $2, $3) AS r`, [user, chore, claim])).rows[0].r;
  const finish = (job, who = job.user_id) => ask('account_deletion_finish', who, job.id, job.claim_id);
  const there = async (who) => !!(await one('SELECT 1 FROM users WHERE id = $1', [who.id]));
  const whole = async (who) => { // nothing of this person changed
    assert.ok(await there(who));
    assert.deepEqual(await one("SELECT a.status, s.state, s.closed, (SELECT count(*)::int FROM connect_links WHERE external_user_id = $2) AS links FROM bot_discord_apps a, discord_secrets s WHERE a.user_id = $1 AND s.user_id = $1", [who.id, who.name]),
      { status: 'ok', state: 'active', closed: false, links: 1 });
  };
  return { db, one, ada, bob, web, worker, confirm, take, expire, ask, finish, there, whole };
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
  await f.expire(old);
  const job = await f.take(f.ada);
  const other = (await f.one("INSERT INTO chores (user_id, kind, args, tell, status, claim_id, lease_until) VALUES ($1, 'delete_bot', '{}', '{}', 'running', gen_random_uuid(), now() + interval '1 hour') RETURNING *", [f.bob.id]));
  const [none] = [crypto.randomUUID()];
  const cases = {
    'another owner': [f.bob.id, job.id, job.claim_id], 'a forged claim': [f.ada.id, job.id, none], 'a claim that was replaced': [f.ada.id, old.id, old.claim_id], 'no such chore': [f.ada.id, none, job.claim_id],
    'another kind of chore': [f.bob.id, other.id, other.claim_id], 'no claim': [f.ada.id, job.id, null], 'no chore': [f.ada.id, null, job.claim_id], 'no owner': [null, job.id, job.claim_id],
  };
  const mine = [f.ada.id, job.id, job.claim_id];
  let unmarked = false;
  const refuses = async (why, args) => {
    assert.equal(await f.ask('account_deletion_unlink', ...args), false, `unlink: ${why}`);
    assert.equal(await f.ask('account_deletion_close', ...args), false, `close: ${why}`);
    assert.equal((await f.worker.query("SELECT account_deletion_cleared($1, $2, $3, ARRAY['tok-ada', 'tok-bob']) AS r", args)).rows[0].r, false, `cleared: ${why}`);
    if (args !== mine || !unmarked) {
      assert.equal((await f.worker.query('SELECT account_deletion_renew($1, $2, $3, 60000) AS r', args)).rows[0].r, false, `renew: ${why}`);
      assert.equal((await f.worker.query("SELECT account_deletion_release($1, $2, $3, 'queued', 0) AS r", args)).rows[0].r, false, `release: ${why}`);
    }
    assert.equal(await f.ask('account_deletion_finish', ...args), 'not_live', `finish: ${why}`);
    await f.whole(f.ada); await f.whole(f.bob);
  };
  for (const [why, args] of Object.entries(cases)) await refuses(why, args);
  await f.expire(job);
  await refuses('the lease is over', mine);
  await f.db.query("UPDATE chores SET lease_until = NULL WHERE id = $1", [job.id]);
  await refuses('no lease', mine);
  for (const status of ['queued', 'done', 'failed']) {
    await f.db.query("UPDATE chores SET lease_until = clock_timestamp() + interval '1 hour', status = $2 WHERE id = $1", [job.id, status]);
    await refuses(`the chore is ${status}`, mine);
  }
  await f.db.query("UPDATE chores SET status = 'running' WHERE id = $1", [job.id]);
  await f.db.query('UPDATE users SET deleting_at = NULL WHERE id = $1', [f.ada.id]);
  unmarked = true;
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
  await stays('secrets', 'the token name is closed, but the vault still has it');
  const cleared = async (...refs) => assert.equal((await f.worker.query('SELECT account_deletion_cleared($1, $2, $3, $4) AS r', [f.ada.id, job.id, job.claim_id, refs])).rows[0].r, true);
  await cleared('tok-bob', 'something else');
  await stays('secrets', 'other names say nothing about this one');
  await cleared('tok-ada');
  for (const [why, result, put, undo] of [
    ['a sandbox', 'resources', "UPDATE users SET sandbox_id = 's' WHERE id = $1", 'UPDATE users SET sandbox_id = NULL WHERE id = $1'],
    ['a home disk', 'resources', "UPDATE users SET home_disk_id = 'h' WHERE id = $1", 'UPDATE users SET home_disk_id = NULL WHERE id = $1'],
    ['a profile disk', 'resources', "UPDATE users SET profile_disk_id = 'p' WHERE id = $1", 'UPDATE users SET profile_disk_id = NULL WHERE id = $1'],
    ['the disk of the shared folders', 'resources', "UPDATE users SET shared_disk_id = 'f' WHERE id = $1", 'UPDATE users SET shared_disk_id = NULL WHERE id = $1'],
    ['a bot\'s disk', 'resources', "UPDATE bots SET disk_id = 'd' WHERE user_id = $1", 'UPDATE bots SET disk_id = NULL WHERE user_id = $1'],
    ['a change under way', 'resources', "INSERT INTO user_locks (user_id, change_id, change_until) VALUES ($1, gen_random_uuid(), now() + interval '1 minute')", 'DELETE FROM user_locks WHERE user_id = $1'],
    ['a change nobody answered', 'resources', "INSERT INTO user_locks (user_id, busy_id, busy_until) VALUES ($1, gen_random_uuid(), now() - interval '1 minute')", 'DELETE FROM user_locks WHERE user_id = $1'],
    ['a run at work', 'resources', "INSERT INTO user_locks (user_id, runs) VALUES ($1, jsonb_build_object('r', extract(epoch FROM now()) * 1000 + 60000))", 'DELETE FROM user_locks WHERE user_id = $1'],
    ['an open tool secret', 'secrets', "INSERT INTO connection_secrets (ref, user_id) VALUES ('tool', $1)", 'DELETE FROM connection_secrets WHERE user_id = $1'],
    ['a closed tool secret that is not reported gone', 'secrets', "INSERT INTO connection_secrets (ref, user_id, closed) VALUES ('tool', $1, true)", 'DELETE FROM connection_secrets WHERE user_id = $1'],
    ['names that were never listed', 'secrets', 'UPDATE chores SET cleanup_listed_at = NULL WHERE user_id = $1', 'UPDATE chores SET cleanup_listed_at = now() WHERE user_id = $1'],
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
  await f.db.query('UPDATE chores SET not_before = NULL');
  await remove(await f.take(f.ada), { check: async () => {} });
  assert.equal(await f.there(f.ada), false);
  assert.deepEqual([said, [...new Set(erased)]], [['Your archie account is gone.'], ['tok-ada']]);
  await f.whole(f.bob);
});

test('a program cannot take, extend, end or make up a deletion by writing the chore itself', async (t) => {
  const f = await start(t);
  await f.confirm(f.ada);
  const row = () => f.one("SELECT * FROM chores WHERE kind = 'delete_user'");
  const forge = async (why) => {
    const before = await row();
    for (const set of ["status = 'running', claim_id = gen_random_uuid(), lease_until = now() + interval '1 hour'", "lease_until = now() + interval '1 day'", 'claim_id = gen_random_uuid()', "status = 'failed'", "status = 'queued'", 'not_before = NULL', 'attempts = 0', 'waits = 0']) {
      for (const [name, who] of [['worker', f.worker], ['web', f.web]]) await denied(who.query(`UPDATE chores SET ${set} WHERE id = $1`, [before.id]), `${why}: ${name}: ${set}`);
    }
    await denied(f.worker.query('UPDATE chores SET cleanup_listed_at = now() WHERE id = $1', [before.id]), why);
    assert.deepEqual(await row(), before, why);
  };
  await forge('waiting');
  const job = await f.take(f.ada);
  await forge('taken');
  await f.expire(job);
  await forge('its lease is over');
  // Asking for one is only for an account that is marked, and only as a plain request.
  const ask = (who, cols = '', values = '') => `INSERT INTO chores (user_id, kind, args, tell${cols}) VALUES ('${who.id}', 'delete_user', '{}', '{}'${values})`;
  for (const service of ['web', 'gateway']) {
    await denied(as(f.db, service).query(ask(f.bob)), `${service}: nobody confirmed`);
    await denied(as(f.db, service).query(ask(f.ada, ', status, claim_id, lease_until', ", 'running', gen_random_uuid(), now() + interval '1 hour'")), `${service}: already taken`);
  }
  const plain = await f.one("INSERT INTO chores (user_id, kind, args, tell) VALUES ($1, 'delete_bot', '{}', '{}') RETURNING id", [f.bob.id]);
  await denied(f.web.query("UPDATE chores SET kind = 'delete_user' WHERE id = $1", [plain.id]));
  await f.worker.query("UPDATE chores SET status = 'running', claim_id = gen_random_uuid(), lease_until = now() + interval '1 minute' WHERE id = $1", [plain.id]); // other chores work as before
});

test('the database gives out deletions in order, one holder at a time, and only for as long as it is renewed', async (t) => {
  const f = await start(t);
  const next = async (ms = 60_000) => (await f.worker.query('SELECT * FROM account_deletion_take($1)', [ms])).rows[0] ?? null;
  const renew = async (job, ms = 60_000) => (await f.worker.query('SELECT account_deletion_renew($1, $2, $3, $4) AS r', [job.user_id, job.id, job.claim_id, ms])).rows[0].r;
  const release = async (job, status, ms) => (await f.worker.query('SELECT account_deletion_release($1, $2, $3, $4, $5) AS r', [job.user_id, job.id, job.claim_id, status, ms])).rows[0].r;
  assert.equal(await next(), null, 'nobody asked');
  const older = await f.one("INSERT INTO chores (user_id, kind, args, tell, status, claim_id, lease_until, created_at) VALUES ($1, 'new_bot', '{}', '{}', 'running', gen_random_uuid(), now() + interval '1 minute', now() - interval '1 minute') RETURNING id", [f.ada.id]);
  await f.confirm(f.ada); await f.confirm(f.bob);
  const bob = await next();
  assert.equal(bob.user_id, f.bob.id, "ada's own earlier job is still at work, so hers waits");
  assert.equal(await next(), null, 'and nobody gets the one that is held');
  await f.db.query("UPDATE chores SET status = 'failed' WHERE id = $1", [older.id]);
  const ada = await next(24 * 3_600_000);
  assert.equal(ada.user_id, f.ada.id);
  assert.ok(ada.lease_until - Date.now() < 16 * 60_000, 'a lease is at most 15 minutes');
  assert.equal(await renew(bob), true);
  await f.expire(bob);
  assert.equal(await renew(bob), false, 'an ended lease does not come back');
  assert.equal(await release(bob, 'queued', 0), false);
  await f.db.query('UPDATE chores SET cleanup_listed_at = now() WHERE id = $1', [bob.id]);
  const again = await next();
  assert.deepEqual([again.id, again.attempts, again.cleanup_listed_at], [bob.id, 2, null], 'the next worker gets it and lists the names again');
  assert.notEqual(again.claim_id, bob.claim_id);
  await assert.rejects(release(again, 'done', 0), /queued or failed/);
  assert.equal(await release(again, 'queued', 60_000), true);
  assert.equal(await next(), null, 'not before its time');
  await f.db.query('UPDATE chores SET not_before = NULL WHERE id = $1', [bob.id]);
  await f.db.query('UPDATE users SET deleting_at = NULL WHERE id = $1', [f.bob.id]);
  assert.equal(await next(), null, 'and never for an account that is not marked');
});

test('a vault that fails keeps the names on the list, whatever a program does to the list, and the next try deletes them', async (t) => {
  const f = await start(t);
  await f.db.query("INSERT INTO connections (user_id, provider, name, url, host, auth, secret_ref, status) VALUES ($1, 'mcp:a', 'a', 'https://a.test/', 'a.test', 'key', 'tool-1', 'active')", [f.ada.id]); // never on the list
  await f.db.query("INSERT INTO connections (user_id, provider, status) VALUES ($1, 'anthropic', 'active')", [f.ada.id]);
  await f.db.query("INSERT INTO connection_secrets (ref, user_id) VALUES ('tool-2', $1), ('tool-bob', $2)", [f.ada.id, f.bob.id]);
  const list = async (who = f.ada) => (await f.db.query('SELECT ref FROM connection_secrets WHERE user_id = $1 UNION ALL SELECT ref FROM discord_secrets WHERE user_id = $1 ORDER BY 1', [who.id])).rows.map((r) => r.ref);
  await f.confirm(f.ada);
  const kept = new Set(['tool-1', 'tool-2', 'tool-bob', `anthropic/${f.ada.id}`]); const tokens = new Set(['tok-ada', 'tok-bob']);
  let broken = 'tool-2';
  const store = (all) => ({ async delete(ref) { if (ref === broken) throw new Error('vault away'); all.delete(ref); } });
  const remove = createDeleteAccount({ db: f.worker, provisioner: { async settle() {}, async deleteUser() {} }, vault: store(kept), discordVault: store(tokens), tell: async () => {} });
  const attempt = async () => { await f.db.query('UPDATE chores SET not_before = NULL'); await remove(await f.take(f.ada), { check: async () => {} }); };
  await attempt();
  assert.ok(await f.there(f.ada));
  assert.ok((await list()).includes('tool-2') && (await list()).includes('tok-ada'), 'what the vault still has is still listed');
  for (const who of [f.worker, f.web]) {
    await who.query('DELETE FROM connection_secrets WHERE user_id = $1', [f.ada.id]);
    await who.query('UPDATE connection_secrets SET closed = false WHERE user_id = $1', [f.ada.id]);
  }
  assert.ok((await list()).includes('tool-2'));
  assert.equal(await f.one('SELECT 1 FROM connection_secrets WHERE user_id = $1 AND NOT closed', [f.ada.id]), undefined);
  broken = 'tok-ada';
  await attempt();
  assert.ok(await f.there(f.ada));
  assert.deepEqual(await list(), ['tok-ada'], 'only the Discord token is left');
  broken = null;
  await attempt();
  assert.equal(await f.there(f.ada), false);
  assert.deepEqual([[...kept], [...tokens], await list(f.bob)], [['tool-bob'], ['tok-bob'], ['tok-bob', 'tool-bob']]);
  await f.worker.query("DELETE FROM connection_secrets WHERE ref = 'tool-bob'"); // an account that stays: as before
  assert.deepEqual(await list(f.bob), ['tok-bob']);
});

test('a vault name that only a connection had is on record from the moment the account is marked, whatever happens to the connection', async (t) => {
  const f = await start(t);
  const legacy = (who, name) => f.db.query("INSERT INTO connections (user_id, provider, name, url, host, auth, secret_ref, status) VALUES ($1, 'mcp:' || $2, $2, 'https://' || $2 || '.test/', $2 || '.test', 'key', 'old-' || $2, 'active')", [who.id, name]);
  const names = async (who) => (await f.db.query('SELECT ref, closed FROM connection_secrets WHERE user_id = $1 ORDER BY 1', [who.id])).rows;
  await legacy(f.ada, 'a'); await legacy(f.ada, 'b'); await legacy(f.bob, 'c');
  await f.confirm(f.ada);
  await f.worker.query("UPDATE connections SET secret_ref = NULL WHERE secret_ref = 'old-a'");
  await f.worker.query("DELETE FROM connections WHERE secret_ref = 'old-b'");
  await f.worker.query('DELETE FROM connection_secrets WHERE user_id = $1', [f.ada.id]);
  assert.deepEqual(await names(f.ada), [{ ref: 'old-a', closed: true }, { ref: 'old-b', closed: true }]);
  assert.deepEqual(await names(f.bob), []);
  await denied(f.worker.query('SELECT account_deletion_names($1)', [f.bob.id]));
  const job = await f.take(f.ada);
  assert.equal(await f.ask('account_deletion_unlink', f.ada.id, job.id, job.claim_id), true);
  assert.equal(await f.ask('account_deletion_close', f.ada.id, job.id, job.claim_id), true);
  assert.equal(await f.finish(job), 'secrets');
  assert.ok(await f.there(f.ada));

  // An account that was already marked when the migration came.
  await migrateDown(f.db, { steps: (await listMigrations()).filter((m) => m.version >= '0027').length });
  await f.db.query('UPDATE users SET deleting_at = now() WHERE id = $1', [f.bob.id]);
  assert.deepEqual(await names(f.bob), []);
  await migrateUp(f.db);
  assert.deepEqual(await names(f.bob), [{ ref: 'old-c', closed: true }]);
});

/** A worker that lost a deletion, against the one that has it now: a and b are two connections with the worker's rights. */
async function formerHolder(f, a, b) {
  const takeAs = async (who) => (await who.query('SELECT * FROM account_deletion_take(600000)')).rows[0];
  await f.confirm(f.ada);
  const old = await takeAs(a);
  await f.expire(old);
  const job = await takeAs(b);
  assert.equal(job.id, old.id);
  // Everything the former holder can read of it. The claim is not there, and nothing that is there works as one.
  const { rows: [seen] } = await a.query('SELECT * FROM chores WHERE id = $1', [job.id]);
  assert.equal(seen.status, 'running');
  assert.ok(!JSON.stringify(seen).includes(job.claim_id), 'the claim is not in the table');
  const { rows: [{ again }] } = await a.query('SELECT account_deletion_mark($1) AS again', [seen.claim_id]);
  for (const claim of [seen.claim_id, again, old.claim_id]) {
    const args = [f.ada.id, job.id, claim];
    for (const [call, no] of [['account_deletion_renew($1, $2, $3, 60000)', false], ["account_deletion_release($1, $2, $3, 'failed', 0)", false], ['account_deletion_unlink($1, $2, $3)', false],
      ['account_deletion_close($1, $2, $3)', false], ["account_deletion_cleared($1, $2, $3, ARRAY['tok-ada'])", false], ['account_deletion_finish($1, $2, $3)', 'not_live']]) {
      assert.equal((await a.query(`SELECT ${call} AS r`, args)).rows[0].r, no, call);
    }
  }
  assert.equal(await takeAs(a), undefined, 'nor is it given out twice');
  assert.deepEqual((await a.query('SELECT * FROM chores WHERE id = $1', [job.id])).rows[0], seen, 'nothing changed');
  await f.whole(f.ada);
  // The rightful holder finishes, with the worker's own step.
  await createDeleteAccount({ db: b, vault: { async delete() {} }, discordVault: { async delete() {} }, tell: async () => {} })(job, { check: async () => {}, signal: new AbortController().signal });
  assert.equal(await f.there(f.ada), false);
  await f.whole(f.bob);
}

test('a worker that lost a deletion cannot read the claim of the next one, nor use what it reads', async (t) => {
  const f = await start(t);
  await formerHolder(f, f.worker, as(f.db, 'worker'));
});

test('the same with two logins of the worker', { skip: !process.env.TEST_DATABASE_URL && 'needs TEST_DATABASE_URL (a real server)', timeout: 90_000 }, async (t) => {
  const f = await start(t);
  const names = []; const open = [];
  const login = async () => {
    const name = `rt_del_${crypto.randomUUID().slice(0, 8)}`; names.push(name);
    await f.db.query(`CREATE ROLE ${name} LOGIN PASSWORD 'x'`);
    await f.db.query(`GRANT ${RUNTIME_ROLES.worker} TO ${name}`);
    const url = new URL(process.env.TEST_DATABASE_URL); url.username = name; url.password = 'x';
    const c = await connect(url.toString()); open.push(c);
    await c.exec(`SET search_path TO ${f.db.schema}`);
    assert.equal((await c.query('SELECT session_user AS me')).rows[0].me, name);
    return c;
  };
  try {
    await formerHolder(f, await login(), await login());
  } finally {
    for (const c of open) await c.close();
    for (const name of names) { await f.db.query(`DROP OWNED BY ${name}`).catch(() => {}); await f.db.query(`DROP ROLE IF EXISTS ${name}`).catch(() => {}); }
  }
});

/** Lets the lease of a call that is waiting for the holder's lock run out, having seen it wait while the lease was live; then lets it go on. */
async function outwait(f, holder, job) {
  const { rows: [{ pid }] } = await holder.query('SELECT pg_backend_pid() AS pid');
  const look = () => f.one('SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid))) AS waits, clock_timestamp() < $2::timestamptz AS live', [pid, job.lease_until]);
  const poll = async (ok) => { let now = await look(); while (!ok(now)) { await new Promise((done) => { setTimeout(done, 20); }); now = await look(); } return now; };
  assert.deepEqual(await poll((now) => now.waits || !now.live), { waits: true, live: true }, 'it waited while the lease was live');
  await poll((now) => !now.live);
  await holder.exec('COMMIT');
}

for (const [what, call] of [['kept', 'account_deletion_renew($1, $2, $3, 60000)'], ['given back', "account_deletion_release($1, $2, $3, 'failed', 0)"]]) {
  test(`a deletion is not ${what} by a call that waited for its row past the lease`, { skip: !process.env.TEST_DATABASE_URL && 'needs TEST_DATABASE_URL (a real server)', timeout: 120_000 }, async (t) => {
    const f = await start(t);
    await f.confirm(f.ada);
    const holder = await connect(process.env.TEST_DATABASE_URL);
    try {
      await holder.exec(`SET search_path TO ${f.db.schema}`);
      await holder.exec('BEGIN');
      const job = await f.take(f.ada, 5000);
      const { claim_id: mark } = await f.one('SELECT claim_id FROM chores WHERE id = $1', [job.id]);
      await holder.query('SELECT 1 FROM chores WHERE id = $1 FOR UPDATE', [job.id]); // held, not changed
      const answer = f.worker.query(`SELECT ${call} AS r`, [job.user_id, job.id, job.claim_id]);
      await outwait(f, holder, job);
      assert.equal((await answer).rows[0].r, false);
      assert.deepEqual(await f.one('SELECT status, claim_id, lease_until FROM chores WHERE id = $1', [job.id]), { status: 'running', claim_id: mark, lease_until: job.lease_until });
    } finally { await holder.close(); }
  });
}

test('a final step that waited for a lock past its lease removes nothing', { skip: !process.env.TEST_DATABASE_URL && 'needs TEST_DATABASE_URL (a real server)', timeout: 120_000 }, async (t) => {
  const f = await start(t);
  await f.confirm(f.ada);
  const holder = await connect(process.env.TEST_DATABASE_URL);
  try {
    await holder.exec(`SET search_path TO ${f.db.schema}`);
    await holder.exec('BEGIN');
    const job = await f.take(f.ada, 5000);
    await holder.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [f.ada.id]);
    const answer = f.finish(job);
    await outwait(f, holder, job);
    assert.equal(await answer, 'not_live');
    await f.whole(f.ada);
  } finally { await holder.close(); }
});
