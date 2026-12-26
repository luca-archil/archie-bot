import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createOnboarding, createWeb } from '@archie/web';
import { createRouter } from '@archie/gateway/router';
import { createConnectLink, openSession, redeemLink, startSignIn, takeState } from '@archie/web/access';
import { createWorker } from '@archie/worker';
import { connect, migrateUp, RUNTIME_ROLES } from '@archie/db';
import { asService, openTestDb } from '../../db/test/helpers.js';
import { accountRoutes } from '../../../apps/web/src/api/account.js';
import { createDeleteAccount } from '../../../apps/worker/src/steps/delete-account.js';
import { createLimitNotifier, createLimitStep, quotaReset } from '../../../apps/worker/src/steps/limits.js';

test('deletion waits while any run still holds the person in the gateway\'s copy, however old its heartbeat; a cleared record, a retired run or no record lets it go', async (t) => {
  for (const [why, setup, ends, extra] of [
    ['a run holds them and nothing clears it: the account stays', [['user'], '0 seconds'], false],
    ['a run holds them and its heartbeat is old: still not read as gone', [['user'], '1 day'], false],
    ['a run holds only someone else: it goes on', [['other'], '0 seconds'], true],
    ['a run holds them and then a confirmed write leaves them out while it waits: it goes on', [['user', 'other'], '0 seconds'], 'cleared'],
    ['a run holds them and is retired while it waits: it goes on', [['user'], '0 seconds'], 'retired'],
    ['the person unlinked their apps first (no token rows left) but the copy still holds them: the account stays', [['user'], '0 seconds'], false, 'no tokens'],
    ['no run ever wrote a copy: nothing to wait for', null, true],
  ]) {
    const f = await fixture(t);
    if (extra !== 'no tokens') await f.rows("INSERT INTO discord_secrets (ref, user_id, state) VALUES ('tok-1', $1, 'active')", [f.user]);
    await f.route(confirmation);
    if (setup) await f.rows("INSERT INTO gateway_copy_ack (runtime, holds, beat_at) VALUES ('r1', $1::uuid[], now() - $2::interval)", [setup[0].map((who) => f[who]), setup[1]]);
    const remove = createDeleteAccount({
      db: asWorker(f.db),
      provisioner: { async settle() {}, async deleteUser() {} },
      vault: { async delete() {} },
      discordVault: { async delete() {} },
      tell: async () => {},
      copyWaitMs: 400,
      copyPollMs: 20,
    });
    const later = ends === 'cleared' ? setTimeout(() => f.rows("UPDATE gateway_copy_ack SET holds = ARRAY[$1::uuid], confirmed_at = now() WHERE runtime = 'r1'", [f.other]), 120)
      : ends === 'retired' ? setTimeout(() => f.rows("DELETE FROM gateway_copy_ack WHERE runtime = 'r1'"), 120) : null;
    await remove(await f.take(), claim).catch(() => {}); // a refusal to finish is put back for another try, not thrown
    clearTimeout(later);
    assert.equal((await f.rows('SELECT 1 FROM users WHERE id = $1', [f.user])).length, ends ? 0 : 1, why);
    assert.equal((await f.rows('SELECT 1 FROM users WHERE id = $1', [f.other])).length, 1, `${why}: the other person is untouched`);
  }
});

/** The database as the worker has it: every statement under its role. */
const asWorker = (db) => ({ query: (sql, params) => db.transaction(async (tx) => { await tx.query(`SET LOCAL ROLE ${RUNTIME_ROLES.worker}`); return tx.query(sql, params); }) });

async function fixture(t) {
  const db = await openTestDb();
  t.after(() => db.close());
  await migrateUp(db);
  const rows = async (query, params) => (await db.query(query, params)).rows;
  const one = async (query, params) => (await rows(query, params))[0];
  const makeUser = async (name) => {
    const { id } = await one("INSERT INTO users (claude_signed_in) VALUES (true) RETURNING id");
    await rows("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'slack', 'T1', $2)", [id, name]);
    await rows("INSERT INTO bots (user_id, name) VALUES ($1, 'notes')", [id]);
    return id;
  };
  const user = await makeUser('U1');
  const other = await makeUser('U2');
  const route = (confirm, who = user) => accountRoutes['POST /api/account/delete'](who, confirm, { db });
  const take = async () => { // as account_deletion_take: the row keeps a mark of the claim, the job has the claim
    const claim = crypto.randomUUID();
    const job = await one(`UPDATE chores SET status = 'running', claim_id = account_deletion_mark($2), lease_until = now() + interval '10 minutes',
      attempts = attempts + 1 WHERE user_id = $1 AND kind = 'delete_user' AND status = 'queued' RETURNING *`, [user, claim]);
    return job && { ...job, claim_id: claim };
  };
  const makeRun = (who, time, replyTo = null) => one(`
    INSERT INTO runs (user_id, bot_id, trigger_kind, created_at, started_at, reply_to)
    SELECT $1, id, 'schedule', $2, $2, $3 FROM bots WHERE user_id = $1 RETURNING *`, [who, time, replyTo]);
  return { db, rows, one, user, other, route, take, makeRun };
}

async function saveOutcome(f, step, run, result, now = Date.now()) {
  const quota = quotaReset(result.limitHit, new Date(now));
  await f.rows(`SELECT save_claude_outcome(user_id, started_at, $3, $4, $5, $6, $7)
    FROM runs WHERE id = $1 AND claim_id IS NOT DISTINCT FROM $2::uuid`,
  [run.id, run.claim_id, new Date(now), !!result.loginExpired, quota?.until ?? null, quota?.known ?? false, result.status === 'succeeded']);
  await step.afterRun(run, result);
}

async function until(read, message) {
  for (let i = 0; i < 500; i++) {
    const found = await read();
    if (found) return found;
    await delay(10);
  }
  assert.fail(message);
}

const chatOf = (id) => ({ surface: 'slack', workspaceId: 'T1', id });
const confirmation = { confirm: 'delete my account', chats: [chatOf('U1')] };
const claim = { check: async () => {} };
class OwnershipMismatch extends Error {}

test('a plan limit is reported once, foreground gets a short reply, and backlog recovers gradually', async (t) => {
  const f = await fixture(t);
  let now = Date.parse('2027-02-01T12:00:00Z');
  const notices = [];
  const step = createLimitStep({ db: f.db, clock: () => now, notify: async (_run, notice) => { notices.push(notice); } });
  const foreground = await f.makeRun(f.user, new Date(now), { surface: 'slack' });
  const first = await f.makeRun(f.user, new Date(now));
  const second = await f.makeRun(f.user, new Date(now));
  const reset = new Date(now + 3_600_000);
  await saveOutcome(f, step, foreground, { limitHit: { resetsAt: reset.toISOString() } }, now);
  await saveOutcome(f, step, second, { limitHit: { resetsAt: reset.toISOString() } }, now);
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /2027-02-01 13:00 UTC/);
  assert.deepEqual(await step.beforeRun(first), { notBefore: reset, quotaEpoch: 0 });
  assert.match((await step.beforeRun(foreground)).reply, /usage limit/);
  now = +reset;
  assert.equal(await step.beforeRun(first), undefined);
  assert.deepEqual(await step.beforeRun(second), { notBefore: new Date(now + 30_000), quotaEpoch: 0 });
  const dueAtReset = await f.makeRun(f.user, new Date(now + 1000));
  now += 1000;
  assert.deepEqual(await step.beforeRun(dueAtReset), { notBefore: new Date(+reset + 30_000), quotaEpoch: 0 });
  now = +reset + 30_000;
  assert.equal(await step.beforeRun(second), undefined);
});

test('an expired login asks for a sign-in once per login and ignores earlier results after a new sign-in', async (t) => {
  const f = await fixture(t);
  let now = Date.parse('2027-02-01T12:00:00Z');
  const notices = [];
  const step = createLimitStep({ db: f.db, clock: () => now, notify: async (_run, notice) => { notices.push(notice); } });
  const run = await f.makeRun(f.user, new Date(now - 1000));
  await saveOutcome(f, step, run, { loginExpired: true }, now);
  await step.afterRun(run, { loginExpired: true });
  assert.deepEqual(notices.map(({ kind }) => kind), ['login_expired']);
  assert.deepEqual(await step.beforeRun(run), { notBefore: new Date(now + 60_000) });
  now += 5000;
  await f.rows('UPDATE users SET claude_signed_in = true, claude_checked_at = $2, login_expired_at = NULL, login_noticed_at = NULL WHERE id = $1', [f.user, new Date(now)]);
  await step.afterRun(run, { loginExpired: true });
  assert.equal(notices.length, 1);
  assert.equal(await step.beforeRun(run), undefined);
  const next = await f.makeRun(f.user, new Date(now + 1000));
  now += 2000;
  await saveOutcome(f, step, next, { loginExpired: true }, now);
  assert.equal(notices.length, 2);
});

test('confirmation records one deletion, stops work, and removes only the requesting owner', async (t) => {
  const f = await fixture(t);
  const run = await f.makeRun(f.user, new Date());
  const otherRun = await f.makeRun(f.other, new Date());
  await f.rows("UPDATE runs SET status = 'running', claim_id = gen_random_uuid(), lease_until = now() WHERE id = $1", [run.id]);
  await f.rows("INSERT INTO web_sessions (id_hash, user_id, expires_at) VALUES ('old-session', $1, now() + interval '1 day')", [f.user]);
  await f.rows("INSERT INTO connect_links (token_hash, surface, workspace_id, external_user_id, expires_at) VALUES ('old-link', 'slack', 'T1', 'U1', now() + interval '1 day')");
  await f.rows("INSERT INTO triggers (bot_id, kind) VALUES ($1, 'watch'), ($1, 'schedule')", [run.bot_id]);
  await f.rows("INSERT INTO connections (user_id, provider, secret_ref) VALUES ($1, 'example', 'owner-tool'), ($2, 'example', 'other-tool')", [f.user, f.other]);
  await f.rows("INSERT INTO surface_events (dedupe_key, user_id) VALUES ('owner-event', $1), ('other-event', $2)", [f.user, f.other]);

  assert.deepEqual(await f.route({ ...confirmation, userId: f.other }), { error: 'confirmation_required' });
  assert.deepEqual(await f.route({ confirm: 'wrong' }), { error: 'confirmation_required' });
  let secondDb = f.db;
  if (process.env.TEST_DATABASE_URL) {
    secondDb = await connect(process.env.TEST_DATABASE_URL);
    t.after(() => secondDb.close());
    await secondDb.exec(`SET search_path TO ${f.db.schema}`);
  }
  const requests = await Promise.all([
    f.route(confirmation),
    accountRoutes['POST /api/account/delete'](f.user, confirmation, { db: secondDb }),
  ]);
  assert.deepEqual(requests, [{ deleting: true }, { deleting: true }]);
  assert.deepEqual(await f.rows('SELECT status, claim_id FROM runs WHERE id = $1', [run.id]), [{ status: 'cancelled', claim_id: null }]);
  assert.equal((await f.one('SELECT status FROM runs WHERE id = $1', [otherRun.id])).status, 'queued');
  assert.equal((await f.rows('SELECT 1 FROM triggers WHERE enabled')).length, 0);
  assert.equal((await f.rows('SELECT 1 FROM web_sessions')).length, 0);
  assert.equal((await f.rows('SELECT 1 FROM connect_links')).length, 0);
  assert.equal((await f.rows("SELECT 1 FROM chores WHERE kind = 'delete_user'")).length, 1);

  // One of a tool that was disconnected, whose vault entry couldn't be deleted then.
  await f.rows("INSERT INTO connection_secrets (ref, user_id) VALUES ('owner-old', $1), ('other-old', $2)", [f.user, f.other]);
  const steps = [];
  const keys = new Set(['owner-tool', 'other-tool', 'owner-old', 'other-old', `anthropic/${f.user}`, `anthropic/${f.other}`]);
  const resources = new Set([f.user, f.other]);
  const remove = createDeleteAccount({
    db: asWorker(f.db),
    provisioner: {
      async settle(user) { steps.push('settle'); assert.equal(user, f.user); },
      async deleteUser(user, { claim }) { await claim(); steps.push('disks'); resources.delete(user); },
    },
    revokers: [async () => { steps.push('revoke'); throw new Error('stand-in offline'); }],
    vault: { async delete(name) {
      // By now nothing may still write one of the owner's, and a name is on record until the vault has deleted it. The other person's are as they were.
      assert.deepEqual(await f.rows('SELECT ref FROM connection_secrets WHERE NOT closed'), [{ ref: 'other-old' }]);
      if (name.startsWith('owner')) assert.ok(await f.one('SELECT 1 FROM connection_secrets WHERE ref = $1 AND user_id = $2', [name, f.user]), name);
      steps.push('key');
      keys.delete(name);
    } },
    tell: async (target, text) => { steps.push(text); assert.equal(target.externalUserId, 'U1'); },
  });
  await remove(await f.take(), claim);
  assert.deepEqual(steps, ['settle', 'revoke', 'disks', 'key', 'key', 'key', 'Your archie account is gone.']);
  assert.deepEqual([...resources], [f.other]);
  assert.deepEqual([...keys], ['other-tool', 'other-old', `anthropic/${f.other}`]);
  assert.deepEqual(await f.rows('SELECT id FROM users'), [{ id: f.other }]);
  assert.deepEqual(await f.rows('SELECT dedupe_key FROM surface_events'), [{ dedupe_key: 'other-event' }]);
});

test('an ownership mismatch blocks deletion, while 11 transient failures do not end it', async (t) => {
  const f = await fixture(t);
  await f.route(confirmation);
  let attempts = 0;
  let mismatch = true;
  const notices = [];
  const logs = [];
  const args = {
    db: asWorker(f.db), ownershipError: OwnershipMismatch,
    provisioner: {
      async settle() {},
      async deleteUser() {
        if (mismatch) throw new OwnershipMismatch();
        if (++attempts <= 11) throw new Error('stand-in blocked');
      },
    },
    tell: async (_where, text) => { notices.push(text); },
    log: (text) => logs.push(text),
  };
  const remove = createDeleteAccount(args);
  await remove(await f.take(), claim);
  assert.equal((await f.one("SELECT status FROM chores WHERE kind = 'delete_user'")).status, 'failed');
  assert.ok((await f.one('SELECT deleting_at FROM users WHERE id = $1', [f.user])).deleting_at);
  assert.match(logs[0], /ownership mismatch/);
  mismatch = false;
  await f.rows("UPDATE chores SET status = 'queued', attempts = 0 WHERE kind = 'delete_user'");
  for (let i = 0; i < 12; i++) await remove(await f.take(), claim);
  assert.equal(attempts, 12);
  assert.deepEqual(notices, ['Deleting your account is taking longer than expected. I’ll keep trying.', 'Your archie account is gone.']);
  assert.equal(await f.one('SELECT 1 FROM users WHERE id = $1', [f.user]), undefined);
});

test('the expiry notification gives the owner a local app sign-in link through a fake surface', async (t) => {
  const f = await fixture(t);
  const run = await f.makeRun(f.user, new Date(), { surface: 'slack', workspaceId: 'T1', channelId: 'shared' });
  const messages = [];
  const notify = createLimitNotifier({
    db: f.db, origin: 'https://archie.example', allowed: () => true,
    surfaces: { slack: { async dm(target, text) { messages.push({ target, text }); } } },
  });
  await saveOutcome(f, createLimitStep({ db: f.db, notify }), run, { loginExpired: true });
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0].target, { externalUserId: 'U1', workspaceId: 'T1', surface: 'slack' });
  assert.ok(messages[0].text.includes('https://archie.example/#connect='));
  assert.deepEqual(await f.rows('SELECT external_user_id FROM connect_links'), [{ external_user_id: 'U1' }]);
});

test('the expiry notification on a service nobody signs in with says where the page is, and makes no link', async (t) => {
  const f = await fixture(t);
  await f.rows("INSERT INTO identities (user_id, surface, external_user_id) VALUES ($1, 'telegram', '77')", [f.user]);
  const run = await f.makeRun(f.user, new Date(), { surface: 'telegram', workspaceId: '', channelId: '77' });
  const messages = [];
  const notify = createLimitNotifier({ db: f.db, origin: 'https://archie.example', allowed: () => true, surfaces: { telegram: { async dm(target, text) { messages.push({ target, text }); } } } });
  await saveOutcome(f, createLimitStep({ db: f.db, notify }), run, { loginExpired: true });
  assert.deepEqual(messages.map((m) => m.target), [{ externalUserId: '77', workspaceId: '', surface: 'telegram' }]);
  assert.match(messages[0].text, /\nhttps:\/\/archie\.example$/);
  assert.deepEqual(await f.rows('SELECT 1 FROM connect_links'), []);
});

test('deletion waits for a launch and safely retries after a worker loses its claim halfway through key removal', async (t) => {
  const f = await fixture(t);
  const run = await f.makeRun(f.user, new Date());
  await f.rows(`INSERT INTO run_launches (handle, user_id, bot_id, sandbox_id, run_id)
    VALUES (gen_random_uuid(), $1, $2, 'stand-in', $3)`, [f.user, run.bot_id, run.id]);
  await f.rows("INSERT INTO connections (user_id, provider, secret_ref) VALUES ($1, 'example', 'owner-tool')", [f.user]);
  await f.route(confirmation);
  const resources = new Set([f.user, f.other]);
  const keys = new Set(['owner-tool', `anthropic/${f.user}`, `anthropic/${f.other}`]);
  let lost = false;
  const notices = [];
  const remove = createDeleteAccount({
    db: asWorker(f.db),
    provisioner: { async settle() {}, async deleteUser(owner) { resources.delete(owner); } },
    vault: { async delete(name) { keys.delete(name); lost = true; } },
    tell: async (_where, text) => { notices.push(text); },
  });
  await remove(await f.take(), claim);
  assert.ok(resources.has(f.user));
  assert.ok(keys.has('owner-tool'));
  await f.rows('DELETE FROM run_launches WHERE user_id = $1', [f.user]);
  await assert.rejects(remove(await f.take(), { check: async () => { if (lost) throw new Error('claim lost'); } }), /claim lost/);
  assert.equal(resources.has(f.user), false);
  assert.ok(keys.has('owner-tool'));
  assert.deepEqual(notices, []);
  await f.rows("UPDATE chores SET status = 'queued', claim_id = NULL, lease_until = NULL WHERE kind = 'delete_user'");
  await remove(await f.take(), claim);
  assert.deepEqual([...resources], [f.other]);
  assert.deepEqual([...keys], [`anthropic/${f.other}`]);
  assert.deepEqual(notices, ['Your archie account is gone.']);
});

test('a request to Archil that may still be carried out holds the account back until the machine is gone over once more, in the same try', async (t) => {
  for (const clears of [true, false]) {
    const f = await fixture(t);
    await f.route(confirmation);
    const calls = [];
    const notices = [];
    const remove = createDeleteAccount({
      db: asWorker(f.db), vault: { async delete() {} },
      provisioner: {
        async settle() {},
        async deleteUser(owner) { // the first leaves the lock's mark, as after an unclear answer; the second waited for it and clears it, or not
          calls.push(owner);
          const busy = calls.length === 1 || !clears;
          await f.rows(`INSERT INTO user_locks (user_id, busy_id, busy_until) VALUES ($1, $2, now() + interval '2 minutes')
            ON CONFLICT (user_id) DO UPDATE SET busy_id = excluded.busy_id, busy_until = excluded.busy_until`, [owner, busy ? crypto.randomUUID() : null]);
        },
      },
      tell: async (_where, text) => { notices.push(text); },
    });
    await remove(await f.take(), claim);
    assert.deepEqual(calls, [f.user, f.user]);
    assert.equal(!await f.one('SELECT 1 FROM users WHERE id = $1', [f.user]), clears);
    assert.deepEqual(notices, clears ? ['Your archie account is gone.'] : []);
    if (!clears) assert.equal((await f.one("SELECT status FROM chores WHERE kind = 'delete_user'")).status, 'queued');
  }
});

test('a quota with no reset time sends one notice until a probe succeeds', async (t) => {
  const f = await fixture(t);
  let now = Date.parse('2027-02-01T12:00:00Z');
  const notices = [];
  const step = createLimitStep({ db: f.db, clock: () => now, notify: async (_run, notice) => notices.push(notice) });
  const hit = { limitHit: { resetsAt: null } };
  const check = () => f.makeRun(f.user, new Date(now));
  let run = await check();
  await saveOutcome(f, step, run, hit, now);
  assert.match(notices[0].text, /did not give a reset time/);
  now += 15 * 60_000;
  run = await check();
  await saveOutcome(f, step, run, hit, now);
  assert.equal(notices.length, 1);
  now += 15 * 60_000;
  await saveOutcome(f, step, await check(), { status: 'succeeded' }, now);
  await saveOutcome(f, step, await check(), hit, now);
  assert.equal(notices.length, 2);
});

test('a result from an earlier run claim cannot mark the current login expired', async (t) => {
  const f = await fixture(t);
  const run = await f.makeRun(f.user, new Date());
  const { claim_id } = await f.one('UPDATE runs SET claim_id = gen_random_uuid() WHERE id = $1 RETURNING claim_id', [run.id]);
  const notices = [];
  const step = createLimitStep({ db: f.db, notify: async (_run, notice) => notices.push(notice) });
  await step.afterRun(run, { loginExpired: true });
  assert.equal((await f.one('SELECT claude_signed_in FROM users WHERE id = $1', [f.user])).claude_signed_in, true);
  assert.equal(notices.length, 0);
  await saveOutcome(f, step, { ...run, claim_id }, { loginExpired: true });
  assert.equal(notices.length, 1);
});

test('deletion checks its job claim in the same statement that removes the account', async (t) => {
  const f = await fixture(t);
  await f.route(confirmation);
  const job = await f.take();
  const notices = [];
  const remove = createDeleteAccount({
    db: asWorker(f.db),
    provisioner: { async settle() {}, async deleteUser() {} },
    vault: { async delete() { await f.rows('UPDATE chores SET claim_id = gen_random_uuid() WHERE id = $1', [job.id]); } },
    tell: async (_where, text) => notices.push(text),
  });
  // A claim check can pass and a newer worker can take over before the DELETE.
  await remove(job, claim);
  assert.ok(await f.one('SELECT id FROM users WHERE id = $1', [f.user]));
  assert.deepEqual(notices, []);
});

test('an unresponsive tool is attempted once and cannot stall account deletion', async (t) => {
  const f = await fixture(t);
  await f.route(confirmation);
  const seen = [];
  const remove = createDeleteAccount({
    db: asWorker(f.db), revokeTimeoutMs: 10,
    provisioner: { async settle() {}, async deleteUser() { seen.push('deleted'); } },
    revokers: [async (_user, { signal }) => {
      seen.push('revoked');
      signal.addEventListener('abort', () => seen.push('timed out'), { once: true });
      return new Promise(() => {});
    }],
    tell: async (_where, text) => seen.push(text),
  });
  await remove(await f.take(), claim);
  assert.deepEqual(seen, ['revoked', 'timed out', 'deleted', 'Your archie account is gone.']);
});

test('the authenticated deletion route stops an active worker run and the identity can start over after cleanup', async (t) => {
  const f = await fixture(t);
  const origin = 'https://archie.example';
  const identity = { surface: 'slack', workspaceId: 'T1', externalUserId: 'U1' };
  const allowed = () => true;
  const web = createWeb({ db: f.db, origin, allowed, oauth: {}, onboarding: {} });
  web.listen(0, '127.0.0.1');
  const started = Promise.withResolvers();
  const interrupted = Promise.withResolvers();
  const finished = Promise.withResolvers();
  const removed = [];
  const worker = createWorker({
    db: f.db, origin, allowed, pollMs: 10, leaseMs: 1000, retryMs: 20, onboarding: {},
    surfaces: { slack: {
      parts: (text) => [text], reply: async () => ({}),
      dm: async (to, text) => finished.resolve({ to, text }),
    } },
    provisioner: {
      approved: true, closesNotes: true, abandoned: async () => [],
      settle: async () => interrupted.promise,
      async deleteUser(user, { claim }) { await claim(); removed.push(user); },
      async writeAgents(_user, _bot, render) { await render(); },
      async runBot(_user, _bot, { signal }) {
        started.resolve();
        if (!signal.aborted) await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        interrupted.resolve();
        throw signal.reason;
      },
    },
  });
  try {
    await once(web, 'listening');
    const session = await openSession(f.db, f.user);
    const oldUrl = await createConnectLink(f.db, { ...identity, origin });
    const token = (url) => new URLSearchParams(new URL(url).hash.slice(1)).get('connect');
    const state = await startSignIn(f.db, token(oldUrl));
    const confirm = (body, site = origin) => fetch(`http://127.0.0.1:${web.address().port}/api/account/delete`, {
      method: 'POST', headers: { origin: site, cookie: `__Host-archie_session=${session}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal((await confirm(confirmation, 'https://other.example')).status, 403);
    for (const body of [{}, { ...confirmation, confirm: 'wrong' }, { confirm: confirmation.confirm }, { ...confirmation, userId: f.other }]) {
      assert.deepEqual(await (await confirm(body)).json(), { error: 'confirmation_required' });
    }
    assert.equal((await f.one('SELECT deleting_at FROM users WHERE id = $1', [f.user])).deleting_at, null);
    const run = await f.makeRun(f.user, new Date(), { surface: 'slack', workspaceId: 'T1', channelId: 'D1', threadId: 'thread' });
    await worker.start();
    const bounded = (promise) => Promise.race([promise, delay(5000, null, { ref: false })]);
    assert.equal(await bounded(started.promise.then(() => true)), true);
    assert.deepEqual(await (await confirm(confirmation)).json(), { deleting: true });
    assert.equal(await bounded(interrupted.promise.then(() => true)), true);
    assert.equal((await confirm(confirmation)).status, 401);
    assert.equal(await takeState(f.db, state.state), null);
    assert.equal(await startSignIn(f.db, token(oldUrl)), null);
    assert.deepEqual(await bounded(finished.promise), { to: identity, text: 'Your archie account is gone.' });
    assert.deepEqual(removed, [f.user]);
    assert.equal(await f.one('SELECT id FROM runs WHERE id = $1', [run.id]), undefined);
    assert.equal((await f.one('SELECT id FROM users WHERE id = $1', [f.other])).id, f.other);

    const newUrl = await createConnectLink(f.db, { ...identity, origin });
    const renewed = await startSignIn(f.db, token(newUrl));
    const account = await redeemLink(f.db, await takeState(f.db, renewed.state), 'Local stand-in');
    assert.ok(account && account !== f.user);
    assert.equal((await f.rows('SELECT id FROM bots WHERE user_id = $1', [account])).length, 0);
  } finally {
    await worker.stop({ graceMs: 500 });
    web.closeAllConnections();
    await new Promise((resolve) => web.close(resolve));
  }
});

const addDiscord = (f, id = 'D1') => f.rows("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'discord', '', $2)", [f.user, id]);
const discord = { surface: 'discord', workspaceId: '', id: 'D1' };

test('an account is only deleted with exactly the chat accounts the person was shown', async (t) => {
  const f = await fixture(t);
  await f.rows("INSERT INTO web_sessions (id_hash, user_id, expires_at) VALUES ('s', $1, now() + interval '1 day')", [f.user]);
  const run = await f.makeRun(f.user, new Date());
  await addDiscord(f);
  const both = [chatOf('U1'), discord];
  const untouched = async (why) => {
    assert.equal((await f.one('SELECT deleting_at FROM users WHERE id = $1', [f.user])).deleting_at, null, why);
    assert.deepEqual([(await f.rows('SELECT 1 FROM chores')).length, (await f.rows('SELECT 1 FROM web_sessions')).length, (await f.one('SELECT status FROM runs WHERE id = $1', [run.id])).status], [0, 1, 'queued'], why);
  };
  for (const chats of [[chatOf('U1')], [discord], [...both, chatOf('U9')], [chatOf('U1'), chatOf('U1')], [chatOf('U1'), { ...discord, id: 'D2' }], [chatOf('U1'), { ...discord, workspaceId: 'T1' }], [chatOf('U1'), { ...discord, surface: 'slack' }], [chatOf('U2')]]) {
    assert.deepEqual(await f.route({ ...confirmation, chats }), { error: 'accounts_changed' }, JSON.stringify(chats));
    await untouched(JSON.stringify(chats));
  }
  for (const chats of [undefined, null, {}, 'U1', [], [null], ['U1'], [[]], [...both, {}], [{ surface: 'slack', id: 'U1' }], [{ ...chatOf('U1'), id: 1 }], [{ ...chatOf('U1'), id: '' }], [{ ...chatOf('U1'), surface: '' }], [{ ...chatOf('U1'), workspaceId: null }], [{ ...chatOf('U1'), id: 'U1\0' }], [{ ...chatOf('U1'), extra: 'x' }]]) {
    assert.deepEqual(await f.route({ ...confirmation, chats }), { error: 'confirmation_required' }, JSON.stringify(chats));
    await untouched(JSON.stringify(chats));
  }
  for (const body of [undefined, null, [], 'delete my account']) assert.deepEqual(await f.route(body), { error: 'confirmation_required' });
  assert.deepEqual(await f.route({ ...confirmation, chats: both.toReversed() }), { deleting: true }, 'in any order');
  assert.equal((await f.one('SELECT deleting_at FROM users WHERE id = $1', [f.other])).deleting_at, null);
});

test('a chat account being added while the person confirms: the deletion waits for it, and then asks again', { skip: !process.env.TEST_DATABASE_URL && 'needs TEST_DATABASE_URL' }, async (t) => {
  const f = await fixture(t);
  const adding = await connect(process.env.TEST_DATABASE_URL);
  t.after(() => adding.close());
  await adding.exec(`SET search_path TO ${f.db.schema}`);
  await adding.exec('BEGIN');
  await adding.query('SELECT 1 FROM users WHERE id = $1 FOR SHARE', [f.user]); // as addAccount does
  await adding.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'discord', '', 'D1')", [f.user]);
  let answer = null;
  const asked = f.route(confirmation).then((r) => { answer = r; });
  await delay(300);
  assert.equal(answer, null, 'it waits');
  await adding.exec('COMMIT');
  await asked;
  assert.deepEqual(answer, { error: 'accounts_changed' });
  assert.equal((await f.one('SELECT deleting_at FROM users WHERE id = $1', [f.user])).deleting_at, null);
});

test('an account with a pending first key stays locked until the worker can clean its vault', async (t) => {
  const f = await fixture(t);
  await f.rows("INSERT INTO connections (user_id, provider, status) VALUES ($1, 'anthropic', 'revoked')", [f.user]);
  const older = await f.one(`INSERT INTO chores (user_id, kind, args, tell, status, claim_id, lease_until, created_at)
    VALUES ($1, 'new_bot', '{}', '{}', 'running', gen_random_uuid(), now() + interval '1 minute',
      now() - interval '1 minute') RETURNING id`, [f.user]);
  await f.route(confirmation);
  const removed = [];
  const notices = [];
  const provisioner = {
    approved: false,
    settle: async () => {},
    abandoned: async () => [],
    deleteUser: async (id, { claim }) => { await claim(); removed.push(id); },
  };
  const options = { db: f.db, provisioner, pollMs: 10, leaseMs: 1000, surfaces: {
    slack: { dm: async (_to, text) => { notices.push(text); } },
  } };
  const off = createWorker(options);
  try {
    await off.start();
    await delay(50);
    assert.equal((await f.one("SELECT attempts FROM chores WHERE kind = 'delete_user'")).attempts, 0);
    assert.equal((await f.one('SELECT status FROM chores WHERE id = $1', [older.id])).status, 'running');
    await f.rows("UPDATE chores SET lease_until = now() - interval '1 second' WHERE id = $1", [older.id]);
    await until(() => f.one("SELECT 1 FROM chores WHERE kind = 'delete_user' AND status = 'queued' AND attempts = 1"), 'the deletion was retried');
    assert.equal((await f.one('SELECT status FROM chores WHERE id = $1', [older.id])).status, 'failed');
    assert.ok(await f.one('SELECT id FROM users WHERE id = $1', [f.user]));
    assert.deepEqual(removed, []);
    assert.deepEqual(notices, []);
  } finally {
    await off.stop();
  }

  const refs = new Set([`anthropic/${f.user}`]);
  await f.rows("UPDATE chores SET not_before = now() WHERE kind = 'delete_user'");
  const ready = createWorker({ ...options, vault: { delete: async (key) => refs.delete(key) } });
  try {
    await ready.start();
    await until(() => notices.length, 'the worker confirmed deletion while bot execution was off');
    assert.deepEqual(removed, [f.user]);
    assert.equal(refs.size, 0);
    assert.deepEqual(notices, ['Your archie account is gone.']);
  } finally {
    await ready.stop();
  }
});

test('signed-out owners get unstored private links for confirmation and sign-in recovery', async (t) => {
  const f = await fixture(t);
  const route = createRouter({ db: asService(f.db, 'gateway'), origin: 'https://archie.example', botsOn: false, allowed: () => true, surfaces: {} });
  for (const [text, settings] of [['delete-account', true], ['sign-in', false]]) {
    const command = { kind: 'command', dedupeKey: text, surface: 'slack', workspaceId: 'T1', externalUserId: 'U1', text };
    const first = await route(command);
    const second = await route(command);
    assert.notEqual(first.answer, second.answer);
    const token = /#connect=([\w-]+)/.exec(first.answer)[1];
    const started = await startSignIn(f.db, token);
    const link = await takeState(f.db, started.state);
    assert.equal(!!link.accountSettings, settings);
    assert.equal(await redeemLink(f.db, link, 'Owner'), f.user);
    assert.equal((await f.one('SELECT answer FROM surface_events WHERE dedupe_key = $1', [text])).answer, null);
  }
});

test('a clearly refused expiry notice is retried after restart', async (t) => {
  const f = await fixture(t);
  let now = Date.now();
  const run = await f.makeRun(f.user, new Date(now - 1));
  const refused = createLimitStep({ db: f.db, clock: () => now, notify: async () => {
    throw Object.assign(new Error('stood-in refusal'), { refused: true });
  } });
  await saveOutcome(f, refused, run, { loginExpired: true }, now);
  const account = () => f.one('SELECT login_noticed_at, login_notice_retry_at FROM users WHERE id = $1', [f.user]);
  assert.equal((await account()).login_noticed_at, null);
  assert.equal(+(await account()).login_notice_retry_at, now + 60_000);
  now += 61_000;
  const sent = [];
  const restarted = createLimitStep({ db: f.db, clock: () => now, notify: async (_run, notice) => { sent.push(notice.kind); } });
  await restarted.tick();
  await until(() => sent.length, 'the restarted step sent the expiry notice');
  await restarted.afterRun(run, { loginExpired: true });
  assert.deepEqual(sent, ['login_expired']);
});

test('verified key activation clears the old plan limit and fences late outcomes', async (t) => {
  const f = await fixture(t);
  const now = Date.now();
  const old = await f.makeRun(f.user, new Date(now - 1000), { surface: 'slack' });
  const step = createLimitStep({ db: f.db, notify: async () => {} });
  const quota = { limitHit: { resetsAt: new Date(now + 3_600_000).toISOString() } };
  await saveOutcome(f, step, old, quota, now);
  assert.match((await step.beforeRun(old)).reply, /usage limit/);
  await f.rows("UPDATE users SET sandbox_id = 'local-sandbox', sandbox_image_id = 'local-image' WHERE id = $1", [f.user]);
  const onboarding = createOnboarding({ db: f.db, provisioner: {
    approved: true, imageId: 'local-image',
    async tryClaudeKey(_user, _key, keep) { const outcome = { ok: true }; await keep(outcome); return outcome; },
  }, vault: { get: async () => null, set: async () => true } });
  await onboarding.setKey(f.user, `sk-ant-api03-${'test-only'.repeat(10)}`);
  assert.equal(await step.beforeRun(old), undefined);
  await saveOutcome(f, step, old, quota, now);
  assert.equal(await step.beforeRun(old), undefined);
});

test('a second worker sees the quota while the first worker is still sending its notice', async (t) => {
  const f = await fixture(t);
  const limitedUntil = new Date(Date.now() + 60_000);
  const notice = Promise.withResolvers();
  const delivered = Promise.withResolvers();
  const notices = [];
  const launched = [];
  const home = { surface: 'slack', workspaceId: 'T1', externalUserId: 'U1' };
  await f.rows('UPDATE bots SET home_channel = $2, ready_at = now() WHERE user_id = $1', [f.user, home]);
  const now = Date.now();
  const first = await f.makeRun(f.user, new Date(now - 10));
  const second = await f.makeRun(f.user, new Date(now));
  const delayed = await f.makeRun(f.user, new Date(now + 10));
  await f.rows('UPDATE runs SET not_before = $2 WHERE id = $1', [delayed.id, limitedUntil]);
  const surfaces = { slack: { parts: (text) => [text], async dm(_to, text) {
    notices.push(text);
    if (text.includes('usage limit')) { notice.resolve(); await delivered.promise; }
  } } };
  const options = { db: f.db, surfaces, allowed: () => true, origin: 'https://archie.example', slots: 1, pollMs: 10, leaseMs: 1000,
    provisioner: { approved: true, abandoned: async () => [],
      async writeAgents(_user, _bot, render) { await render(); },
      async runBot(_user, _bot, run) {
        launched.push(run.runId);
        return run.runId === first.id
          ? { result: { status: 'failed', reason: 'usage_limit', limitHit: { resetsAt: limitedUntil.toISOString() } } }
          : { result: { status: 'succeeded', reply: 'done' } };
      },
    },
  };
  const a = createWorker(options);
  const b = createWorker(options);
  try {
    await a.start();
    assert.equal(await Promise.race([notice.promise.then(() => true), delay(5000, false)]), true);
    assert.equal(+(await f.one('SELECT limited_until FROM users WHERE id = $1', [f.user])).limited_until, +limitedUntil);
    await b.start();
    await until(async () => +(await f.one('SELECT not_before FROM runs WHERE id = $1', [second.id])).not_before === +limitedUntil, 'the second worker deferred the wake');
    assert.deepEqual(launched, [first.id]);
    assert.equal(notices.length, 1);

    await f.rows("UPDATE users SET sandbox_id = 'local-sandbox', sandbox_image_id = 'local-image' WHERE id = $1", [f.user]);
    const onboarding = createOnboarding({ db: f.db, provisioner: {
      approved: true, imageId: 'local-image',
      async tryClaudeKey(_user, _key, keep) { const outcome = { ok: true }; await keep(outcome); return outcome; },
    }, vault: { get: async () => null, set: async () => true } });
    await onboarding.setKey(f.user, `sk-ant-api03-${'test-only'.repeat(10)}`);
    await until(() => f.one("SELECT id FROM runs WHERE id = $1 AND status = 'succeeded'", [second.id]), 'the new credential releases the old quota hold');
    assert.deepEqual(launched, [first.id, second.id]);
    assert.deepEqual(await f.one('SELECT status, not_before FROM runs WHERE id = $1', [delayed.id]), { status: 'queued', not_before: limitedUntil });
  } finally {
    delivered.resolve();
    await Promise.all([a.stop(), b.stop()]);
  }
});

test('without provisioning, resource-free accounts can delete and unresolved changes stay pending', async (t) => {
  const f = await fixture(t);
  await f.rows(`INSERT INTO user_locks (user_id, busy_id, busy_until)
    VALUES ($1, gen_random_uuid(), now() - interval '1 minute')`, [f.other]);
  await f.rows(`INSERT INTO surface_events (dedupe_key, answer, created_at)
    VALUES ('expired-legacy', 'old response', now() - interval '31 days'),
           ('recent-legacy', 'recent response', now() - interval '29 days')`);
  await f.route(confirmation);
  await f.route({ ...confirmation, chats: [chatOf('U2')] }, f.other);
  const deleted = [];
  const worker = createWorker({ db: f.db, pollMs: 10, leaseMs: 1000, surfaces: {
    slack: { dm: async (to, text) => { deleted.push([to.externalUserId, text]); } },
  } });
  try {
    await worker.start();
    await until(() => deleted.length, 'database-only deletion sent its confirmation');
    await until(() => f.one("SELECT id FROM chores WHERE user_id = $1 AND status = 'queued' AND attempts = 1", [f.other]), 'the unresolved change is pending');
    assert.deepEqual(deleted, [['U1', 'Your archie account is gone.']]);
    assert.equal(await f.one('SELECT 1 FROM users WHERE id = $1', [f.user]), undefined);
    assert.ok((await f.one('SELECT deleting_at FROM users WHERE id = $1', [f.other])).deleting_at);
    assert.deepEqual(await f.rows('SELECT dedupe_key FROM surface_events ORDER BY dedupe_key'), [{ dedupe_key: 'recent-legacy' }]);
  } finally {
    await worker.stop();
  }
});
