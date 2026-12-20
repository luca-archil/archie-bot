import assert from 'node:assert/strict';
import { test } from 'node:test';
import { previewText, REACTIONS, takeReactions } from '../src/index.js';

test('reactions: leading [react: name] lines are taken out, at most two, only allowed names, no repeats', () => {
  assert.deepEqual(takeReactions('[react: thumbsup]\nSure.'), { names: ['thumbsup'], text: 'Sure.' });
  assert.deepEqual(takeReactions('  [react: Tada]\n[react: fire]\n[react: heart]\nDone'), { names: ['tada', 'fire'], text: 'Done' });
  assert.deepEqual(takeReactions('[react: skull]\n[react: eyes]\n[react: eyes]\nok'), { names: ['eyes'], text: 'ok' }, 'unknown dropped, repeat once');
  assert.deepEqual(takeReactions('[react: heart]'), { names: ['heart'], text: '' });
  assert.deepEqual(takeReactions(null), { names: [], text: '' });
});

test('reactions: only lines at the very start count, and ordinary text is left alone', () => {
  const later = 'Hello\n[react: fire]\nbye';
  assert.deepEqual(takeReactions(later), { names: [], text: later });
  const about = 'React: the library, [react: fire] inline';
  assert.deepEqual(takeReactions(about), { names: [], text: about });
  assert.deepEqual(takeReactions('[react: fire] and more'), { names: [], text: '[react: fire] and more' });
});

test('reactions: a reply still being written shows nothing of an unfinished directive', () => {
  for (const half of ['[', '[re', '[react', '[react:', '[react: thumbs', '[react: thumbsup]']) assert.equal(previewText(half), '', half);
  assert.equal(previewText('[react: fire]\nHel'), 'Hel');
  assert.equal(previewText('Hello'), 'Hello');
  assert.equal(previewText('[link](x)'), '[link](x)');
});

test('reactions: every allowed name is a short name and has a character', () => {
  for (const [name, char] of Object.entries(REACTIONS)) { assert.match(name, /^[a-z0-9_]+$/); assert.ok(char.length > 0); }
});
