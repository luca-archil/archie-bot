// The press under a reminder and who may do it (migration 0068). What the buttons do: apps/worker/test/background.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { migrateUp, startPeople } from '@archie/db';
import { asService, openTestDb } from './helpers.js';

async function setup() {
  const db = await openTestDb();
  await migrateUp(db);
  await startPeople(db, { owner: 'slack:UOWNER', workspaceId: 'T1', app: 'A1', generation: 'g1', first: { people: ['slack:UOWNER', 'slack:UANN'], tools: [] } });
  const one = async (sql, params) => (await db.query(sql, params)).rows[0];
  const { id: user } = await one("INSERT INTO users (display_name) VALUES ('Ann') RETURNING id");
  await db.query("INSERT INTO identities (user_id, surface, workspace_id, external_user_id) VALUES ($1, 'slack', 'T1', 'UANN'), ($1, 'discord', '', '77')", [user]);
  const { id: bot } = await one("INSERT INTO bots (user_id, name, job, ready_at) VALUES ($1, 'notes', 'x', now()) RETURNING id", [user]);
  const card = async () => {
    const { id } = await one(`INSERT INTO runs (user_id, bot_id, trigger_kind, event) VALUES ($1, $2, 'task', '{"kind":"task","text":"tea"}') RETURNING id`, [user, bot]);
    await asService(db, 'worker').query("INSERT INTO reminder_cards (run_id, user_id, bot_id, words, surface, workspace_id, external_user_id) VALUES ($1, $2, $3, 'tea', 'slack', 'T1', 'UANN')", [id, user, bot]);
    return id;
  };
  const press = async (run, what = 'hour', [surface, workspace, actor] = ['slack', 'T1', 'UANN'], on = asService(db, 'gateway')) =>
    (await on.query('SELECT status FROM reminder_press($1, $2, $3, $4, $5)', [surface, workspace, actor, run, what])).rows[0]?.status ?? null;
  const set = async () => (await one('SELECT count(*)::int AS n FROM triggers')).n;
  return { db, user, card, press, set };
}

test('only the chat account a reminder went to can press, while it is linked and may use archie', async () => {
  const { db, user, card, press, set } = await setup();
  try {
    const run = await card();
    assert.equal(await press(run, 'hour', ['discord', '', '77']), null, 'their other account');
    assert.equal(await press(run, 'hour', ['slack', 'T2', 'UANN']), null, 'another workspace');
    for (const what of [null, 'week']) assert.equal(await press(run, what), null);
    await db.query("DELETE FROM people WHERE person = 'slack:UANN'");
    assert.equal(await press(run), null, 'taken off the list');
    await db.query("INSERT INTO people (person) VALUES ('slack:UANN')");
    await db.query('UPDATE users SET deleting_at = now() WHERE id = $1', [user]);
    assert.equal(await press(run), null, 'being deleted');
    await db.query('UPDATE users SET deleting_at = NULL WHERE id = $1', [user]);
    assert.equal(await set(), 0);
    assert.deepEqual([await press(run), await press(run, 'done'), await set()], ['hour', 'hour', 1]);
    const next = await card();
    await db.query("DELETE FROM identities WHERE external_user_id = 'UANN'");
    assert.deepEqual([await press(next), await set()], [null, 1], 'not linked any more');
  } finally { await db.close(); }
});

test('a press that waits for a removal or an unlinking sets nothing, and of two at once one counts', { skip: !process.env.TEST_DATABASE_URL && 'needs two connections (TEST_DATABASE_URL)' }, async () => {
  const { db, card, press, set } = await setup();
  try {
    const both = await card();
    const got = await Promise.all([press(both, 'hour'), press(both, 'tomorrow')]);
    assert.deepEqual([got[0] === got[1], await set()], [true, 1]);
    for (const [sql, back] of [["DELETE FROM people WHERE person = 'slack:UANN'", "INSERT INTO people (person) VALUES ('slack:UANN')"], ["DELETE FROM identities WHERE external_user_id = 'UANN'"]]) {
      const run = await card();
      let over = false;
      let pressed;
      await db.transaction(async (tx) => {
        await tx.query("SELECT pg_advisory_xact_lock('people_policy'::regclass::oid::bigint)"); // as people_confirm and account_disconnect do first
        pressed = press(run).finally(() => { over = true; });
        await new Promise((r) => { setTimeout(r, 300); });
        assert.equal(over, false, 'it waits');
        await tx.query(sql);
      });
      assert.equal(await pressed, null, sql);
      if (back) await db.query(back);
    }
    assert.equal(await set(), 1);
  } finally { await db.close(); }
});
