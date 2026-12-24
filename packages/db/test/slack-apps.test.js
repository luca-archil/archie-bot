import { test } from 'node:test';
import assert from 'node:assert/strict';
import { migrateUp } from '@archie/db';
import { asService, openTestDb } from './helpers.js';

async function start(t) {
  const db = await openTestDb();
  t.after(() => db.close());
  await migrateUp(db);
  const person = async (team, id) => {
    const { rows: [u] } = await db.query('INSERT INTO users DEFAULT VALUES RETURNING id');
    await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'slack', $2, $3)", [u.id, team, id]);
    const { rows: [b] } = await db.query("INSERT INTO bots (user_id, name, job) VALUES ($1, 'notes', 'x') RETURNING id", [u.id]);
    return { user: u.id, bot: b.id };
  };
  const reserve = async (p, app = 'A1', unlinks = 0) => (await db.query('SELECT * FROM slack_secret_reserve($1, $2, $3, $4)', [p.user, p.bot, app, unlinks])).rows[0];
  const attach = async (p, gen, app = 'A1', team = 'T1') => (await db.query('SELECT slack_app_attach($1, $2, $3, $4, $5, $6, $7) AS n', [p.bot, p.user, app, team, 'UBOT', 'Notes', gen])).rows[0].n;
  const state = async (ref) => (await db.query('SELECT state FROM discord_secrets WHERE ref = $1', [ref])).rows[0]?.state;
  const app = async (p) => (await db.query('SELECT * FROM bot_slack_apps WHERE bot_id = $1', [p.bot])).rows[0];
  const close = async (p) => (await db.query('SELECT ref FROM discord_secrets_close($1, 300000)', [p.user])).rows.map((r) => r.ref);
  const finish = (p, refs) => db.query('SELECT discord_secrets_finish($1, $2::text[])', [p.user, refs]);
  return { db, person, reserve, attach, state, app, close, finish, me: await person('T1', 'U7') };
}

test('own Slack app: saved, replaced by a new token, and unlinked, leaving no name behind', async (t) => {
  const { db, me, reserve, attach, state, app, close, finish } = await start(t);
  const one = await reserve(me);
  assert.equal(one.ref, `slack/${me.user}/${me.bot}/A1/${one.gen}`);
  assert.equal(await attach(me, one.gen), 1);
  assert.equal(await attach(me, one.gen), 0, 'a reservation counts once');
  assert.deepEqual([await state(one.ref), (await app(me)).status], ['active', 'ok']);
  await db.query("UPDATE discord_secrets SET created_at = now() - interval '3 days'");
  assert.deepEqual(await close(me), [], 'one in use is no leftover, however old');
  const two = await reserve(me);
  assert.equal(await attach(me, two.gen), 1);
  assert.deepEqual([await state(one.ref), await state(two.ref)], ['retired', 'active']);
  assert.deepEqual(await close(me), [one.ref]);
  await finish(me, [one.ref]);
  await db.query('SELECT slack_bot_unlink($1, $2)', [me.user, me.bot]);
  assert.equal((await app(me)).status, 'disabled');
  assert.ok((await app(me)).version > two.gen);
  assert.deepEqual(await close(me), [two.ref]);
  await finish(me, [two.ref]);
  assert.equal(await app(me), undefined);
  assert.equal((await db.query('SELECT 1 FROM discord_secrets')).rows.length, 0);
});

test('own Slack app: a save does nothing after an unlink, a newer save or for an account that is going', async (t) => {
  const { db, me, reserve, attach, app } = await start(t);
  const before = await reserve(me);
  await db.query('SELECT slack_bot_unlink($1, $2)', [me.user, me.bot]);
  assert.equal(await attach(me, before.gen), 0);
  assert.equal(await reserve(me), undefined, 'the count it read is old');
  const [a, b] = [await reserve(me, 'A1', 1), await reserve(me, 'A1', 1)];
  assert.equal(await attach(me, b.gen), 1);
  assert.equal(await attach(me, a.gen), 0);
  assert.equal((await app(me)).version, b.gen);
  const last = await reserve(me, 'A1', 1);
  await db.query('UPDATE users SET deleting_at = now() WHERE id = $1', [me.user]);
  assert.equal(await attach(me, last.gen), 0);
  assert.equal(await reserve(me, 'A1', 1), undefined);
});

test('own Slack app: only the owner\'s bot, only a workspace they are linked in, and one app for one bot', async (t) => {
  const { me, person, reserve, attach, app } = await start(t);
  const other = await person('T2', 'U8');
  assert.equal(await reserve({ user: me.user, bot: other.bot }), undefined);
  assert.equal(await reserve(me, 'a/../1'), undefined);
  const mine = await reserve(me);
  assert.equal(await attach({ user: other.user, bot: me.bot }, mine.gen), 0);
  assert.equal(await attach(me, mine.gen, 'A2'), 0, 'another app than was reserved');
  assert.equal(await attach(me, mine.gen, 'A1', 'T2'), 0, 'a workspace they are not in');
  assert.equal(await attach(me, mine.gen), 1);
  const theirs = await reserve(other);
  await assert.rejects(attach(other, theirs.gen, 'A1', 'T2'), { code: '23505' });
  assert.equal(await app(other), undefined);
});

test('own Slack app: broken counts once, and only for the installation that is there', async (t) => {
  const { db, me, reserve, attach } = await start(t);
  const { gen } = await reserve(me);
  await attach(me, gen);
  const call = async (name, g) => (await db.query(`SELECT * FROM ${name}($1, $2)`, [me.bot, g])).rows.length;
  assert.deepEqual([await call('slack_app_mark_broken', gen - 1), await call('slack_app_mark_broken', gen), await call('slack_app_mark_broken', gen)], [0, 1, 0]);
});

test('own Slack app: only its owner switches channels on, for the installation they saw; it stays for new tokens and is off after another app, workspace or unlink', async (t) => {
  const { db, me, person, reserve, attach, app } = await start(t);
  const other = await person('T1', 'U8');
  const flip = async (on, { user = me.user, gen, as = 'web' } = {}) => (await asService(db, as).query('SELECT slack_app_channels($1, $2, $3, $4) AS n', [user, me.bot, gen, on])).rows[0].n;
  const save = async (name, unlinks) => { const { gen } = await reserve(me, name, unlinks); assert.equal(await attach(me, gen, name), 1); return gen; };
  const one = await save('A1');
  assert.equal((await app(me)).channels, false, 'off at first');
  assert.deepEqual([await flip(true, { user: other.user, gen: one }), await flip(true, { gen: one - 1 }), (await app(me)).channels], [0, 0, false]);
  for (const as of ['gateway', 'worker']) await assert.rejects(flip(true, { gen: one, as }), { code: '42501' });
  assert.equal(await flip(true, { gen: one }), 1);
  const two = await save('A1');
  assert.equal((await app(me)).channels, true, 'new tokens for the same app');
  const three = await save('A2');
  assert.equal((await app(me)).channels, false, 'another app');
  assert.equal(await flip(true, { gen: two }), 0);
  assert.equal(await flip(true, { gen: three }), 1);
  await db.query("UPDATE bot_slack_apps SET team_id = 'T9' WHERE bot_id = $1", [me.bot]);
  assert.equal((await app(me)).channels, false, 'another workspace');
  assert.equal(await flip(true, { gen: three }), 1);
  await db.query('SELECT slack_bot_unlink($1, $2)', [me.user, me.bot]);
  assert.equal((await app(me)).channels, false, 'unlinked');
  assert.equal(await flip(true, { gen: (await app(me)).version }), 0);
});
