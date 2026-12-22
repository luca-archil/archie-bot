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
    '[react: wave]\nnot on the list, use :smile: instead\nHey!',
    '[react: wave] Not in list. Use smile. Hey!',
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

test('reactions: an answer that only resembles a correction is kept, in the reply and in the preview', () => {
  for (const answer of [
    'Milk is not on the list.', 'No, use the blue one.', 'Hey there!', 'Version 2 is supported.', 'Not on the list.',
    'Not on the list: fire insurance. You can add it online.', 'Fire is not on the list.', 'Not on the list. Use fire insurance.',
    'Not in list. Use smile emojis in the title', 'Not in list. Use wave', 'Not on the list. Use heart-healthy oil.', 'Not in list. Use 100.5 ml',
  ]) {
    for (const [reply, text] of [
      [answer, answer],
      [`[react: wave]\n${answer}`, answer],
      [`[react: wave]\n${answer}\n[react: smile]\nMore.`, `${answer}\nMore.`],
      [`[react: smile]\n${answer}`, answer],
    ]) {
      assert.equal(takeReactions(reply).text, text, reply);
      assert.equal(previewText(reply), text, reply);
    }
  }
  assert.deepEqual(takeReactions('[react: smile]\nNot in list. Use smile'), { names: ['smile'], text: 'Not in list. Use smile' }, 'only beside one that is not on the list');
  assert.deepEqual(takeReactions('Not in list. Use smile'), { names: [], text: 'Not in list. Use smile' }, 'or beside the one it names');
  assert.deepEqual(takeReactions('Not in list. Use smile\n[react: fire]\nOk'), { names: [], text: 'Not in list. Use smile\nOk' });
  assert.deepEqual(takeReactions('[react: wave]\nHey!\n[react: smile]\nHow are you?'), { names: [], text: 'Hey!\nHow are you?' });
  assert.deepEqual(takeReactions('[react: wave]\nHey, see [react: fire] here'), { names: [], text: 'Hey, see [react: fire] here' });
});

test('reactions: code blocks stay whole, whatever fence they use', () => {
  const D = '[react: smile]';
  for (const code of [
    `Like so:\n\`\`\`\n${D}\n\`\`\`\nDone`, `Like so:\n~~~\n${D}\n~~~\nDone`, `Like so:\n\`\`\`\`md\n\`\`\`\n${D}\n\`\`\`\n${D}\n\`\`\`\`\nDone`,
    `Like so:\n~~~\n\`\`\`\n${D}\n~~~`, `Like so:\n\`\`\`\n\`\`\`js\n${D}\n\`\`\``, `1. Like so:\n    \`\`\`\n    ${D}\n    \`\`\``, `Like so:\n\n    ${D}`, `Like so:\n\`\`\`\n${D}`,
  ]) {
    assert.equal(takeReactions(code).text, code);
    assert.equal(previewText(code), code);
    assert.equal(takeReactions(`[react: fire]\n${code}`).text, code);
  }
  assert.equal(takeReactions(`Like so:\n\`\`\`\nx\n\`\`\`\n${D}\nDone`).text, 'Like so:\n```\nx\n```\nDone', 'after the block it is a directive again');
  assert.equal(takeReactions(`\`\`\`x\`\`\` is code\n${D}\nDone`).text, '```x``` is code\nDone', 'code within a line opens no block');
});

test('reactions: a correction is not shown while the reply is being written either', () => {
  assert.equal(previewText('[react: wave]\nNot in list. Use smile'), '');
  assert.equal(previewText('[react: wave]\nNot in list. Use smile\n[react: smi'), '');
  assert.equal(previewText('[react: wave]\nNot in list. Use smile\n[react: smile]\nHey!'), 'Hey!');
  assert.equal(previewText('Hello\n[react: fi'), 'Hello');
});
