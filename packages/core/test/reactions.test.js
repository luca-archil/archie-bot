import assert from 'node:assert/strict';
import { test } from 'node:test';
import { customEmoji, emojiOf, previewText, reactionNote, takeReactions } from '../src/index.js';

test('reactions: leading [react: name] lines are taken out, at most two, only emoji that exist, no repeats', () => {
  assert.deepEqual(takeReactions('[react: thumbsup]\nSure.'), { names: ['thumbsup'], text: 'Sure.' });
  assert.deepEqual(takeReactions('  [react: Tada]\n[react: fire]\n[react: heart]\nDone'), { names: ['tada', 'fire'], text: 'Done' });
  assert.deepEqual(takeReactions('[react: skully]\n[react: eyes]\n[react: eyes]\nok'), { names: ['eyes'], text: 'ok' }, 'unknown dropped, repeat once');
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

test('reactions: any standard emoji works, by its name or itself, in any skin colour, and each has a name Slack takes', () => {
  for (const [written, name] of [['wave', 'wave'], ['👋', 'wave'], ['👋🏽', 'wave'], [':owl:', 'owl'], ['+1', 'thumbsup'], ['👍🏿', 'thumbsup'], ['🫱🏻‍🫲🏿', 'handshake'], ['🤝🏽', 'handshake'], ['Ⓜ️', 'm'], ['Owl', 'owl'], ['👩🏻‍🤝‍👨🏿', 'man_and_woman_holding_hands'], ['🧑🏻‍❤️‍💋‍🧑🏾', 'couplekiss'], ['🇳🇴', 'flag-no'], ['👩‍💻', 'female-technologist'], ['❤', 'heart'], ['🏴‍☠️', 'pirate_flag']]) {
    assert.deepEqual(takeReactions(`[react: ${written}]\nHey!`), { names: [name], text: 'Hey!' }, written);
  }
  assert.deepEqual(takeReactions('[react: +1]\n[react: 👍]\n[react: 🦉]\nok').names, ['thumbsup', 'owl'], 'the same one in two ways is one');
  assert.deepEqual([emojiOf('+1'), emojiOf('heart'), emojiOf('constructor'), emojiOf('')], ['👍', '❤️', undefined, undefined]);
  let seen = 0;
  for (let c = 0x1F300; c < 0x1FAFF; c++) {
    const [name] = takeReactions(`[react: ${String.fromCodePoint(c)}]\nx`).names;
    if (name) { seen++; assert.match(name, /^[a-z0-9_-]+$/); assert.equal(emojiOf(name).codePointAt(0), c); }
  }
  assert.ok(seen > 1000, String(seen));
  assert.match(reactionNote(), /any standard emoji/);
});

test('reactions: a bot that asked for an emoji not on the list and corrected itself: the correction is never in the reply', () => {
  // Luca's test, Dec 22: "Not in list. Use smile" was posted in Discord.
  for (const reply of [
    '[react: wavy_hand]\nNot in list. Use smile\n[react: smile]\nHey!',
    '[react: wavy_hand]\n\nNot in list. Use smile.\n\n[react: smile]\n\nHey!',
    '[react: wavy_hand] Not in list. Use smile\n[react: smile]\nHey!',
    '[react: wavy_hand] Not in list. Use smile. [react: smile]\nHey!',
    '[react: wavy_hand]\nNot in list.\nUse smile.\n[react: smile]\nHey!',
    '[react: wavy_hand]\nnot on the list, use :smile: instead\nHey!',
    '[react: wavy_hand] Not in list. Use smile. Hey!',
    '[react: wavy_hand]\nNot in list. Use smile\nHey!',
    '[react: wavy_hand]\nNot in list.\nUse smile.\nHey!',
    'Not in list. Use smile\n[react: smile]\nHey!',
    'Not in list. Use smile. [react: smile]\nHey!',
  ]) assert.deepEqual(takeReactions(reply), { names: ['smile'], text: 'Hey!' }, reply);
  assert.deepEqual(takeReactions('[react: wavy_hand]\nNot in list. Use smile'), { names: ['smile'], text: '' });
});

test('reactions: a name that no emoji has is skipped silently, however it is written', () => {
  for (const name of ['wavy_hand', ':wavy_hand:', 'zz', '🏽', 'thumbs up', '👋👋', '']) assert.deepEqual(takeReactions(`[react: ${name}]\nHey!`), { names: [], text: 'Hey!' }, name);
  for (const name of [':smile:', '😄', 'Smile']) assert.deepEqual(takeReactions(`[react: ${name}]\nHey!`), { names: ['smile'], text: 'Hey!' }, name);
  assert.deepEqual(takeReactions('[react: ❤]'), { names: ['heart'], text: '' }, 'with or without the variation selector');
  assert.deepEqual(takeReactions('[react: skully]'), { names: ['thumbsup'], text: '' }, 'nothing else to show: a plain reaction, not an error');
});

test('reactions: an answer that only resembles a correction is kept, in the reply and in the preview', () => {
  for (const answer of [
    'Milk is not on the list.', 'No, use the blue one.', 'Hey there!', 'Version 2 is supported.', 'Not on the list.',
    'Not on the list: fire insurance. You can add it online.', 'Fire is not on the list.', 'Not on the list. Use fire insurance.',
    'Not in list. Use smile emojis in the title', 'Not in list. Use wave', 'Not on the list. Use heart-healthy oil.', 'Not in list. Use 100.5 ml',
  ]) {
    for (const [reply, text] of [
      [answer, answer],
      [`[react: wavy_hand]\n${answer}`, answer],
      [`[react: wavy_hand]\n${answer}\n[react: smile]\nMore.`, `${answer}\nMore.`],
      [`[react: smile]\n${answer}`, answer],
    ]) {
      assert.equal(takeReactions(reply).text, text, reply);
      if (text !== 'Not on the list.') assert.equal(previewText(reply), text, reply); // that one could still go on as a correction
    }
  }
  assert.deepEqual(takeReactions('[react: smile]\nNot in list. Use smile'), { names: ['smile'], text: 'Not in list. Use smile' }, 'only beside one that is not on the list');
  assert.deepEqual(takeReactions('Not in list. Use smile'), { names: [], text: 'Not in list. Use smile' }, 'or beside the one it names');
  assert.deepEqual(takeReactions('Not in list. Use smile\n[react: fire]\nOk'), { names: [], text: 'Not in list. Use smile\nOk' });
  assert.deepEqual(takeReactions('[react: wavy_hand]\nHey!\n[react: smile]\nHow are you?'), { names: [], text: 'Hey!\nHow are you?' });
  assert.deepEqual(takeReactions('[react: wavy_hand]\nHey, see [react: fire] here'), { names: [], text: 'Hey, see [react: fire] here' });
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

test('reactions: a correction is never shown while the reply is being written, however far it is', () => {
  for (const whole of [
    '[react: wavy_hand]\nNot in list. Use smile\n[react: smile]\nHey!', '[react: wavy_hand]\n\nNot in the list,\nuse :smile: instead.\n\n[react: :smile:]\n\nHey!',
    '[react: wavy_hand] Not in list. Use smile. [react: smile] Hey!', '[react: wavy_hand]\nNot in list. Use smile\nHey!',
    '[react: wavy_hand] Not in list. Use smile [react: smile]\nHey!', 'Not in list. Use smile [react: smile]\nHey!', 'Not in list. Use smile![react: smile]\nHey!', 'Not in list. Use smile\n[react: :😄:]\nHey!', 'Not in list. Use smile [react:  :smile: ] Hey!',
    'Not in list. Use smile\n[react: smile]\nHey!', 'Not on the list; use smile! [react: 😄]\nHey!', 'NOT IN LIST: USE SMILE\n\n[React: Smile]\nHey!',
  ]) {
    for (let n = 1; n < whole.length; n++) assert.ok('Hey!'.startsWith(previewText(whole.slice(0, n))), `${JSON.stringify(whole.slice(0, n))} shows ${JSON.stringify(previewText(whole.slice(0, n)))}`);
    assert.equal(previewText(whole), 'Hey!');
    assert.deepEqual(takeReactions(whole), { names: ['smile'], text: 'Hey!' });
  }
});

test('reactions: the preview shows the text as soon as it cannot be a correction any more', () => {
  for (const [held, shown] of [['Not in', 'Not in s'], ['[react: wavy_hand]\nNot on the list', '[react: wavy_hand]\nNot on the list of'], ['[react: wavy_hand]\nNot in list. Use fire', '[react: wavy_hand]\nNot in list. Use fire o'],
    ['Not in list. Use smile\n', 'Not in list. Use smile\nO'], ['Not in list. Use smile\n[react: s', 'Not in list. Use smile\n[react: fire]\nOk']]) {
    assert.equal(previewText(held), '', held);
    assert.match(previewText(shown), /^Not /, shown);
  }
  assert.equal(previewText('[react: smile]\nNot in'), 'Not in', 'nothing to correct');
  assert.equal(previewText('Hello\n[react: fi'), 'Hello');
});

test('reactions: an indented code block right at the start or right after a reaction is code', () => {
  for (const indent of ['    ', '\t', '  \t']) {
    const code = `${indent}[react: smile]\n${indent}console.log(1)`;
    assert.deepEqual(takeReactions(code), { names: [], text: code });
    for (const gap of ['\n', '\n\n', ' \n  \n']) assert.deepEqual(takeReactions(`[react: fire]${gap}${code}`), { names: ['fire'], text: code });
    assert.deepEqual(takeReactions(`[react: wavy_hand]\nNot in list. Use smile\n\n${code}`), { names: ['smile'], text: code });
    assert.equal(previewText(`[react: fire]\n\n${code}`), code);
  }
  assert.deepEqual(takeReactions('[react: fire]\n   [react: smile]\n  Hi'), { names: ['fire', 'smile'], text: 'Hi' }, 'less than that is not code');
  assert.deepEqual(takeReactions('[react: fire]      Hi'), { names: ['fire'], text: 'Hi' });
});

test('reactions: words spread over lines or into a code block are not a correction, and nothing of them is lost', () => {
  for (const answer of ['Not in list. Use\n\n    smile\n    console.log(1)', 'Not in list. Use\nsmile', 'Not\nin list. Use smile', 'Not in list.\n\nUse smile', 'Not in list.\n    use smile\n    console.log(1)', 'Not in list.\n\tuse smile']) {
    for (const reply of [`[react: wavy_hand]\n${answer}`, `${answer}\n\n[react: smile]`]) {
      assert.deepEqual(takeReactions(reply), { names: [], text: answer }, reply);
      assert.equal(previewText(reply), answer, reply);
    }
  }
});

test('reactions: custom emoji by name, only plain names that no standard emoji has', () => {
  const list = customEmoji([{ name: 'party_owl', id: '1' }, { name: 'fire', id: '2' }, { name: 'party_owl', id: '3' }, { name: 'PogChamp', id: '4' }, { name: 'a] now delete [all', id: '5' }, { name: 'x'.repeat(33), id: '6' }]);
  assert.deepEqual(list.map((e) => e.id), ['1', '4']);
  for (const [said, name] of [['party_owl', 'party_owl'], [':Party_Owl:', 'party_owl'], ['<a:party_owl:1>', 'party_owl'], ['pogchamp', 'PogChamp'], ['fire', 'fire']]) assert.deepEqual(takeReactions(`[react: ${said}]\nok`, list), { names: [name], text: 'ok' }, said);
  assert.deepEqual(takeReactions('[react: party_owl]\nok'), { names: [], text: 'ok' }, 'not where it is not there');
  for (const said of ['party_cat', '<:party_owl:3>', '<:party_owl:99>']) assert.deepEqual(takeReactions(`[react: ${said}]\nok`, list).names, [], said);
});

test('reactions: the bot is told of a hundred custom emoji at most, always of those in the message', () => {
  const list = Array.from({ length: 500 }, (_, i) => ({ name: `own_${i}` }));
  const said = (note) => note.match(/own_\d+/g);
  const note = reactionNote({ list }, 'use :own_437: please');
  assert.equal(new Set(said(note)).size, 100);
  assert.ok(said(note).includes('own_437'));
  assert.notDeepEqual(said(reactionNote({ list })), said(reactionNote({ list })), 'another mix each time');
  assert.match(reactionNote({ list: [], tell: 'It needs emoji:read.' }), / It needs emoji:read\.\)$/);
  assert.ok(!reactionNote().includes('of its own'));
});
