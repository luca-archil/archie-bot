// What a bot writes, as Slack shows it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSlack } from '../src/index.js';
import { createFakeSlack } from '../src/fake-slack.js';
import { slackText } from '../src/format.js';

test('Markdown becomes what Slack shows, never longer; code and what only looks like it stay', () => {
  for (const [from, to] of [
    ['**Tea** and **two words**, ~~coffee~~.', '*Tea* and *two words*, ~coffee~.'],
    ['## Today ##\n# **All** of it\n### Run `x`', '*Today*\n*All of it*\nRun `x`'],
    ['- one\n  * two\n1. three\n-5 and 3 - 2', '• one\n  • two\n1. three\n-5 and 3 - 2'],
    ['[the docs](https://a.example/x_(y)?a=1&amp;b=2) and **[b](https://b.example)**', 'the docs (https://a.example/x_(y)?a=1&amp;b=2) and *b (https://b.example)*'],
    ['[https://bank.example](https://evil.example)', 'https://bank.example (https://evil.example)'],
    ['[https://a.example](https://a.example)', 'https://a.example'],
    ['```js\n- **a** # b\n```\n**b**', '```\n- **a** # b\n```\n*b*'],
    ['use `**kwargs**` or **`x`**', 'use `**kwargs**` or *`x`*'],
    ['```\n**never closed**', '```\n**never closed**'],
  ]) {
    assert.equal(slackText(from), to);
    assert.ok(to.length <= from.length, from);
  }
  for (const same of ['*bold* and _italic_ already', 'src/**/a.js and lib/**/b.js', '2 ** 3 ** 4', 'a **b', '__init__', '#channel', '[x] done', '[a](javascript:x)', '---', '', 'odd \uE000 **x**']) assert.equal(slackText(same), same);
  const start = Date.now();
  for (const long of ['['.repeat(4000), '**a'.repeat(1300), '# '.repeat(2000), ' '.repeat(4000), `# a${' '.repeat(3990)}b`, '[a](https://'.repeat(330), `[a](https://${'('.repeat(3900)}`]) slackText(long);
  assert.ok(Date.now() - start < 1000, 'no text keeps it busy');
});

test('in answers and their previews, not on a card, which shows exactly what is agreed to; no text can ping or hide an address', async () => {
  const fake = createFakeSlack();
  const slack = createSlack({ ...fake, fetch: fake.fetch });
  const to = { channelId: 'C1', threadId: '1.1' };
  const text = '**Hi** [here](https://a.example) <!channel> <https://b.example|c>';
  const shown = '*Hi* here (https://a.example) &lt;!channel&gt; &lt;https://b.example|c&gt;';
  const sent = await slack.reply(to, text);
  assert.equal(fake.messages.at(-1).text, shown);
  await slack.edit(sent, `${text}!`);
  assert.equal(fake.messages.find((m) => m.ts === sent.messageId).text, `${shown}!`);
  await slack.reply(to, text, { small: '**small**' });
  assert.deepEqual(fake.messages.at(-1).blocks.map((b) => (b.text ?? b.elements[0]).text), [shown, '**small**']);
  const card = await slack.card(to, '**Allow** [x](https://a.example)', [{ action: 'yes', label: 'Allow' }]);
  assert.equal(fake.messages.at(-1).text, '**Allow** [x](https://a.example)');
  assert.equal(fake.messages.at(-1).blocks[0].text.text, '**Allow** [x](https://a.example)');
  await slack.edit(card, 'Allowed: **x**');
  assert.equal(fake.messages.find((m) => m.ts === card.messageId).text, 'Allowed: **x**');
});
