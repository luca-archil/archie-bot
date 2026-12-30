import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPageFetcher, saysNothing } from '../src/index.js';
import { tidyLines, whatChanged, wordsOfHtml } from '../src/words.js';
import { Readable } from 'node:stream';

test('a page is its words, a line for each block, whatever stands between them', () => {
  assert.equal(wordsOfHtml(`<!doctype html><html><head><title>Lamp &amp; Co</title><style>p { color: red }</style><script nonce="x1">if (a < b) "<p>no</p>"</script></head>
    <body><!-- made at 12:01 <p>no</p> --><h1 class="a > b">A <em>red</em>\n lamp</h1><svg><text>no</text></svg><table><tr><td>Price</td><td>&euro;&nbsp;60&#46;5&#x30;</td></tr></table>
    <p>In stock<br>since May<p>1 < 2 &unknown; &#0;<a title='>' href="/x?t=1">more</a></body>`),
  'Lamp & Co\nA red lamp\nPrice € 60.50\nIn stock\nsince May\n1 < 2 &unknown; more');
  const page = (token) => `<script nonce="${token}">${token}</script><a href="/?s=${token}">Buy</a><!-- ${token} -->`;
  assert.equal(wordsOfHtml(page('a')), wordsOfHtml(page('b')), 'what is made anew for every visitor is no change');
  for (const [html, words] of [['a<script>b', 'a'], ['a<!-- b', 'a'], ['a<svg/>b', 'a\nb'], ['<svg class="i" /><p>Price: $199</p><svg><circle/></svg><p>Buy now</p>', 'Price: $199\nBuy now'], ['a<script src="x"/>b</script>c', 'a\nc'], ['a<b title="c', 'a'], ['', ''], ['<div id=app></div>', ''], ['a\0b\ud800', 'a b\ufffd'], ['a <', 'a <']]) {
    assert.equal(wordsOfHtml(html), words, JSON.stringify(html));
  }
  assert.equal(wordsOfHtml('a<script src="x"/><p>b</p><script>c</script>', { xml: true }), 'a\nb');
  assert.equal(tidyLines(' a \r\n\n\tb\u200b '), 'a\nb');
});

test('a broken page takes no longer than a good one', () => {
  for (const part of ['<svg>', '<!--', '<a "', "<p '", '<', '<script>', '&#', '</svg', '<svg></svg ']) {
    const from = performance.now();
    wordsOfHtml(part.repeat(Math.floor(262_144 / part.length)));
    assert.ok(performance.now() - from < 1500, part);
  }
});

test('what is new and what is gone, line by line and not without end', () => {
  assert.deepEqual(whatChanged('Lamp\n60 dollars\nBuy\nBuy', 'Lamp\n49 dollars\nBuy'), { new: ['49 dollars'], gone: ['60 dollars', 'Buy'] });
  assert.deepEqual(whatChanged('a\nb', 'b\na'), { new: [], gone: [] });
  assert.deepEqual(whatChanged('', 'a'), { new: ['a'], gone: [] });
  const [start, end] = ['start '.repeat(2000), ' end'.repeat(2000)];
  const inLong = whatChanged(`${start}60 dollars${end}`, `${start}49 dollars${end}`);
  assert.match(inLong.new[0], /^….{200}49 dollars.{190,200}…$/);
  assert.match(inLong.gone[0], /^….{200}60 dollars.{190,200}…$/);
  const long = whatChanged('', `${'x'.repeat(3000)}\n${'y'.repeat(3000)}\nz`);
  assert.deepEqual(long.new.map((l) => l.length), [3000, 1001]);
});

test('only an answer of nothing else means that there is nothing to say', () => {
  for (const yes of ['[quiet]', ' **[quiet]** \n', '`[Quiet]`.']) assert.ok(saysNothing(yes), yes);
  for (const no of ['', null, 'quiet', 'It is [quiet] there now.', 'It is 49 dollars now! The page says:\n[quiet]', '[quiet]\nStill 60 dollars.', '49 dollars!']) assert.ok(!saysNothing(no), String(no));
});

test('the fetcher gives the words, and plain text as it is', async () => {
  const get = (body, type) => createPageFetcher({ lookupAll: async () => [{ address: '93.184.216.34', family: 4 }],
    getResponse: async () => Object.assign(Readable.from([body]), { statusCode: 200, headers: { 'content-type': type } }) })('https://pages.foo.com/');
  const [a, b] = [await get('<p>Hi</p><script>1</script>', 'text/html; charset=utf-8'), await get('<p>Hi</p><script>2</script>', 'text/html')];
  assert.deepEqual([a.text, a.hash === b.hash, a.raw === b.raw], ['Hi', true, false]);
  assert.equal((await get('<p>Hi</p>\n', 'text/plain')).text, '<p>Hi</p>');
});
