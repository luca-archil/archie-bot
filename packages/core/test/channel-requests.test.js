import { test } from 'node:test';
import assert from 'node:assert/strict';
import { channelsNote, previewWithoutRequests, READS_MAX, takeChannelRequests } from '../src/index.js';

test('a reply that asks for channels: only whole lines outside code count', () => {
  const take = (s) => takeChannelRequests(s);
  assert.deepEqual(take('[channels]'), { list: true, read: [], text: '' });
  assert.deepEqual(take('Let me look.\n[Read: C0123]\n  [read: id 123456]'), { list: false, read: ['C0123', '123456'], text: 'Let me look.' });
  assert.deepEqual(take('[read: C1A]\n[read: C1A]'), { list: false, read: ['C1A'], text: '' });
  assert.equal(take(['C1A', 'C2A', 'C3A', 'C4A', 'C5A'].map((c) => `[read: ${c}]`).join('\n')).read.length, READS_MAX);
  assert.deepEqual(take('[read: general]').read, ['general'], 'left for the surface to refuse');
  for (const s of ['use [channels] here', 'see [read: C1A] there', '```\n[channels]\n```', '[read:]', '', null, undefined]) {
    const got = take(s);
    assert.deepEqual([got.list, got.read], [false, []], String(s));
  }
});

test('while a reply is written, neither such a line nor the beginning of one shows', () => {
  for (const line of ['[channels]', '[read: C0123]']) {
    for (let i = 1; i <= line.length; i++) assert.equal(previewWithoutRequests(line.slice(0, i)), '', line.slice(0, i));
  }
  assert.equal(previewWithoutRequests('Here it is\n[rea'), 'Here it is');
  assert.equal(previewWithoutRequests('[ready] go'), '[ready] go');
});

test('the note says who reads the answer only in a channel', () => {
  assert.match(channelsNote(true), /Others can read your answer/);
  assert.doesNotMatch(channelsNote(false), /Others can read/);
});
