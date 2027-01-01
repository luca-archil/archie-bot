import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clearOfMidnight, openTestDb } from './helpers.js';

test('a test that counts a day waits only when midnight is close, and then until it has passed', async () => {
  const left = [29_000, 10, 86_399_000];
  const waited = [];
  const clock = { query: async () => ({ rows: [{ left: left.shift() }] }) };
  await clearOfMidnight(clock, { wait: async (ms) => { waited.push(ms); } });
  assert.deepEqual([waited, left], [[29_050, 60], []]);
  await clearOfMidnight({ query: async () => ({ rows: [{ left: 30_001 }] }) }, { wait: () => assert.fail('there is time') });
});

test('how long is left is the database clock, to midnight in UTC wherever it is', async () => {
  const db = await openTestDb();
  try {
    for (const zone of ['UTC', 'Asia/Kolkata']) {
      const seen = await db.transaction(async (tx) => {
        await tx.query(`SET LOCAL TIME ZONE '${zone}'`);
        let left;
        await clearOfMidnight({ query: async (sql) => { const got = await tx.query(sql); left = Number(got.rows[0].left); return got; } }, { withinMs: -1 });
        return left;
      });
      const real = 86_400_000 - (Date.now() % 86_400_000);
      const off = Math.abs(seen - real);
      assert.ok(Math.min(off, 86_400_000 - off) < 5000, `${zone}: ${seen} for ${real}`);
    }
  } finally { await db.close(); }
});
