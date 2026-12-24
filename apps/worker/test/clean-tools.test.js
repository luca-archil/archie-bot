// ARCHIE_RELAY=clean: who is gone over, what is tried again, and what is said about it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MachineLimitError, ToolsNotGoneError } from '@archie/provision';
import { createCleanTools } from '../src/clean-tools.js';

const GONE = ["old tool access: archie's rules, mounts and programs are gone from every sandbox"];
const NOT = ['old tool access: NOT shown to be gone everywhere'];
/** people: who has a sandbox. w.there: what Archil has besides those; w.unanswered: requests for one without a clear answer. */
function world(people, clear = async () => {}) {
  const w = { running: new Set(), going: true, asked: [], logged: [], there: [], unlisted: [], unanswered: 0, listing: null };
  w.clean = createCleanTools({
    retryMs: 0, going: () => w.going, log: (event, fields) => w.logged.push(fields ? [event, fields] : [event]),
    rows: async (sql, params) => {
      if (params) return w.running.has(params[0]) ? [{}] : [];
      return sql.includes('machine_slots') ? Array.from({ length: w.unanswered }, (_, i) => ({ user_id: `u${i}` })) : people.map((id) => ({ id, sandbox: `box-${id}` }));
    },
    provisioner: {
      clearTools: async (id, { claim }) => { await claim(); w.asked.push(id); const was = await clear(id, w); return was === undefined ? `box-${id}` : was; },
      listMachines: async () => { await w.listing?.(); return [...people.map((id) => `box-${id}`).filter((s) => !w.unlisted.includes(s)), ...w.there]; },
    },
  });
  w.pass = async () => { const from = w.logged.length; await w.clean.pass(); return w.logged.slice(from); };
  return w;
}
const counts = (o) => ['old tool access', { cleared: '0', left: '0', unproven: '0', unanswered: '0', unrecorded: '0', ...o }];

test('everyone once; who was at work, had no room or failed is tried again, and the end is said', async () => {
  let bad = true;
  const w = world(['a', 'b', 'c', 'd'], async (id) => {
    if (bad && id === 'c') throw new MachineLimitError('full');
    if (bad && id === 'd') throw new Error('secret detail of d');
  });
  w.running.add('b');
  assert.deepEqual(await w.pass(), [counts({ cleared: '1', left: '3', running: '1', no_room: '1', other: '1', new: '0' })]);
  assert.deepEqual(w.asked, ['a', 'c', 'd'], 'not in line behind a run');
  assert.ok(w.clean.due());
  bad = false;
  w.running.clear();
  assert.deepEqual(await w.pass(), [counts({ cleared: '4' }), GONE]);
  assert.deepEqual(w.asked.slice(3), ['b', 'c', 'd'], 'a is done');
  assert.equal(w.clean.due(), false);
});

test('without proof it is not tried over and over, and the end says so', async () => {
  const w = world(['a', 'b'], async (id) => { if (id === 'a') throw new ToolsNotGoneError('no'); });
  assert.deepEqual(await w.pass(), [counts({ cleared: '1', unproven: '1' }), NOT]);
  assert.equal(w.clean.due(), false);
});

test('a sandbox at Archil that is on nobody\'s record keeps the end from being said, also when nobody has one', async () => {
  for (const people of [['a'], []]) {
    const w = world(people);
    w.there = ['lost'];
    const cleared = String(people.length);
    for (let i = 0; i < 2; i++) assert.deepEqual(await w.pass(), [counts({ cleared, unrecorded: '1' }), NOT]);
    assert.ok(w.clean.due(), 'looked at again');
    assert.deepEqual(w.asked, people, 'and never touched');
    w.there = [];
    assert.deepEqual(await w.pass(), [counts({ cleared }), GONE]);
  }
});

test('a request for a sandbox that was never answered, one made meanwhile, or no list: not the end yet', async () => {
  const people = ['a'];
  const w = world(people);
  w.unanswered = 1;
  assert.deepEqual(await w.pass(), [counts({ cleared: '1', unanswered: '1' })]);
  w.listing = async () => { w.unanswered = 0; w.listing = null; };
  assert.deepEqual(await w.pass(), [counts({ cleared: '1', unanswered: '1' })], 'its hour ended while the list was read');
  w.listing = async () => { w.unanswered = 1; w.listing = null; };
  assert.deepEqual(await w.pass(), [counts({ cleared: '1', unanswered: '1' })], 'asked for while the list was read');
  w.unanswered = 0;
  w.listing = async () => { people.push('b'); w.listing = null; };
  assert.deepEqual(await w.pass(), [counts({ cleared: '1', left: '1', running: '0', no_room: '0', other: '0', new: '1' })]);
  w.listing = async () => { throw new Error('Archil is busy'); };
  await assert.rejects(w.pass(), /busy/);
  assert.ok(w.clean.due());
  w.listing = null;
  assert.deepEqual(await w.pass(), [counts({ cleared: '2' }), GONE]);
});

test('a sandbox Archil says it lacks but lists, or that was cleared and isn\'t listed, is gone over again', async () => {
  let missing = true;
  const w = world(['a', 'b'], async (id) => (id === 'a' && missing ? null : undefined));
  assert.deepEqual(await w.pass(), [counts({ cleared: '1', left: '1', running: '0', no_room: '0', other: '1', new: '0' })]);
  missing = false;
  w.unlisted = ['box-b'];
  assert.deepEqual(await w.pass(), [counts({ cleared: '1', left: '1', running: '0', no_room: '0', other: '1', new: '0' })]);
  assert.deepEqual(w.asked, ['a', 'b', 'a']);
  w.unlisted = [];
  assert.deepEqual(await w.pass(), [counts({ cleared: '2' }), GONE]);
  const none = world(['a'], async () => null);
  none.unlisted = ['box-a'];
  assert.deepEqual(await none.pass(), [counts({}), GONE], 'gone, by both');
});

test('what was cleared counts for the sandbox it was done for, not the one looked up before', async () => {
  const w = world(['a'], async () => 'box-new');
  assert.deepEqual(await w.pass(), [counts({ cleared: '1', left: '1', running: '0', no_room: '0', other: '0', new: '1' })]);
});

test('a worker that stops begins nobody new, and claims no end', async () => {
  const w = world(['a', 'b'], async (id, self) => { self.going = false; });
  await w.clean.pass();
  assert.deepEqual([w.asked, w.logged], [['a'], []]);
});
