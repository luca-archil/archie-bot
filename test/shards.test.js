import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filesFor, parseShard, SECONDS } from './shards.js';

test('shards: the parts together are every file, each once, also files nobody timed', () => {
  const files = [...Object.keys(SECONDS), ...Array.from({ length: 90 }, (_, i) => `packages/new/test/${i}.test.js`)];
  for (let n = 1; n <= 12; n++) {
    const parts = Array.from({ length: n }, (_, i) => filesFor(files, [i + 1, n]));
    assert.deepEqual(parts.flat().sort(), [...files].sort(), `${n} parts`);
    assert.ok(parts.every((p) => p.length), `${n} parts: none is empty`);
  }
});

test('shards: every machine works out the same split, whatever order it finds the files in', () => {
  const files = Object.keys(SECONDS);
  for (const i of [1, 2, 3]) assert.deepEqual(filesFor([...files].reverse(), [i, 3]).sort(), filesFor(files, [i, 3]).sort());
});

test('shards: a long file gets less company', () => {
  const seconds = { a: 10, b: 4, c: 3, d: 3 };
  assert.deepEqual([filesFor(['a', 'b', 'c', 'd'], [1, 2], seconds), filesFor(['a', 'b', 'c', 'd'], [2, 2], seconds)], [['a'], ['b', 'c', 'd']]);
});

test('shards: a part that does not make sense is an error, not an empty run', () => {
  assert.deepEqual([parseShard(undefined), parseShard('2/5')], [[1, 1], [2, 5]]);
  for (const bad of ['0/3', '4/3', '1', '1/0', 'x/y', '1/3 ']) assert.throws(() => parseShard(bad, 'TEST_SHARD'), /TEST_SHARD must look like 1\/3/);
});
