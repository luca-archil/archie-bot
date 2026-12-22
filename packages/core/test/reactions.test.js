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
  assert.deepEqual(takeReactions('Hello\n[react: fire]\nbye'), { names: [], text: 'Hello\nbye' }, 'too late to react, and never posted');
  const code = 'Write this:\n```\n[react: fire]\n```';
  assert.deepEqual(takeReactions(code), { names: [], text: code }, 'code stays whole');
  const about = 'React: the library, [react: fire] inline';
  assert.deepEqual(takeReactions(about), { names: [], text: about });
  assert.deepEqual(takeReactions('[react: fire] and more'), { names: ['fire'], text: 'and more' }, 'the directive is never posted');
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

test('reactions: a bot that asked for an emoji not on the list and corrected itself: the correction is never in the reply', () => {
  // Luca's test, Dec 22: "Not in list. Use smile" was posted in Discord.
  for (const reply of [
    '[react: wave]\nNot in list. Use smile\n[react: smile]\nHey!',
    '[react: wave]\n\nNot in list. Use smile.\n\n[react: smile]\n\nHey!',
    '[react: wave] Not in list. Use smile\n[react: smile]\nHey!',
    '[react: wave] Not in list. Use smile. [react: smile]\nHey!',
    '[react: wave]\nNot in list.\nUse smile.\n[react: smile]\nHey!',
    '[react: wave]\nThat one is not allowed, smile instead.\n[react: smile]\nHey!',
    '[react: wave]\nNot in list. Use smile\nHey!',
    '[react: wave]\nNot in list.\nUse smile.\nHey!',
    'Not in list. Use smile\n[react: smile]\nHey!',
    'Not in list. Use smile. [react: smile]\nHey!',
  ]) assert.deepEqual(takeReactions(reply), { names: ['smile'], text: 'Hey!' }, reply);
  assert.deepEqual(takeReactions('[react: wave]\nNot in list. Use smile'), { names: ['smile'], text: '' });
});

test('reactions: an emoji not on the list is skipped silently, however it is written', () => {
  for (const name of ['wave', ':wave:', '👋', '+1', 'thumbs up', '']) assert.deepEqual(takeReactions(`[react: ${name}]\nHey!`), { names: [], text: 'Hey!' }, name);
  for (const name of [':smile:', '😄', 'Smile']) assert.deepEqual(takeReactions(`[react: ${name}]\nHey!`), { names: ['smile'], text: 'Hey!' }, name);
  assert.deepEqual(takeReactions('[react: ❤]'), { names: ['heart'], text: '' }, 'with or without the variation selector');
  assert.deepEqual(takeReactions('[react: skull]'), { names: ['thumbsup'], text: '' }, 'nothing else to show: a plain reaction, not an error');
});

test('reactions: a real answer after an emoji not on the list is kept', () => {
  for (const answer of ['Milk is not on the list.', 'No, use the blue one.', 'Hey there!', `Not on the list: heart. ${'More about it. '.repeat(12)}end`]) {
    assert.deepEqual(takeReactions(`[react: wave]\n${answer}`), { names: [], text: answer }, answer);
  }
  assert.deepEqual(takeReactions('[react: wave]\nHey!\n[react: smile]\nHow are you?'), { names: [], text: 'Hey!\nHow are you?' });
  assert.deepEqual(takeReactions('[react: smile]\nNot in list. Use smile'), { names: ['smile'], text: 'Not in list. Use smile' }, 'only after one that is not on the list');
  for (const plain of ['Milk is not on the list.\n[react: smile]\nAdd it?', 'Fire is not on the list.']) assert.match(takeReactions(plain).text, /^\w+ is not on the list\./, plain);
  assert.deepEqual(takeReactions('[react: wave]\nHey, see [react: fire] here'), { names: [], text: 'Hey, see [react: fire] here' });
});

test('reactions: a correction is not shown while the reply is being written either', () => {
  const whole = '[react: wave]\nNot in list. Use smile\n[react: smile]\nHey!';
  for (let n = 1; n < whole.length; n++) assert.match(previewText(whole.slice(0, n)), /^(H(ey?)?)?$/, whole.slice(0, n));
  assert.equal(previewText(whole), 'Hey!');
  assert.equal(previewText('Not in list. Use smile'), '');
  assert.equal(previewText('Hello\n[react: fi'), 'Hello');
});
