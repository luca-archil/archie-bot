import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { connect, migrateUp } from '@archie/db';
import { openTestDb } from '../../db/test/helpers.js';
import { accountRoutes } from '../src/account.js';
import { createDeleteAccount } from '../src/delete-account.js';
import { createLimitNotifier, createLimitStep } from '../src/limits.js';

const migration = (direction) => readFile(new URL(`../migrations/0009_account_controls.${direction}.sql`, import.meta.url), 'utf8');

async function fixture(t) {
  const db = await openTestDb();
  t.after(() => db.close());
  await migrateUp(db);
  await db.exec(await migration('up'));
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
  const take = () => one(`UPDATE chores SET status = 'running', claim_id = gen_random_uuid(), lease_until = now() + interval '10 minutes',
    attempts = attempts + 1 WHERE user_id = $1 AND kind = 'delete_user' AND status = 'queued' RETURNING *`, [user]);
  const makeRun = (who, time, replyTo = null) => one(`
    INSERT INTO runs (user_id, bot_id, trigger_kind, created_at, started_at, reply_to)
    SELECT $1, id, 'schedule', $2, $2, $3 FROM bots WHERE user_id = $1 RETURNING *`, [who, time, replyTo]);
  return { db, rows, one, user, other, route, take, makeRun };
}

const confirmation = { confirm: 'delete my account' };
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
  await step.afterRun(foreground, { limitHit: { resetsAt: reset.toISOString() } });
  await step.afterRun(second, { limitHit: { resetsAt: reset.toISOString() } });
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /2027-02-01 13:00 UTC/);
  assert.deepEqual(await step.beforeRun(first), { notBefore: reset });
  assert.match((await step.beforeRun(foreground)).reply, /usage limit/);
  now = +reset;
  assert.equal(await step.beforeRun(first), undefined);
  assert.deepEqual(await step.beforeRun(second), { notBefore: new Date(now + 30_000) });
  const dueAtReset = await f.makeRun(f.user, new Date(now + 1000));
  now += 1000;
  assert.deepEqual(await step.beforeRun(dueAtReset), { notBefore: new Date(+reset + 30_000) });
  now = +reset + 30_000;
  assert.equal(await step.beforeRun(second), undefined);
});

test('an expired login asks for a sign-in once per login and ignores earlier results after a new sign-in', async (t) => {
  const f = await fixture(t);
  let now = Date.parse('2027-02-01T12:00:00Z');
  const notices = [];
  const step = createLimitStep({ db: f.db, clock: () => now, notify: async (_run, notice) => { notices.push(notice); } });
  const run = await f.makeRun(f.user, new Date(now - 1000));
  await step.afterRun(run, { loginExpired: true });
  await step.afterRun(run, { loginExpired: true });
  assert.deepEqual(notices.map(({ kind }) => kind), ['login_expired']);
  assert.deepEqual(await step.beforeRun(run), { notBefore: new Date(now + 60_000) });
  now += 5000;
  await f.rows('UPDATE users SET claude_signed_in = true, claude_checked_at = $2 WHERE id = $1', [f.user, new Date(now)]);
  await step.afterRun(run, { loginExpired: true });
  assert.equal(notices.length, 1);
  assert.equal(await step.beforeRun(run), undefined);
  const next = await f.makeRun(f.user, new Date(now + 1000));
  now += 2000;
  await step.afterRun(next, { loginExpired: true });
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

  const steps = [];
  const keys = new Set(['owner-tool', 'other-tool', `anthropic/${f.user}`, `anthropic/${f.other}`]);
  const resources = new Set([f.user, f.other]);
  const remove = createDeleteAccount({
    db: f.db,
    provisioner: {
      async settle(user) { steps.push('settle'); assert.equal(user, f.user); },
      async deleteUser(user, { claim }) { await claim(); steps.push('disks'); resources.delete(user); },
    },
    revokers: [async () => { steps.push('revoke'); throw new Error('stand-in offline'); }],
    vault: { async delete(name) { steps.push('key'); keys.delete(name); } },
    tell: async (target, text) => { steps.push(text); assert.equal(target.externalUserId, 'U1'); },
  });
  await remove(await f.take(), claim);
  assert.deepEqual(steps, ['settle', 'revoke', 'disks', 'key', 'key', 'Your archie account is gone.']);
  assert.deepEqual([...resources], [f.other]);
  assert.deepEqual([...keys], ['other-tool', `anthropic/${f.other}`]);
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
    db: f.db, ownershipError: OwnershipMismatch,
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
    db: f.db, origin: 'https://archie.example',
    surfaces: { slack: { async dm(target, text) { messages.push({ target, text }); } } },
  });
  await createLimitStep({ db: f.db, notify }).afterRun(run, { loginExpired: true });
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0].target, { externalUserId: 'U1', workspaceId: 'T1', surface: 'slack' });
  assert.ok(messages[0].text.includes('https://archie.example/#connect='));
  assert.deepEqual(await f.rows('SELECT external_user_id FROM connect_links'), [{ external_user_id: 'U1' }]);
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
    db: f.db,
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

test('a quota with no reset time sends one notice until a probe succeeds', async (t) => {
  const f = await fixture(t);
  let now = Date.parse('2027-02-01T12:00:00Z');
  const notices = [];
  const step = createLimitStep({ db: f.db, clock: () => now, notify: async (_run, notice) => notices.push(notice) });
  const hit = { limitHit: { resetsAt: null } };
  const check = () => f.makeRun(f.user, new Date(now));
  let run = await check();
  await step.afterRun(run, hit);
  assert.match(notices[0].text, /did not give a reset time/);
  now += 15 * 60_000;
  run = await check();
  await step.afterRun(run, hit);
  assert.equal(notices.length, 1);
  now += 15 * 60_000;
  await step.afterRun(await check(), { status: 'succeeded' });
  await step.afterRun(await check(), hit);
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
  await step.afterRun({ ...run, claim_id }, { loginExpired: true });
  assert.equal(notices.length, 1);
});

test('deletion checks its job claim in the same statement that removes the account', async (t) => {
  const f = await fixture(t);
  await f.route(confirmation);
  const job = await f.take();
  const notices = [];
  const remove = createDeleteAccount({
    db: f.db,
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
    db: f.db, revokeTimeoutMs: 10,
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
