import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ruleHolds, ruleKept, ruleMessage, ruleSpec, ruleWords, TriggerError, wakeDetails } from '@archie/triggers';
import { RULE_TEXT } from '../src/rules.js';

const make = (words = [], who) => ruleSpec({ on: 'mention', do: 'message', words, who });
const holds = (words, text, o = {}) => ruleHolds(make(words, o.who), { text, own: !!o.own });

test('a rule is only what it can be, in the same few fields', () => {
  assert.deepEqual(make([' Refund ', 'refund', 'price   list']), { on: 'mention', who: 'anyone', words: ['Refund', 'price list'], do: 'message' });
  assert.deepEqual(wakeDetails('rule', { on: 'mention', do: 'message', prompt: 'x' }), { spec: make(), next: null });
  for (const bad of [{ on: 'any' }, { do: 'delete' }, { do: undefined }, { who: 'Bob' }, { words: 'refund' }, { words: Array(6).fill('a') }, { words: [''] }, { words: ['.*'] }, { words: ['a\u202eb'] }, { words: ['`a'] }, { words: ['x'.repeat(61)] }, { words: [7] }]) {
    assert.throws(() => ruleSpec({ on: 'mention', do: 'message', words: [], ...bad }), TriggerError, JSON.stringify(bad));
  }
});

test('it holds for whole words, in capitals or not, and for nothing else', () => {
  for (const [word, text] of [['refund', 'a Refund, please'], ['refund', 'REFUND?'], ['refund', "the refund's late"], ['price list', 'your price\n list'], ['C++', 'is C++ ok'], ['#help', 'see #help'], ['a/b-test', 'the A/B-Test'], ['$5', 'for $5.'],
    ['R&D', 'r&d?'], ['me@x.co', 'to me@x.co!'], ['50%', '50% off'], ['über', 'ÜBER uns'], ["don't", 'I don’t'], ['é', 'e\u0301'], ['v1.2', 'v1.2']]) assert.equal(holds([word], text), true, `${word} in ${text}`);
  for (const [word, text] of [['refund', 'refunds'], ['refund', 'prerefund'], ['refund', 're fund'], ['refund', ''], ['v1.2', 'v1x2'], ['art', 'start'], ['ber', 'über'], ['$5', '$50']]) assert.equal(holds([word], text), false, `${word} not in ${text}`);
  assert.equal(holds(['a', 'refund'], 'my refund'), true, 'any of them');
  assert.equal(holds([], ''), true, 'no words: every message');
  assert.equal(holds([], undefined), true);
  assert.equal(holds([], 'x', { own: true }), true);
  assert.equal(holds([], 'x', { own: true, who: 'others' }), false);
  assert.equal(holds([], 'x', { who: 'others' }), true);
  assert.equal(ruleHolds({ ...make(), on: 'later' }, { text: 'x' }), false, 'a kind this release doesn\'t know');
});

test('its owner gets what was written as it is, and nothing in it can act, end the block or hide', () => {
  const news = { to: { surface: 'slack' }, text: 'refund ``` <!channel>\u202e now', own: false };
  assert.equal(ruleMessage({ spec: make(['refund', 'price']), news }, 'https://x.slack.com/archives/C1/p1'),
    'Someone wrote to me in a Slack channel, with “refund” in it:\n```\nrefund \'\'\' <!channel> now\n```\nhttps://x.slack.com/archives/C1/p1');
  assert.equal(ruleMessage({ spec: make(), news: { to: { surface: 'discord' }, text: ' ', own: true } }, 'javascript:x'), 'You wrote to me in a Discord channel:\n(no words, only a file or a mention)');
  assert.match(ruleMessage({ spec: make(), news, last: true }), /I hold back more of these for now/);
  const long = ruleMessage({ spec: make(), news: { ...news, text: '😀'.repeat(RULE_TEXT + 1) } });
  assert.ok(long.includes(`${'😀'.repeat(RULE_TEXT)}…`));
  assert.doesNotMatch(ruleMessage({ spec: make(), news: { ...news, text: '😀'.repeat(RULE_TEXT) } }), /…/, 'all of it is there');
});

test('it is said from what is saved, and what stays in the conversation has nothing of what was written', () => {
  assert.equal(ruleWords(make(['a', 'b'], 'others')), 'when anyone but you writes to me in a channel with “a” or “b” in it, message you what they wrote, with a link');
  assert.equal(ruleKept({ spec: make(), news: { text: 'secret' } }).includes('secret'), false);
});
