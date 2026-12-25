// The ready-made personalities of the web page, picked in chat.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { personaProblem } from '@archie/core';
import { PERSONALITIES } from '@archie/web/personalities';
import edit from '../src/commands/edit.js';
import make from '../src/commands/new.js';

const made = async (args, bots = []) => { const r = await make.run({ args, bots }); return { answer: r.answer, args: r.chore?.args }; };

test('/archie new takes every personality of the page by its name, in front of the job', async () => {
  for (const [name, text] of PERSONALITIES) {
    assert.equal(personaProblem('personality', text), null, name);
    for (const said of [name, name.toUpperCase(), ` ${name.replaceAll(' ', '  ')} `]) assert.deepEqual((await made(`owl ${said} "Keep my list."`)).args, { name: 'owl', job: 'Keep my list.', personality: text });
  }
  assert.deepEqual((await made('owl Dry wit “Say "hi" first.”')).args, { name: 'owl', job: 'Say "hi" first.', personality: PERSONALITIES.at(-1)[1] });
  assert.deepEqual((await made('owl Playful "Curious"')).args, { name: 'owl', job: 'Curious', personality: PERSONALITIES[2][1] });
  assert.doesNotMatch((await made('owl playful "x"')).answer, /Want it to have/);
});

test('without one it makes the bot as before, and says which there are and how to pick one', async () => {
  for (const [said, job] of [['"Keep my list."', 'Keep my list.'], ['keep my list', 'keep my list'], ['Playful puzzles every day', 'Playful puzzles every day'], ['Greet with "hi"', 'Greet with "hi"'], ['"Playful" is the word', '"Playful" is the word'], ['"Dry wit"', 'Dry wit']]) {
    const { answer, args } = await made(`owl ${said}`);
    assert.deepEqual(args, { name: 'owl', job }, 'no personality at all, so an unfinished bot keeps its own');
    for (const [name] of PERSONALITIES) assert.ok(answer.includes(name), name);
    assert.match(answer, /^Making owl\.[^]*\/archie edit owl personality/);
  }
});

test('a personality with no job makes nothing and asks for the job', async () => {
  for (const said of ['', 'Playful', 'playful ""', ' dry  WIT ']) {
    const { answer, args } = await made(`owl ${said}`);
    assert.equal(args, undefined, said);
    assert.match(answer, /Say what it should do[^]*owl Playful "Keep my shopping list\."[^]*Dry wit/);
  }
});

test('/archie edit takes them by name too, and other words as they are', async () => {
  const bots = [{ name: 'owl', ready: true }];
  const value = async (args) => (await edit.run({ args, bots })).chore.args.value;
  assert.equal(await value('owl personality playful'), PERSONALITIES[2][1]);
  assert.equal(await value('owl personality Dry wit'), PERSONALITIES.at(-1)[1]);
  for (const said of ['"Dry wit"', '“Dry wit”']) assert.equal(await value(`owl personality ${said}`), 'Dry wit', 'in quotes: their own words');
  assert.equal(await value('owl personality Playful and loud'), 'Playful and loud');
  assert.equal(await value('owl personality none'), '');
  assert.equal(await value('owl instructions Playful'), 'Playful');
});
