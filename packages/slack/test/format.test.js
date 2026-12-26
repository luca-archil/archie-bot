// What a bot writes, as Slack shows it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSlack } from '../src/index.js';
import { createFakeSlack } from '../src/fake-slack.js';
import { slackParts, slackText } from '../src/format.js';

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
    ['[download](https://example.test/a;**b**) and [**x**](https://example.test/~~c~~)', 'download (https://example.test/a;**b**) and *x* (https://example.test/~~c~~)'],
    ['see https://example.test/;**b** and **https://a.example**, [see https://a.example/;**x**](https://b.example/;**y**)', 'see https://example.test/;**b** and *https://a.example*, see https://a.example/;**x** (https://b.example/;**y**)'],
    ['# The files in src/**/a.js\n# **Now** src/**/a.js\n# See [x](https://a.example/**)', 'The files in src/**/a.js\n*Now* src/**/a.js\nSee x (https://a.example/**)'],
    ['```\n**never closed**', '```\n**never closed**'],
  ]) {
    assert.equal(slackText(from), to);
    assert.ok(to.length <= from.length, from);
  }
  for (const same of ['*bold* and _italic_ already', 'src/**/a.js and lib/**/b.js', '2 ** 3 ** 4', 'a **b', '__init__', '#channel', '[x] done', '[a](javascript:x)', '---', '', 'odd \uE000 **x**', 'odd \uE001 **x**']) assert.equal(slackText(same), same);
  const start = Date.now();
  for (const long of ['['.repeat(4000), '**a'.repeat(1300), '# '.repeat(2000), ' '.repeat(4000), `# a${' '.repeat(3990)}b`, '[a](https://'.repeat(330), `[a](https://${'('.repeat(3900)}`, `https://${'*'.repeat(3900)}`, 'https://'.repeat(500), '[https://'.repeat(440)]) slackText(long);
  assert.ok(Date.now() - start < 1000, 'no text keeps it busy');
});

test('a code block longer than one message is code in each of them, and so in blocks', async () => {
  const fake = createFakeSlack();
  const slack = createSlack({ ...fake, fetch: fake.fetch });
  const lines = Array.from({ length: 400 }, (_, i) => `- **line ${i}** of it`);
  const text = `**Before**\n\`\`\`js\n${lines.join('\n')}\n\`\`\`\n**After**`;
  const parts = slack.parts(text);
  assert.ok(parts.length > 2 && parts.every((p) => p.length <= 3500));
  for (const part of parts) await slack.reply({ channelId: 'C1', threadId: '1.1' }, part);
  const sent = fake.messages.slice(-parts.length).map((m) => m.text);
  await slack.reply({ channelId: 'C1', threadId: '1.1' }, parts[0], { small: 'x' });
  const blocks = fake.messages.at(-1).blocks.filter((b) => b.type === 'section').map((b) => b.text.text);
  assert.ok(blocks.length > 1);
  for (const [shown, of] of [[sent, lines], [blocks, [parts[0].split('```')[1].replace(/^js/, '')]]]) {
    assert.ok(shown.every((s) => s.split('```').length % 2 === 1), 'every one opens and closes its own');
    const code = shown.map((s) => s.split('```')[1]).join('');
    assert.equal(code.replace(/\s/g, ''), of.join('').replace(/\s/g, ''), 'sign for sign; a cut may fall on any space');
    assert.ok(shown[0].startsWith('*Before*\n```\n'));
  }
  assert.ok(sent.at(-1).endsWith('```\n*After*'));
  const plain = 'word '.repeat(2000);
  assert.ok(slack.parts(plain).every((p) => p.length <= 3500 && !p.includes('`')));
});

test('cutting a code block changes nothing in it, wherever the cut falls', () => {
  const code = Array.from({ length: 60 }, (_, i) => `${' '.repeat((i % 4) * 4)}step_${i}(a, b)${i % 7 ? '' : '\n'}`).join('\n');
  /** The code in the messages, without the fences that were added: lines go on where they were cut. */
  const codeOf = (parts) => parts.filter((p) => p.includes('```')).map((p) => /```(?:py)?\n([\s\S]*?)\n```/.exec(p)[1]).join('\n');
  for (let lead = 0; lead < 260; lead++) { // so that the cut falls on every place, the fences too
    const text = `${'x'.repeat(lead)}\n\`\`\`py\n${code}\n\`\`\`\nAnd ${'more words '.repeat(lead % 40)}`.trim();
    const parts = slackParts(text, 200);
    assert.ok(parts.every((p) => p.length <= 200 && p.trim() && (p.match(/`+/g) ?? []).every((t) => t === '```') && p.split('```').length % 2 === 1 && !/```\w*\n*```/.test(p)), String(lead));
    assert.equal(codeOf(parts), code, String(lead));
    assert.equal(parts.join('').replace(/```(py)?|\s/g, ''), text.replace(/```(py)?|\s/g, ''), String(lead));
  }
  const line = `\`\`\`\n${'😀'.repeat(300)}\n\`\`\``;
  const parts = slackParts(line, 101);
  assert.ok(parts.every((p) => p.length <= 101 && p.isWellFormed()));
  assert.equal(parts.map((p) => p.slice(4, -4)).join(''), '😀'.repeat(300), 'one line longer than a message');
  const start = Date.now();
  for (const long of ['```'.repeat(5000), '``` '.repeat(5000), '`'.repeat(20_001), `${' '.repeat(9000)}\`\`\`${' '.repeat(9000)}`]) slackParts(long, 3500);
  assert.ok(Date.now() - start < 1000);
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
