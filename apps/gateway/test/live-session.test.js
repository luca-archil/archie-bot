import { test } from 'node:test';
import assert from 'node:assert/strict';
import { migrateUp } from '@archie/db';
import { liveSession } from '../src/live-session.js';
import { openTestDb } from '../../../packages/db/test/helpers.js';

test('the newest process has the live session; an older one can\'t write over it', async (t) => {
  const db = await openTestDb();
  t.after(() => db.close());
  await migrateUp(db);
  const [one, two, other] = [liveSession(db, 'discord:1'), liveSession(db, 'discord:1'), liveSession(db, 'discord:2')];
  const session = { id: 's', url: 'wss://x', self: '9', seq: 4 };
  assert.equal(await one.load(), null);
  assert.equal(await one.save(session), true);
  assert.deepEqual(await two.load(), session);
  assert.equal(await one.save({ ...session, seq: 99 }), false);
  assert.equal(await two.save({ ...session, seq: 5 }), true);
  assert.equal((await liveSession(db, 'discord:1').load()).seq, 5);
  assert.equal(await other.load(), null, 'another app has its own');
});
