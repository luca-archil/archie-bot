// ARCHIE_RELAY=clean: who is gone over, what is tried again, and what is said about it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MachineLimitError, ToolsNotGoneError } from '@archie/provision';
import { createCleanTools } from '../src/clean-tools.js';

function world(people, clear) {
  const w = { running: new Set(), going: true, asked: [], logged: [] };
  w.clean = createCleanTools({
    retryMs: 0, going: () => w.going, log: (event, fields) => w.logged.push(fields ? [event, fields] : [event]),
    rows: async (sql, params) => (params ? (w.running.has(params[0]) ? [{}] : []) : people.map((id) => ({ id, sandbox: `box-${id}` }))),
    provisioner: { clearTools: async (id, { claim }) => { await claim(); w.asked.push(id); return clear(id, w); } },
  });
  return w;
}
const ok = { sandbox: 'cleared', unrecorded: 0 };

test('everyone once; who was at work, had no room or failed is tried again, and the end is said', async () => {
  let bad = true;
  const w = world(['a', 'b', 'c', 'd'], (id) => {
    if (bad && id === 'c') throw new MachineLimitError('full');
    if (bad && id === 'd') throw new Error('secret detail of d');
    return { ...ok, unrecorded: id === 'a' ? 1 : 0 };
  });
  w.running.add('b');
  await w.clean.pass();
  assert.deepEqual(w.asked, ['a', 'c', 'd'], 'not in line behind a run');
  assert.deepEqual(w.logged, [['old tool access', { cleared: '1', left: '3', running: '1', no_room: '1', other: '1', unproven: '0', unrecorded: '1' }]]);
  assert.ok(w.clean.due());
  bad = false;
  w.running.clear();
  await w.clean.pass();
  assert.deepEqual(w.asked.slice(3), ['b', 'c', 'd'], 'a is done');
  assert.deepEqual(w.logged.slice(1), [['old tool access', { cleared: '4', left: '0', unproven: '0', unrecorded: '1' }], ['old tool access: gone everywhere']]);
  assert.equal(w.clean.due(), false);
});

test('without proof it is not tried over and over, and the end says so', async () => {
  const w = world(['a', 'b'], (id) => { if (id === 'a') throw new ToolsNotGoneError('no'); return ok; });
  await w.clean.pass();
  assert.deepEqual(w.logged, [['old tool access', { cleared: '1', left: '0', unproven: '1', unrecorded: '0' }], ['old tool access: NOT shown to be gone everywhere']]);
  assert.equal(w.clean.due(), false);
});

test('a worker that stops begins nobody new, and claims no end', async () => {
  const w = world(['a', 'b'], (id, self) => { self.going = false; return ok; });
  await w.clean.pass();
  assert.deepEqual([w.asked, w.logged], [['a'], []]);
});
