// The browser extension (extension/): what it takes from a page, and how it hands that to archie's own tab.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PAGE_CHAT } from '@archie/db';
import { PAGE_MOST } from '../public/chat.js';
import { addressOf, hand, MOST, read } from '../../../extension/page.js';

const file = (name) => readFile(new URL(`../../../extension/${name}`, import.meta.url), 'utf8');
/** With these as the browser's own names. */
async function inside(names, fn) {
  const before = Object.keys(names).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  for (const [k, value] of Object.entries(names)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  try { return await fn(); } finally { for (const [k, was] of before) { if (was) Object.defineProperty(globalThis, k, was); else delete globalThis[k]; } }
}

test('it asks for no site beforehand, takes no more than archie does, and has nothing secret or from elsewhere in it', async () => {
  const manifest = JSON.parse(await file('manifest.json'));
  assert.deepEqual([MOST, PAGE_MOST], [PAGE_CHAT.page, PAGE_CHAT.page]);
  assert.deepEqual(manifest.permissions, ['activeTab', 'scripting', 'storage']);
  assert.equal(manifest.host_permissions, undefined);
  assert.equal(manifest.content_scripts, undefined);
  for (const name of ['page.js', 'background.js', 'options.js', 'options.html']) assert.doesNotMatch(await file(name), /\bfetch\(|token=|<script[^>]*src="http|cookie/i, name);
  for (const size of [16, 48, 128]) assert.equal((await readFile(new URL(`../../../extension/icon-${size}.png`, import.meta.url))).readUInt32BE(16), size);
});

test('archie’s address: https or this computer, without what follows it', () => {
  assert.deepEqual(addressOf(' archie.example.com/x?y#z '), { origin: 'https://archie.example.com', pattern: 'https://archie.example.com/*' });
  assert.deepEqual(addressOf('http://localhost:3000'), { origin: 'http://localhost:3000', pattern: 'http://localhost/*' });
  for (const bad of ['', '  ', null, 'http://archie.example.com', 'javascript:alert(1)', 'file:///x', 'ftp://x.example']) assert.equal(addressOf(bad), null, String(bad));
});

test('what it takes: the selection, or else the article, or else the page; never a field', () => {
  // draft: what an editor there holds. As in a browser, a text has it only while the editor can be seen; stubborn: the page keeps it in sight.
  const page = ({ picked = '', body = '', parts = [], active = null, draft = '', stubborn = false, unshown = '', part = '', ...more }) => {
    const own = {};
    const live = [own]; // as in a browser: one list, and setting it changes what is in it
    const away = () => !stubborn && document.adoptedStyleSheets.some((s) => /\[contenteditable\][^{]*\{ visibility: hidden !important/.test(s.rules));
    const seen = (text) => (away() ? text : `${text}${draft}`);
    const document = { title: ' My\n page ', location: { href: 'https://me:secret@x.example/a?b#c' }, activeElement: active && { matches: () => true }, body: { checkVisibility: () => true, get innerText() { return seen(body); } }, get adoptedStyleSheets() { return live; }, set adoptedStyleSheets(to) { const now = [...to]; live.splice(0, live.length, ...now); },
      querySelectorAll: (which) => (which.startsWith('main') ? parts.map((text) => ({ checkVisibility: () => true, get innerText() { return seen(text); } })).concat(unshown ? { checkVisibility: () => false, innerText: unshown } : []) : which === '*' ? (part ? [{ innerText: '', matches: () => false, shadowRoot: tree }] : []) : draft ? [{}] : []), ...more };
    // part: a draft in a component of the page, which has a tree and styles of its own
    const theirs = [];
    const partAway = () => theirs.some((s) => /visibility: hidden !important/.test(s.rules));
    const tree = { get adoptedStyleSheets() { return theirs; }, set adoptedStyleSheets(to) { const now = [...to]; theirs.splice(0, theirs.length, ...now); }, activeElement: null, querySelectorAll: () => [] };
    const window = { getSelection: () => ({ toString: () => `${seen(picked)}${partAway() ? '' : part}` }), getComputedStyle: () => ({ visibility: away() ? 'hidden' : 'visible' }) };
    return inside({ document, window, CSSStyleSheet: class { replaceSync(rules) { this.rules = rules; } } }, () => { const got = read(1000); assert.deepEqual([live, theirs], [[own], []], 'the page is as it was'); return got; });
  };
  const article = 'word '.repeat(60).trim();
  return (async () => {
    assert.deepEqual(await page({ picked: ' just \u00a0 this \r\n\n\n\nbit ', body: 'all' }), { title: 'My\npage', url: 'https://x.example/a?b#c', text: 'just this\n\nbit', part: true });
    assert.equal((await page({ picked: 'typed', body: 'all of it', active: true })).text, 'all of it');
    assert.equal((await page({ body: `menu ${article} footer`, parts: ['short', article] })).text, article);
    assert.equal((await page({ body: `${'menu '.repeat(400)}`, parts: [article] })).text.startsWith('menu'), true, 'a small part of it is not the page');
    assert.equal((await page({ body: 'all', draft: ' my draft' })).text, 'all');
    assert.equal((await page({ body: `menu ${article}`, parts: [article], draft: ' my draft' })).text, article);
    assert.deepEqual(await page({ picked: 'picked', draft: ' my draft', body: 'all' }).then(({ text, part }) => [text, part]), ['picked', true]);
    assert.equal((await page({ body: 'all', draft: ' my draft', stubborn: true })).text, '', 'rather nothing than a draft');
    assert.equal((await page({ body: 'all', unshown: `${article} my draft` })).text, 'all', 'of an article that is not shown a browser gives everything');
    assert.deepEqual(await page({ body: 'all', part: 'my draft' }).then(({ text, part }) => [text, part]), ['all', undefined], 'selected in a component of the page');
    assert.equal((await page({ body: 'all', designMode: 'on' })).text, '');
    const long = await page({ body: 'x'.repeat(1001) });
    assert.deepEqual([long.text.length, long.cut, long.part], [1000, true, undefined]);
    assert.equal((await page({})).text, '');
  })();
});

test('it gives the page to archie’s tab until that has it, and to no other site', async () => {
  const run = (origin, takes, ms = 700) => {
    const posted = [];
    const on = new Set();
    const window = { location: { origin }, addEventListener: (_, fn) => on.add(fn), removeEventListener: (_, fn) => on.delete(fn), postMessage(data, to) {
      posted.push([data.archiePage.id, to]);
      if (posted.length === takes) for (const fn of on) { fn({ source: {}, data: { archiePageTaken: 'other' } }); fn({ source: window, data: { archiePageTaken: 'p1' } }); }
    } };
    return inside({ window }, () => hand({ id: 'p1' }, 'https://archie.example', ms)).then((taken) => ({ taken, posted, left: on.size }));
  };
  const got = await run('https://archie.example', 2);
  assert.deepEqual([got.taken, got.posted, got.left], [true, Array(2).fill(['p1', 'https://archie.example']), 0]);
  assert.equal((await run('https://archie.example', 0)).taken, false);
  assert.deepEqual((await run('https://elsewhere.example', 1)).posted, []);
});
