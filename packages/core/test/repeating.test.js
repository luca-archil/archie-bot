import { test } from 'node:test';
import assert from 'node:assert/strict';
import { repeating } from '../src/index.js';

const pause = (ms) => new Promise((r) => { setTimeout(r, ms); });

test('it is shown again until stopped; check is asked before each time and each new try, and once it says no that is the end', async () => {
  let on = true;
  let sent = 0;
  const r = repeating(async () => { sent += 1; if (sent === 2) throw new Error('that one failed'); }, { check: async () => { if (!on) throw new Error('gone'); } });
  await r.start(5);
  while (sent < 4) await pause(5);
  on = false;
  await pause(15);
  const then = sent;
  on = true;
  await pause(30);
  assert.equal(sent, then, 'also when it would say yes again');

  let tries = 0;
  const slow = repeating(async ({ check }) => { tries += 1; await check(); });
  await slow.start(5);
  slow.stop();
  await pause(20);
  assert.equal(tries, 1);
  await assert.rejects(slow.start(5));

  let failures = 0;
  const first = repeating(async () => { failures += 1; if (failures === 1) throw new Error('not there'); });
  await assert.rejects(first.start(5), /not there/);
  await first.start(1000); // somewhere else
  first.stop();
  assert.equal(failures, 2);
});
