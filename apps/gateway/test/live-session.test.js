import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect, migrateUp } from '@archie/db';
import { liveSession } from '../src/live-session.js';
import { asService, openTestDb } from '../../../packages/db/test/helpers.js';

test('the newest process has the live session; an older one can\'t write over it', async (t) => {
  const db = await openTestDb();
  t.after(() => db.close());
  await migrateUp(db);
  const [one, two, other] = [liveSession(asService(db, 'gateway'), 'discord:1'), liveSession(asService(db, 'gateway'), 'discord:1'), liveSession(asService(db, 'gateway'), 'discord:2')];
  const session = { id: 's', url: 'wss://x', self: '9', seq: 4 };
  assert.deepEqual(await one.load(), { session: null, wait: 0 });
  assert.equal(await one.save(session), true);
  assert.deepEqual(await two.load(), { session, wait: 0 });
  assert.equal(await one.save({ ...session, seq: 99 }), false);
  assert.equal(await two.save({ ...session, seq: 5 }), true);
  assert.equal(await two.save({ ...session, seq: 6 }, 59_999.5), true);
  for (const p of [liveSession(asService(db, 'gateway'), 'discord:1'), liveSession(asService(db, 'gateway'), 'discord:1')]) {
    const { session: { seq }, wait } = await p.load();
    assert.ok(seq === 6 && wait === 60_000, 'the next ones wait for the one that is coming back');
  }
  assert.equal((await other.load()).session, null, 'another app has its own');
});

test('a save that waits for a newer process to take the session is refused', { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  const db = await openTestDb();
  t.after(() => db.close());
  await migrateUp(db);
  const more = async () => {
    const c = await connect(process.env.TEST_DATABASE_URL);
    t.after(() => c.close());
    await c.exec(`SET search_path TO ${db.schema}`);
    return c;
  };
  const [a, b] = [await more(), await more()];
  const { pid } = (await a.query('SELECT pg_backend_pid() AS pid')).rows[0];
  const [old, next] = [liveSession(a, 'discord:1'), liveSession(b, 'discord:1')];
  await old.load();
  await old.save({ seq: 4 });
  await b.exec('BEGIN');
  assert.deepEqual((await next.load()).session, { seq: 4 });
  const late = old.save({ seq: 5 });
  let waits = false;
  for (let i = 0; i < 200 && !waits; i++) {
    waits = (await db.query('SELECT 1 FROM pg_locks WHERE pid = $1 AND NOT granted', [pid])).rows.length > 0;
    if (!waits) await new Promise((r) => { setTimeout(r, 10); });
  }
  assert.ok(waits, 'it did not wait');
  await b.exec('COMMIT');
  assert.equal(await late, false);
  assert.deepEqual((await db.query('SELECT session FROM live_sessions')).rows, [{ session: { seq: 4 } }]);
});
