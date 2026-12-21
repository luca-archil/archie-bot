import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runClock } from '../src/clock.js';

const make = (waited, o = {}) => { const t = { at: 1_000_000 }; const c = runClock({ activeMs: 600_000, capMs: 2_400_000, waited: async () => waited(t), now: () => t.at, every: 3_600_000, ...o }); return { t, c }; };
const min = (n) => n * 60_000;

test('the clock runs while the run works and stops it when its time is up', async (t) => {
  const { t: time, c } = make(() => 0);
  t.after(() => c.stop());
  time.at += min(9); assert.equal(await c.check(), null);
  time.at += min(1); assert.equal(await c.check(), 'active');
});

test('the clock does not run while a card waits for the person', async (t) => {
  let waiting = 0;
  const { t: time, c } = make(() => waiting);
  t.after(() => c.stop());
  time.at += min(8); waiting = min(0);
  time.at += min(20); waiting = min(20); // twenty minutes of waiting on a card
  assert.equal(await c.check(), null, '28 minutes in, eight of them working');
  time.at += min(3); waiting = min(20);
  assert.equal(await c.check(), 'active', 'eleven working minutes');
});

test('a run that is only ever waiting still ends at the longest time, waits included', async (t) => {
  const { t: time, c } = make((x) => x.at - 1_000_000);
  t.after(() => c.stop());
  time.at += min(39); assert.equal(await c.check(), null);
  time.at += min(1); assert.equal(await c.check(), 'cap');
});

test('the signal is aborted once, with the reason', async (t) => {
  const { t: time, c } = make(() => 0);
  t.after(() => c.stop());
  time.at += min(11);
  await c.look();
  assert.equal(c.signal.aborted, true);
  assert.equal(c.signal.reason.why, 'active');
  await c.look();
  assert.equal(c.why, 'active');
});

test('what the waits are is not known: the clock runs as it would without cards, and a wait cannot be longer than the run', async (t) => {
  const bad = make(() => { throw new Error('db'); });
  t.after(() => bad.c.stop());
  bad.t.at += min(10);
  assert.equal(await bad.c.check(), 'active');
  const big = make(() => min(500));
  t.after(() => big.c.stop());
  big.t.at += min(10);
  assert.equal(await big.c.check(), null, 'ten minutes in, all of it waiting');
});

test('the first reason found stays: a slow look that finishes later cannot change it', async (t) => {
  let release;
  const slow = new Promise((r) => { release = r; });
  let first = true;
  const { t: time, c } = make(async () => { if (first) { first = false; await slow; return 0; } return 0; });
  t.after(() => c.stop());
  time.at += min(11);
  const lookA = c.look();          // started while only the working time was over, and still waiting for its count
  await new Promise((r) => setImmediate(r));
  time.at += min(40);              // then the cap passes
  await c.look();                  // a second look finds the cap and ends the run
  assert.equal(c.why, 'cap');
  release(); await lookA;          // the slow one finishes with its older answer
  assert.equal(c.why, 'cap', 'still the cap');
  assert.equal(c.signal.reason.why, 'cap');
});
