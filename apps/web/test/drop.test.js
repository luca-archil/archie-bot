// archie's own dropdown (public/drop.js): it answers like a <select>, by hand and by keyboard. How it looks and where it opens is for a browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDrop } from '../public/drop.js';

/** Just enough of a page: elements with a parent, attributes and classes. */
function browser() {
  const on = {};
  const watching = new Set();
  const element = () => {
    const attributes = new Map();
    const classes = new Set();
    const el = {
      children: [], parent: null, style: {}, scrollHeight: 100, disabled: false, box: { left: 20, right: 320, top: 100, bottom: 148, width: 300, height: 48 },
      get isConnected() { return el === document.body || !!el.parent?.isConnected; },
      classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) },
      setAttribute: (name, value) => attributes.set(name, value), removeAttribute: (name) => attributes.delete(name), getAttribute: (name) => attributes.get(name) ?? null,
      append(...kids) { for (const kid of kids) { kid.parent = el; el.children.push(kid); } },
      after(next) { next.parent = el.parent; el.parent.children.push(next); },
      remove() { el.parent.children = el.parent.children.filter((kid) => kid !== el); el.parent = null; },
      contains: (other) => { for (let at = other; at; at = at.parent) if (at === el) return true; return false; },
      closest: () => null, focus() { document.activeElement = el; }, scrollIntoView() {}, getBoundingClientRect: () => el.box, getClientRects: () => (el.isConnected ? [1] : []),
    };
    return el;
  };
  const document = { createElement: element, activeElement: null };
  document.body = element();
  const window = { innerWidth: 800, innerHeight: 600, addEventListener: (name, fn) => { on[name] = fn; }, MutationObserver: class { constructor(fn) { this.fn = fn; } observe() { watching.add(this.fn); } disconnect() { watching.delete(this.fn); } } };
  return { window, document, on, changed: () => { for (const fn of [...watching]) fn(); }, watching };
}
const FRUIT = [['a', 'Apple'], ['b', 'Banana'], ['c', 'Blueberry'], ['d', 'Cherry']];
function set(value, choices = FRUIT) {
  const page = browser();
  const pick = createDrop(page)('Fruit', choices, value);
  page.document.body.append(pick);
  const picked = [];
  pick.onchange = () => { picked.push(pick.value); };
  const press = (key, more = {}) => { const e = { key, prevented: false, stopped: false, preventDefault() { e.prevented = true; }, stopPropagation() { e.stopped = true; }, ...more }; pick.onkeydown(e); return e; };
  const menu = () => page.document.body.children.find((el) => el.className === 'drop-menu');
  const rows = () => menu().children[0].children;
  const marked = () => rows().findIndex((row) => row.classList.contains('at'));
  return { ...page, pick, picked, press, menu, rows, marked };
}

test('it says what is picked, and only tells when the person picks something else', () => {
  const { pick, picked, menu, rows } = set('b');
  assert.deepEqual([pick.value, pick.children[0].textContent, pick.ariaLabel, pick.getAttribute('role'), pick.getAttribute('aria-expanded')], ['b', 'Banana', 'Fruit', 'combobox', 'false']);
  pick.onclick();
  assert.equal(pick.getAttribute('aria-expanded'), 'true');
  assert.deepEqual(rows().map((row) => [row.textContent, row.getAttribute('role'), row.getAttribute('aria-selected')]), [['Apple', 'option', 'false'], ['Banana', 'option', 'true'], ['Blueberry', 'option', 'false'], ['Cherry', 'option', 'false']]);
  rows()[1].onclick();
  assert.deepEqual([picked, menu()], [[], undefined], 'the same again changes nothing');
  pick.onclick();
  rows()[3].onclick();
  assert.deepEqual([picked, pick.value, pick.children[0].textContent, menu()], [['d'], 'd', 'Cherry', undefined]);
  pick.value = 'a';
  assert.deepEqual([picked, pick.children[0].textContent], [['d'], 'Apple'], 'set by the page, not by the person');
  pick.onclick();
  pick.onclick();
  assert.equal(menu(), undefined, 'a second press closes it');
});

test('the keyboard opens it, moves in it, finds by typing, picks and leaves', () => {
  const { pick, picked, press, menu, rows, marked, document } = set('a');
  assert.equal(press('ArrowDown').prevented, true);
  assert.deepEqual([marked(), document.activeElement === pick, pick.getAttribute('aria-activedescendant')], [0, true, rows()[0].id]);
  for (const [key, at] of [['ArrowUp', 0], ['ArrowDown', 1], ['End', 3], ['ArrowDown', 3], ['Home', 0]]) { press(key); assert.equal(marked(), at, key); }
  press('b');
  assert.equal(marked(), 1);
  press('l');
  assert.equal(marked(), 2, 'letters in a row are one word');
  press('Enter', { repeat: true });
  assert.ok(menu(), 'a key held down picks nothing');
  press('Enter');
  assert.deepEqual([picked, menu()], [['c'], undefined]);
  press('Enter');
  press('Home');
  const esc = press('Escape');
  assert.deepEqual([esc.prevented, esc.stopped, menu(), pick.value], [true, true, undefined, 'c'], 'only the list closes, not the window around it');
  assert.equal(press('Escape').prevented, false, 'closed, the key is for the window');
  press('ArrowUp');
  assert.equal(pick.getAttribute('aria-controls'), menu().children[0].id);
  press('Tab');
  assert.deepEqual([menu(), pick.value, picked], [undefined, 'c', ['c']], 'nothing else was marked');
  assert.ok(!pick.getAttribute('aria-controls'), 'points at no list that is gone');
  press('ArrowUp');
  press('Home');
  assert.equal(press('Tab').prevented, false, 'the browser moves on to the next field');
  assert.deepEqual([menu(), pick.value, picked], [undefined, 'a', ['c', 'a']], 'with the marked choice, told once');
  assert.equal(press('c', { ctrlKey: true }).prevented, false);
  assert.equal(menu(), undefined, 'a shortcut of the browser stays one');
  press('d');
  assert.ok(menu(), 'a letter opens it');
});

test('it closes with a press elsewhere, without its button, and when another one opens; it stays on the screen', () => {
  const page = set('a');
  const { pick, on, menu, document, changed, watching, window } = page;
  pick.onclick();
  on.pointerdown({ target: menu() });
  assert.ok(menu());
  on.pointerdown({ target: document.body });
  assert.equal(menu(), undefined);
  assert.equal(watching.size, 0);
  pick.onclick();
  changed();
  assert.ok(menu(), 'something else on the page changed');
  pick.disabled = true;
  changed();
  assert.equal(menu(), undefined);
  pick.disabled = false;
  pick.box = { left: 700, right: 1000, top: 540, bottom: 588, width: 300, height: 48 };
  pick.onclick();
  const { left, width, top, height } = Object.fromEntries(Object.entries(menu().style).map(([k, v]) => [k, parseFloat(v)]));
  assert.ok(left >= 0 && left + width <= window.innerWidth && top >= 0 && top + height <= pick.box.top, 'over its button when there is no room under it');
  document.body.children = document.body.children.filter((el) => el !== pick);
  pick.parent = null;
  changed();
  assert.equal(menu(), undefined, 'the page was drawn again without it');
});

test('a choice can have a second line, which is not part of its name', () => {
  const { pick, press, rows, marked } = set('a', [['a', 'Never', 'It waits'], ['b', 'Often', 'Never quiet'], ['c', 'Now and then']]);
  assert.equal(pick.children[0].textContent, 'Never');
  pick.onclick();
  assert.deepEqual(rows().map((row) => [row.textContent, row.children[0]?.textContent, row.children[0]?.children[0].textContent]), [['', 'Never', 'It waits'], ['', 'Often', 'Never quiet'], ['Now and then', undefined, undefined]]);
  press('o');
  assert.equal(marked(), 1);
  press('Enter');
  assert.deepEqual([pick.value, pick.children[0].textContent], ['b', 'Often']);
});
