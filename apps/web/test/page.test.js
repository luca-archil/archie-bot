// The page's own script, with a stand-in for the browser: whose facts it shows when sessions end and change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STEPS } from '@archie/core';
import { ALONE, GUEST_LEVELS, HAND_OFFS, JOIN_LEVELS, SUGGESTIONS, WHY } from '@archie/db';
import { readFile } from 'node:fs/promises';
import { PERSONALITIES, SAMPLES } from '../public/personalities.js';
import { createChat, PAGE_MOST, tidyPage, written } from '../public/chat.js';
import { around, createSearch, pieces } from '../public/search.js';
import { unpack } from '../src/api/chat.js';
import { createFeed, feedDays } from '../public/feed.js';
import { createLinks } from '../public/links.js';
import { createDrop } from '../public/drop.js';
import { broughtWords, FILE_MAX, leftWords, planWords, readBotFile, visible } from '../public/move.js';
import { readShared, shareLink, tidy } from '../public/share.js';

const script = (await readFile(new URL('../public/app.js', import.meta.url), 'utf8')).replace(/^import .*$/gm, '');
const AsyncFunction = (async () => {}).constructor;

function element() {
  return {
    hidden: false, disabled: false, textContent: '', value: '', className: '', children: [], dataset: {}, style: { setProperty() {} },
    classList: { toggle() {} }, open: false, showModal() { this.open = true; }, close() { if (this.open) setImmediate(() => this.onclose?.()); this.open = false; }, // a browser tells it a moment later, too
    append(...kids) { for (const kid of kids) this.appendChild(kid); },
    appendChild(kid) { this.children.push(kid); if (typeof kid !== 'string') kid.remove = () => { this.children = this.children.filter((k) => k !== kid); }; if (typeof kid !== 'string') kid.after = (next) => this.insertBefore(next, this.children[this.children.indexOf(kid) + 1]); return kid; },
    replaceChildren(...kids) { this.children = kids; },
    insertBefore(kid, next) { kid.remove = () => { this.children = this.children.filter((k) => k !== kid); }; const at = this.children.indexOf(next); this.children.splice(at < 0 ? this.children.length : at, 0, kid); return kid; }, prepend(...kids) { this.children.unshift(...kids); }, before() {}, get lastChild() { return this.children.at(-1); }, get firstChild() { return this.children[0]; }, setAttribute() {}, removeAttribute() {}, focus() {}, scrollIntoView() {}, getClientRects: () => [1],
    contains: () => false, closest: () => null, getBoundingClientRect: () => ({ top: 0, bottom: 0, height: 0 }), querySelector: () => element(), querySelectorAll: () => [],
  };
}
const textOf = (el) => typeof el === 'string' ? el : [el.textContent, ...el.children.map(textOf)].join(' ');

/** Opens the page. `answers.state` is called for every GET /api/state. */
async function open(answers, browser = new Set()) {
  const els = new Map();
  const $ = (id) => { if (!els.has(id)) els.set(id, element()); return els.get(id); };
  const waits = new Map(); // what the page asked to be called for later, by the clock
  let n = 0;
  let giveUp = () => {};
  const AbortSignal = { timeout: () => ({ ended: new Promise((_, no) => { giveUp = () => no(new Error('timed out')); }) }) };
  const fetch = async (path, { signal, body: sent } = {}) => {
    signal?.ended.catch(() => {}); // only the wait that is raced below may fail
    const { status = 200, body = {} } = path === '/api/bots' ? await answers.bots(sent && JSON.parse(sent)) : path === '/api/adding' ? await answers.adding() : path.startsWith('/api/people') ? await answers.people(path) : path === '/api/logout' ? await answers.logout?.() ?? {} : path === '/api/state' ? await Promise.race([answers.state(), ...(signal ? [signal.ended] : [])])  : path === '/api/connections/list' ? await answers.tools?.() ?? { body: { open: false, tools: [] } } : path.startsWith('/api/connections') ? await answers.change(path, sent && JSON.parse(sent)) : await Promise.race([answers.other?.(path, sent && (sent instanceof Blob ? sent : JSON.parse(sent))), ...(signal ? [signal.ended] : [])]) ?? {};
    return { ok: status === 200, status, json: async () => body };
  };
  const on = {};
  const kept = new Map(Object.entries(answers.kept ?? {}));
  const sessionStorage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => { kept.set(k, v); }, removeItem: (k) => { kept.delete(k); } };
  const document = { hidden: false, getElementById: $, createElement: element, querySelectorAll: () => [], addEventListener: (name, fn) => { on[name] = fn; }, body: element(), documentElement: element(), activeElement: element() };
  const been = structuredClone(answers.been) ?? [{ state: null, url: undefined }]; // the browser's history, and which entry it is at
  let at = answers.at ?? 0;
  const heard = {};
  const went = []; // the other sites it was sent to
  const history = {
    replaceState(state, _, url = been[at].url) { been[at] = { state: structuredClone(state), url }; },
    pushState(state, _, url = been[at].url) { been.splice(++at, Infinity, { state: structuredClone(state), url }); },
  };
  const walk = (steps) => { at += steps; heard.popstate({ state: been[at].state }); };
  const page = {}; // later: the browser takes its time to go back, until the test calls it
  const go = (steps) => { if (!page.later) return walk(steps); const before = page.later; page.later = () => { page.later = null; if (before !== true) before(); walk(steps); }; };
  Object.assign(history, { go, back: () => go(-1) });
  Object.defineProperty(history, 'state', { get: () => been[at].state });
  const window = { addEventListener: (name, fn) => { heard[name] = fn; }, scrollTo() {}, localStorage: answers.device ?? { getItem: () => null, setItem() {} }, ResizeObserver: class { constructor(fn) { this.fn = fn; } observe(el) { el.resized = this.fn; } }, postMessage: (data, to) => { answers.posted?.push([data, to]); } };
  const figures = { bots: [{ figure: '', colour: 'sun' }], machine: '', asleep: '', oops: '', crew: '', avatars: { cat: ['Cat', ''], mug: ['Mug', ''] }, backgrounds: { lilac: ['Lilac', '#b7a2ff'], sun: ['Yellow', '#ffc83a'], sky: ['Blue', '#90d0ff'] } };
  class BroadcastChannel {
    constructor() { browser.add(this); }
    postMessage(data) { for (const other of browser) if (other !== this) other.onmessage?.({ data }); }
  }
  const show = (visible) => { document.hidden = !visible; on.visibilitychange(); };
  answers.opened?.({ show, $, been, walk, at: () => at }); // for a test that acts before the page has finished opening
  await new AsyncFunction('createDrop', 'createLinks', 'tidyPage', 'readShared', 'shareLink', 'tidy', 'broughtWords', 'FILE_MAX', 'leftWords', 'planWords', 'readBotFile', 'visible', 'createPhone', 'PERSONALITIES', 'SAMPLES', 'createChat', 'createFeed', 'createSearch', 'window', 'figures', 'requestAnimationFrame', 'document', 'BroadcastChannel', 'location', 'history', 'fetch', 'setTimeout', 'clearTimeout', 'AbortSignal', 'navigator', 'sessionStorage', 'performance', script)(
    createDrop, createLinks, tidyPage, readShared, shareLink, tidy, broughtWords, FILE_MAX, leftWords, planWords, readBotFile, visible, () => ({ look: async () => 'none', on: async () => {}, off: async () => {}, leave() {}, onOpen() {}, ...answers.phone }), PERSONALITIES, SAMPLES, createChat, createFeed, createSearch, window, figures, () => {}, document, BroadcastChannel,
    { hash: answers.hash ?? '', search: answers.search ?? '', origin: 'https://archie.test', assign: (to) => { went.push(to); } }, history, fetch, (fn, ms, ...args) => { waits.set(++n, { ms, fn: () => fn(...args) }); return n; }, (id) => { waits.delete(id); }, AbortSignal, { locks: { request: async (...args) => args.at(-1)() }, geolocation: answers.geolocation, permissions: answers.permissions }, sessionStorage, { getEntriesByType: () => [{ type: answers.arrived ?? 'navigate' }] });
  const due = () => [...waits.values()].map((w) => w.ms);
  const clock = () => { const now = [...waits.values()]; waits.clear(); for (const w of now) w.fn(); };
  return Object.assign(page, { $, window, hear: (data, more = {}) => heard.message({ source: window, origin: 'https://archie.test', data, ...more }), document, went, kept, been, walk, at: () => at, show, due, clock, giveUp: () => giveUp(), shown: () => ['memory', 'memory-facts', 'memory-suggestions'].map((id) => textOf($(id))).join(' ') });
}
const stateOf = (name) => ({ body: {
  machine: 'ready', chats: [{ surface: 'slack', workspaceId: 'T1', id: 'U1' }], claude: { auth: 'login', signedIn: true, checkedAt: null }, bots: [{ id: 'b-notes', name: 'notes', job: 'x', ready: true }], maxBots: 3, signInOpen: true, ownKeyOpen: false, templates: [{ id: 'notes', title: 'Notes', job: 'x' }],
  memory: { facts: [{ id: '1', text: `${name} is tall`, bot: 'notes' }], suggestions: [{ id: '2', text: `${name} is loud`, bot: 'notes' }] },
} });
const signedOut = { status: 401, body: { error: 'signed_out' } };

/** Everything under an element, and the way a person gets to a bot's settings: all its parts are on the page, one is in sight. */
const within = (el) => (typeof el === 'string' ? [] : [el, ...el.children.flatMap(within)]);
const openCard = (page) => within(page.$('bots')).find((el) => el.className === 'open').onclick();
const openSettings = openCard;
const rowOf = (page, name) => within(page.$('part-list')).find((el) => el.onclick && textOf(el).includes(name));
/** What a new bot is for, on its form. */
const kindOf = (page) => within(page.$('bot-templates')).find((el) => el.choices);
/** A choice on a bot's page, by its key, and picking another one there. A question that opens is answered with yes, or not at all. */
const choiceOf = (page, key) => within(page.$('part-list')).find((el) => el.dataset.key === key);
async function choose(page, key, value, yes = null) {
  const el = choiceOf(page, key);
  assert.ok(el.choices.some(([one]) => one === value), `${key}: ${value}`);
  el.value = value;
  const done = el.onchange();
  if (yes !== null) { assert.equal(page.$('ask').open, true, 'it asks first'); page.$(yes ? 'ask-yes' : 'ask-no').onclick(); } else assert.equal(page.$('ask').open, false, 'no question');
  await done;
}
const undoOf = (page) => within(page.$('saved')).find((el) => el.textContent === 'Undo');
const openTool = (page, name) => within(page.$('tool-list')).find((el) => el.onclick && textOf(el).includes(name)).onclick();
/** The one list to connect a new tool from, and picking one by the name it is listed under. */
const newTools = (page) => page.$('connect-new').children[0];
const pickTool = (page, label) => { const el = newTools(page); el.value = el.choices.find(([, text]) => text === label)[0]; el.onchange(); };
const pickOwn = (page) => pickTool(page, 'Another one, by its address');
const tick = () => new Promise((r) => { setImmediate(r); });
/** Presses a button that brings the page up to date, and waits until it has. */
async function refresh(page) { page.$('check').onclick(); for (let i = 0; i < 20; i++) await tick(); }

test('facts leave the page, hidden ones too, as soon as the person has signed out, whatever comes of asking again', async () => {
  const answers = { state: () => stateOf('Sam') };
  let page = await open(answers);
  assert.match(page.shown(), /Sam is tall[\s\S]*Sam is loud/);
  assert.match(page.$('memory-used').textContent, /channels where others read their answers/);
  assert.match(page.$('memory-tools').textContent, /Connect only tools you trust/);
  assert.equal(page.$('memory').hidden, false);
  for (const after of [{}, { status: 500, body: { error: 'failed' } }]) {
    await refresh(page);
    assert.match(page.shown(), /Sam is tall/);
    let late;
    answers.logout = () => new Promise((r) => { late = r; });
    answers.state = () => signedOut;
    const out = page.$('logout').onclick();
    assert.equal(page.$('memory').hidden, true, 'before the server has answered');
    assert.doesNotMatch(page.shown(), /Sam/);
    assert.deepEqual(page.due(), []);
    late(after);
    await out;
    assert.doesNotMatch(page.shown(), /Sam/);
    assert.match(page.$('welcome-title').textContent, /signed out/);
    answers.state = () => stateOf('Sam');
    page = await open(answers);
  }
});

test('a refresh that fails, or finds the session over, shows no facts; the next person sees only their own', async () => {
  const answers = { state: () => stateOf('Sam') };
  const page = await open(answers);
  for (const gone of [{ status: 500, body: { error: 'failed' } }, signedOut]) {
    answers.state = () => stateOf('Sam');
    await refresh(page);
    assert.match(page.shown(), /Sam is tall/);
    answers.state = () => gone;
    await refresh(page);
    assert.equal(page.$('memory').hidden, true);
    assert.doesNotMatch(page.shown(), /Sam/);
  }
  answers.state = () => stateOf('Kim');
  await refresh(page);
  assert.match(page.shown(), /Kim is tall/);
  assert.doesNotMatch(page.shown(), /Sam/);
});

test('an answer still on its way when the person signs out is not shown', async () => {
  const answers = { state: () => stateOf('Sam') };
  const page = await open(answers);
  let late;
  answers.state = () => new Promise((r) => { late = r; });
  await refresh(page);
  assert.ok(late);
  answers.state = () => signedOut;
  await page.$('logout').onclick();
  late(stateOf('Sam'));
  for (let i = 0; i < 20; i++) await tick();
  assert.equal(page.$('memory').hidden, true);
  assert.doesNotMatch(page.shown(), /Sam/);
  assert.equal(page.$('welcome').hidden, false);
});

test('two tabs: signing out, or someone else signing in, takes the facts off the other one at once', async () => {
  const browser = new Set();
  const answers = { state: () => stateOf('Sam') };
  const idle = await open(answers, browser);
  const used = await open(answers, browser);
  for (let i = 0; i < 20; i++) await tick();
  assert.match(idle.shown(), /Sam is tall/);
  let late = [];
  answers.state = () => new Promise((r) => { late.push(r); });
  const out = used.$('logout').onclick();
  while (!late.length) await tick(); // the other tab asks; this one has nothing left to ask about
  assert.doesNotMatch(idle.shown(), /Sam/);
  assert.equal(idle.$('memory').hidden, true);
  for (const answer of late) answer(signedOut);
  await out;
  for (let i = 0; i < 20; i++) await tick();
  answers.state = () => stateOf('Kim');
  await open(answers, browser);
  for (let i = 0; i < 20; i++) await tick();
  assert.match(idle.shown(), /Kim is tall/);
  assert.doesNotMatch(idle.shown(), /Sam/);
});

test('a tab out of sight holds no facts, and shows them again only after asking whose session it is', async () => {
  const answers = { state: () => stateOf('Sam') };
  const page = await open(answers);
  page.show(false);
  assert.doesNotMatch(page.shown(), /Sam/);
  let late;
  answers.state = () => new Promise((r) => { late = r; });
  page.show(true);
  await tick(); // it asks once no tab is deleting the account
  assert.equal(page.$('memory').hidden, true);
  late(stateOf('Kim'));
  for (let i = 0; i < 20; i++) await tick();
  assert.match(page.shown(), /Kim is tall/);
});

const settle = async () => { for (let i = 0; i < 20; i++) await tick(); };

test('an idle tab finds out by itself that the session changed, without word from another tab', async () => {
  const answers = { state: () => stateOf('Sam') };
  const page = await open(answers);
  assert.deepEqual(page.due(), [10_000]);
  const button = page.$('memory-facts').children[0];
  page.clock();
  await settle();
  assert.equal(page.$('memory-facts').children[0], button, 'nothing new: the buttons stay the same ones');
  answers.state = () => stateOf('Kim');
  page.clock();
  await settle();
  assert.match(page.shown(), /Kim is tall/);
  assert.doesNotMatch(page.shown(), /Sam/);
  answers.state = () => signedOut;
  page.clock();
  await settle();
  assert.doesNotMatch(page.shown(), /Kim/);
  assert.equal(page.$('welcome').hidden, false);
  assert.deepEqual(page.due(), []);
});

test('an idle tab that gets no answer, or half of one, drops the facts, says nothing, and keeps asking', async () => {
  const answers = { state: () => stateOf('Sam') };
  const page = await open(answers);
  for (const none of [() => new Promise(() => {}), () => ({ body: {} }), () => ({ status: 500, body: { error: 'failed' } })]) {
    assert.match(page.shown(), /Sam is tall/);
    answers.state = none;
    page.clock();
    await settle();
    page.giveUp();
    await settle();
    assert.doesNotMatch(page.shown(), /Sam/);
    assert.equal(page.$('memory').hidden, true);
    assert.equal(page.$('notice').textContent, '');
    assert.deepEqual(page.due(), [10_000]);
    answers.state = () => stateOf('Sam');
    page.clock();
    await settle();
  }
});

test('a tab out of sight stays empty, also when something in it or another tab makes it ask', async () => {
  const browser = new Set();
  const answers = { state: () => stateOf('Sam') };
  const page = await open(answers, browser);
  page.show(false);
  await refresh(page);
  assert.doesNotMatch(page.shown(), /Sam/);
  await open(answers, browser); // tells the others
  page.clock();
  await settle();
  assert.doesNotMatch(page.shown(), /Sam/);
  assert.equal(page.$('memory').hidden, true);
  assert.deepEqual(page.due(), []);
  page.show(true);
  await settle();
  assert.match(page.shown(), /Sam is tall/);
});

test('the clock leaves the screen alone while something the person asked for is under way, and keeps no facts meanwhile', async () => {
  const answers = { state: () => stateOf('Sam') };
  const page = await open(answers);
  await settle(); // the look at the wakes is over too
  let made;
  answers.bots = () => new Promise((r) => { made = r; });
  page.$('bot-form').onsubmit({ preventDefault() {} });
  await settle();
  assert.ok(made);
  let looks = 0;
  answers.state = () => { looks++; return stateOf('Sam'); };
  page.clock();
  await settle();
  assert.equal(looks, 0);
  assert.doesNotMatch(page.shown(), /Sam/);
  made({});
  await settle();
  assert.equal(looks, 1);
  assert.match(page.shown(), /Sam is tall/);
  assert.deepEqual(page.due(), [10_000]);
});

test('coming back to the tab does not wipe why a sign-in failed', async () => {
  const answers = { state: () => signedOut, search: '?problem=not_invited' };
  const page = await open(answers);
  const why = page.$('welcome-text').textContent;
  page.show(false);
  page.show(true);
  await settle();
  assert.equal(page.$('welcome-text').textContent, why);
  assert.equal(page.$('welcome').hidden, false);
});

test('an answer on its way when another tab changes the session is not shown, also while an action is under way', async () => {
  const browser = new Set();
  const answers = { state: () => stateOf('Sam') };
  const page = await open(answers, browser);
  await settle();
  let late;
  answers.state = () => new Promise((r) => { late = r; });
  page.clock(); // asks
  await settle();
  let made;
  answers.bots = () => new Promise((r) => { made = r; });
  page.$('bot-form').onsubmit({ preventDefault() {} });
  await settle();
  assert.ok(late && made);
  for (const other of browser) other.onmessage?.({ data: 'session' });
  assert.doesNotMatch(page.shown(), /Sam/);
  late(stateOf('Sam'));
  await settle();
  assert.doesNotMatch(page.shown(), /Sam/);
  assert.equal(page.$('memory').hidden, true);
  answers.state = () => stateOf('Kim');
  made({});
  await settle();
  assert.match(page.shown(), /Kim is tall/);
  assert.doesNotMatch(page.shown(), /Sam/);
});

test('a new bot starts from a ready-made personality that can be changed, and an unfinished one from its own', async () => {
  const sent = [];
  let bots = [];
  const browser = new Set();
  const answers = { state: () => { const s = stateOf('Sam'); s.body.bots = bots; return s; }, bots: (body) => { sent.push(body.personality); return {}; } };
  const page = await open(answers, browser);
  await settle();
  page.$('bot-first').onclick();
  const parts = () => within(page.$('bot-voice'));
  const drop = () => parts().find((el) => el.choices);
  const picked = () => drop().choices.find(([value]) => value === drop().value)[1];
  const field = () => parts().find((el) => el.id === 'bot-personality');
  const choose = (name) => { drop().value = drop().choices.find(([, text]) => text === name)[0]; drop().onchange(); };
  const heard = () => (page.$('bot-sample').hidden ? '' : page.$('bot-sample').textContent);
  assert.deepEqual(Object.keys(SAMPLES), PERSONALITIES.map(([name]) => name), 'each has a line of its own');
  assert.deepEqual([field().value, field().hidden, picked()], ['', true, 'Nothing special']);
  assert.equal(heard(), '');
  choose('Playful');
  assert.equal(heard(), SAMPLES.Playful);
  assert.match(field().value, /^Playful and a little funny/);
  assert.equal(field().hidden, true);
  choose('Write my own');
  assert.equal(field().hidden, false);
  assert.match(field().value, /^Playful and a little funny/, 'a ready-made one can be changed');
  field().value += ' Loves owls.';
  field().oninput();
  assert.equal(picked(), 'Write my own');
  assert.equal(heard(), '', 'and none of our lines for it');
  choose('Dry wit');
  assert.match(field().value, /^Dry and deadpan/);
  choose('Write my own');
  assert.match(field().value, /^Playful.* Loves owls\.$/, 'what was changed is not lost');
  page.$('bot-form').onsubmit({ preventDefault() {} });
  await settle();
  assert.match(sent[0], /^Playful.* Loves owls\.$/);

  page.$('ready-more').onclick();
  assert.equal(field().value, '', 'the next one starts afresh');
  choose('Curious');
  choose('Nothing special');
  assert.equal(field().value, '');
  page.$('bot-form').onsubmit({ preventDefault() {} });
  await settle();
  assert.equal(sent[1], '', 'picking "Nothing special" says so');
  page.$('ready-more').onclick();
  page.$('bot-form').onsubmit({ preventDefault() {} });
  await settle();
  assert.equal(sent[2], undefined, 'a form left alone says nothing: another tab may have saved one');

  bots = [{ id: 'b-owl', name: 'owl', job: 'x', ready: false, personality: 'Hoots.' }];
  page.clock();
  await settle();
  page.$('to-home').onclick();
  openCard(page);
  assert.deepEqual([field().value, field().hidden, picked()], ['Hoots.', false, 'Write my own']);
  page.$('bot-form').onsubmit({ preventDefault() {} });
  await settle();
  assert.equal(sent[3], undefined, 'nor does what it was filled in with');
  page.$('to-home').onclick();
  openCard(page);
  choose('Nothing special');
  page.$('bot-form').onsubmit({ preventDefault() {} });
  await settle();
  assert.equal(sent[4], '', 'its own can be cleared');

  // What one person typed there doesn't stay for the next.
  page.$('ready-more').onclick();
  field().value = 'Only for Sam.';
  answers.state = () => new Promise(() => {});
  for (const other of browser) other.onmessage?.({ data: 'session' });
  assert.equal(field(), undefined);
});

test('a bot that is made late, after someone else signed in, leaves no name for the next person', async () => {
  const browser = new Set();
  const answers = { state: () => stateOf('Sam') };
  const page = await open(answers, browser);
  await settle();
  let made;
  answers.bots = () => new Promise((r) => { made = r; });
  page.$('bot-name').value = 'samsbot';
  page.$('bot-job').value = 'what Sam wants';
  page.$('key').value = 'sams-key';
  page.$('bot-form').onsubmit({ preventDefault() {} });
  await settle();
  for (const other of browser) other.onmessage?.({ data: 'session' });
  assert.equal(page.$('key').value, '', 'a half-typed key goes at once');
  const next = stateOf('Kim');
  next.body.bots = [];
  answers.state = () => next;
  made({});
  await settle();
  assert.equal(page.$('step-bot').hidden, false, 'the next person makes their first bot');
  const seen = ['bot-name', 'bot-job', 'bot-tag', 'bot-title', 'bot-unfinished', 'ready-title', 'ready-say'].map((id) => `${page.$(id).value} ${textOf(page.$(id))}`).join(' ');
  assert.doesNotMatch(seen, /sam/i);
});

test('the same when the earlier person was still looking at the bot they just made', async () => {
  const browser = new Set();
  const answers = { state: () => stateOf('Sam'), bots: () => ({}) };
  const page = await open(answers, browser);
  await settle();
  page.$('bot-name').value = 'samsbot';
  page.$('bot-form').onsubmit({ preventDefault() {} });
  await settle();
  assert.match(page.$('ready-title').textContent, /samsbot/);
  answers.state = () => stateOf('Kim');
  for (const other of browser) other.onmessage?.({ data: 'session' });
  await settle();
  assert.equal(page.$('home').hidden, false);
  assert.doesNotMatch(page.$('ready-title').textContent + page.$('ready-say').textContent, /samsbot/);
});

test('a "signed out" that comes late, after the page asked again, does not clear the screen', async () => {
  const answers = { state: () => stateOf('Sam') };
  const page = await open(answers);
  await settle();
  let late;
  answers.state = () => new Promise((r) => { late = r; });
  page.clock(); // asks
  await settle();
  answers.state = () => stateOf('Kim');
  page.show(false);
  page.show(true); // asks again, and hears at once
  await settle();
  assert.match(page.shown(), /Kim is tall/);
  late(signedOut);
  await settle();
  assert.match(page.shown(), /Kim is tall/);
  assert.equal(page.$('home').hidden, false);
});

test('a question about another account that fails late, after the page asked again, puts no notice over the good one', async () => {
  const late = [];
  const answers = { hash: '#add', state: () => stateOf('Sam'), adding: () => new Promise((r) => { late.push(r); }) };
  let tab;
  answers.opened = (t) => { tab = t; };
  const opening = open(answers);
  await settle();
  assert.equal(late.length, 1);
  tab.show(false);
  tab.show(true); // asks again
  await settle();
  assert.equal(late.length, 2);
  late[1]({ body: { id: '7', surface: 'discord', name: 'Sam' } });
  await settle();
  late[0]({ status: 500, body: { error: 'failed' } });
  await settle();
  const page = await opening;
  assert.equal(page.$('adding').hidden, false);
  assert.equal(page.$('notice').textContent, '');
});

test('what an earlier person typed or was asked goes when another tab changes the session', async () => {
  const browser = new Set();
  const answers = { hash: '#add', state: () => stateOf('Sam'), adding: () => ({ body: { id: '7', surface: 'discord', name: 'sams-other' } }) };
  const page = await open(answers, browser);
  await settle();
  assert.match(page.$('adding-text').textContent, /sams-other/);
  page.$('key').value = 'sams-key';
  let made;
  answers.bots = () => new Promise((r) => { made = r; });
  page.$('bot-name').value = 'samsbot';
  page.$('bot-form').onsubmit({ preventDefault() {} });
  await settle();
  assert.match(page.$('doing').textContent, /samsbot/);
  answers.state = () => stateOf('Kim');
  answers.adding = () => ({ status: 409, body: { error: 'offer_over' } });
  for (const other of browser) other.onmessage?.({ data: 'session' });
  const left = () => ['key', 'doing', 'adding-text', 'bot-name'].map((id) => page.$(id).value + page.$(id).textContent).join('');
  assert.equal(left(), '', 'at once, also while the bot is still being made');
  made({});
  await settle();
  assert.doesNotMatch(left(), /sam/);
  assert.equal(page.$('home').hidden, false);
  assert.match(page.shown(), /Kim is tall/);
});

test('what went wrong for an earlier person is not said to the next one', async () => {
  const browser = new Set();
  const answers = { state: () => stateOf('Sam') };
  const page = await open(answers, browser);
  await settle();
  for (const someoneElse of [false, true]) {
    let made;
    answers.bots = () => new Promise((r) => { made = r; });
    page.$('bot-form').onsubmit({ preventDefault() {} });
    await settle();
    if (someoneElse) for (const other of browser) other.onmessage?.({ data: 'session' });
    made({ status: 409, body: { error: 'no_room' } });
    await settle();
    assert.equal(page.$('notice').textContent, someoneElse ? '' : "I'm busy right now. Try again in a few minutes.");
  }
});

test('"signed out" is only said once it is so', async () => {
  const browser = new Set();
  const answers = { state: () => stateOf('Sam'), logout: () => ({ status: 500, body: { error: 'failed' } }) };
  const page = await open(answers, browser);
  await settle();
  const late = [];
  answers.state = () => new Promise((r) => { late.push(r); });
  const out = page.$('logout').onclick();
  await settle();
  for (const other of browser) other.onmessage?.({ data: 'session' }); // a tab opens while this one finds out
  await settle();
  assert.equal(late.length, 2);
  late[0](stateOf('Sam')); // no longer the newest look, so it decides nothing
  await out;
  assert.doesNotMatch(page.$('welcome-title').textContent, /signed out/);
  late[1](stateOf('Sam'));
  await settle();
  assert.equal(page.$('home').hidden, false, 'the session lives on');
  answers.state = () => signedOut;
  await page.$('logout').onclick();
  assert.match(page.$('welcome-title').textContent, /signed out/, 'the server says it is over');
});

test('tabs that open close together leave the words about a deleted account', async () => {
  const browser = new Set();
  const answers = { state: () => stateOf('Sam') };
  const page = await open(answers, browser);
  await settle();
  answers.state = () => signedOut;
  for (const other of browser) other.onmessage?.({ data: 'ended' });
  await settle();
  const words = ['welcome-title', 'welcome-text'];
  for (const id of words) page.$(id).textContent = 'Goodbye';
  for (const other of browser) { other.onmessage?.({ data: 'session' }); other.onmessage?.({ data: 'session' }); }
  await settle();
  assert.deepEqual(words.map((id) => page.$(id).textContent), ['Goodbye', 'Goodbye']);
});

test('a machine that waits for room says so, on the first screen and over the bots', async () => {
  const answers = { state: () => { const s = stateOf('Sam'); Object.assign(s.body, { machine: 'starting', waiting: true }); return s; } };
  let page = await open(answers);
  const busy = "I'm busy, I'll start as soon as there's room.";
  assert.equal(page.$('home-alert-text').textContent, busy);
  assert.equal(page.$('home-alert-do').hidden, true, 'it starts by itself');
  assert.deepEqual(page.due(), [10_000], 'it can take long, so it asks no more than usual');
  const more = answers.state;
  answers.state = () => { const s = more(); s.body.bots = []; return s; };
  page = await open(answers);
  assert.equal(page.$('machine-text').textContent, `${busy} You can come back later and check.`);
  assert.equal(page.$('machine-start').hidden, true);
});

test('a tool that is turned off or removed while there is no room says the change is saved', async () => {
  const answers = { state: () => stateOf('Sam') };
  const tool = { name: 'docs', url: 'https://docs.example/mcp', auth: 'key', state: 'ready', bots: ['notes'] };
  let tools = [tool];
  answers.tools = () => ({ body: { open: true, tools } });
  const page = await open(answers);
  page.$('to-tools').onclick();
  await settle();
  const all = (el) => [el, ...(el.children ?? []).flatMap(all)];
  const find = (ok) => all(page.$('tool-parts')).find(ok);
  answers.change = (path) => {
    tools = [{ ...tool, bots: [], state: path.endsWith('/remove') ? 'removing' : 'ready' }];
    return { status: 409, body: { error: 'no_room' } };
  };
  const off = "Your change is saved. I'm busy right now, so I'll finish removing it before your bots next start.";
  find((e) => e.textContent === 'Remove').onclick();
  await settle();
  assert.equal(page.$('notice').textContent, off);
  find((e) => e.textContent === 'Yes, disconnect it').onclick();
  await settle();
  assert.equal(page.$('notice').textContent, off);
  assert.match(textOf(page.$('tool-parts')), /Not fully off yet\. A bot that’s already running may still use it/);
});

/** Opens the tools page with one tool. `server.tools` is what the server has; every answer is a copy. */
async function openTools(server, answers = {}) {
  Object.assign(answers, { state: () => stateOf('Sam'), tools: () => structuredClone({ body: { open: true, tools: server.tools } }) });
  const page = await open(answers);
  page.$('to-tools').onclick();
  await settle();
  const all = (el) => [el, ...(el.children ?? []).flatMap(all)];
  return { page, answers, find: (ok) => all(page.$('tool-parts')).find(ok) };
}
const docs = { name: 'docs', url: 'https://docs.example/mcp', auth: 'key', state: 'ready', bots: ['notes'] };
const failed = { status: 500, body: { error: 'failed' } };

test('a bot renamed while its tools are listed is listed under its new name, and Remove still means that bot', async () => {
  const { page, answers, find } = await openTools({ tools: [structuredClone(docs)] });
  const named = (displayName) => () => { const s = stateOf('Sam'); s.body.bots = [{ ...s.body.bots[0], name: 'notes', displayName }]; return s; };
  for (const name of ['Nora', 'Otto']) {
    answers.state = named(name);
    page.clock();
    await settle();
    assert.equal(find((e) => e.textContent === 'Remove').ariaLabel, `Remove: ${name}`);
  }
  assert.doesNotMatch(textOf(page.$('tool-list')) + textOf(page.$('tool-parts')), /Nora/);
  let asked;
  answers.change = (path, body) => { asked = [path, body]; return {}; };
  find((e) => e.textContent === 'Remove').onclick();
  await settle();
  assert.deepEqual(asked, ['/api/connections/disable', { name: 'docs', bot: 'notes' }]);
});

test('a tool that could not be turned off is not called off, also when the clock looks at the same moment', async () => {
  for (const [overlap, saved] of [[false, false], [true, false], [false, true], [true, true]]) {
    const server = { tools: [structuredClone(docs)] };
    const { page, answers, find } = await openTools(server);
    let state;
    if (overlap) {
      answers.state = () => new Promise((r) => { state = r; });
      page.clock();
      await settle();
      assert.ok(state);
    }
    answers.change = () => { if (saved) server.tools[0].bots = []; return failed; };
    const now = answers.tools;
    const late = [];
    answers.tools = () => new Promise((r) => { const found = now(); late.push(() => r(found)); });
    find((e) => e.textContent === 'Remove').onclick();
    await settle();
    answers.state = () => stateOf('Sam');
    state?.(stateOf('Sam'));
    await settle();
    assert.equal(late.length, overlap ? 2 : 1);
    answers.tools = now;
    late[0]();
    await settle();
    late[1]?.();
    await settle();
    assert.match(page.$('notice').textContent, saved ? /^Your change is saved, but we couldn't finish it.*may still use the tool/ : /^Something went wrong/);
  }
});

test('before a tool is added to a bot it says what archie sends without asking, and that its address is shown in chat', async () => {
  const text = async (o) => {
    const { page, find } = await openTools({ tools: [{ ...structuredClone(docs), bots: [], ...o }] });
    openTool(page, 'docs');
    const add = find((e) => e.ariaLabel === 'Add it to a bot');
    add.value = add.choices[0][0];
    add.onchange();
    assert.equal(page.$('ask').open, true, 'asked first');
    return textOf(page.$('ask-text'));
  };
  assert.match(await text({ asks: true }), /contact this address with your key without asking you each time.*waits for your Allow.*nothing in the address is secret/);
  assert.match(await text({ asks: true, auth: 'none' }), /contact this address without asking/);
  assert.doesNotMatch(await text({}), /contact this address|Allow/, 'without approvals there is no card to speak of');
  for (const auth of ['none', 'key', 'sign_in']) {
    const { find } = await openTools({ tools: [{ ...structuredClone(docs), bots: [], auth, asks: true, state: 'address' }] });
    assert.ok(!find((e) => /again|new key/.test(e.textContent) && e.onclick) && find((e) => e.textContent === 'Disconnect'), 'the same address again would not help');
    assert.ok(!find((e) => e.ariaLabel === 'Add it to a bot'), 'nor can it be turned on');
  }
});

test('a tool that is gone after a disconnect that failed is not called a problem; one that stayed is', async () => {
  for (const gone of [true, false]) {
    const server = { tools: [structuredClone(docs)] };
    const { page, answers, find } = await openTools(server);
    answers.change = () => { if (gone) server.tools = []; return failed; };
    find((e) => e.textContent === 'Yes, disconnect it').onclick();
    await settle();
    assert.match(page.$('notice').textContent, gone ? /^$/ : /^Something went wrong/);
  }
});

test('connecting a tool again that now needs a key says so, with its name filled in', async () => {
  const { page, answers, find } = await openTools({ tools: [{ ...docs, auth: 'none', state: 'failed' }] });
  answers.change = () => ({ status: 409, body: { error: 'needs_key' } });
  find((e) => e.textContent === 'Connect again').onclick();
  await settle();
  assert.match(page.$('notice').textContent, /key/);
  assert.equal(page.$('tool-name').value, 'docs');
});

test('typed keys go when the server says it is someone else, without word from another tab', async () => {
  const { page, answers } = await openTools({ tools: [] });
  for (const id of ['key', 'tool-name', 'tool-url', 'tool-client', 'tool-key']) page.$(id).value = 'sams';
  page.clock();
  await settle();
  assert.equal(page.$('tool-key').value, 'sams', 'the same person keeps what they type');
  const more = stateOf('Sam');
  more.body.chats.push({ surface: 'discord', workspaceId: '', id: '7' });
  answers.state = () => more;
  page.clock();
  await settle();
  assert.equal(page.$('tool-key').value, 'sams', 'also when they added a chat account');
  const next = stateOf('Kim');
  next.body.chats[0].id = 'U2';
  answers.state = () => next;
  page.clock();
  await settle();
  for (const id of ['key', 'tool-name', 'tool-url', 'tool-client', 'tool-key']) assert.equal(page.$(id).value, '', id);
});

test('nothing of an earlier person’s tool stays in the window or the history', async () => {
  const tools = [{ name: 'sams-wiki', url: 'https://wiki.example/mcp', auth: 'key', state: 'ready', bots: [] }];
  const { page, answers } = await openTools({ tools });
  const line = () => within(page.$('tool-list')).find((el) => el.onclick).onclick();
  line();
  within(page.$('tool-parts')).find((el) => el.textContent === 'Use a new key').onclick();
  assert.deepEqual([page.$('sheet').open, page.$('sheet-title').textContent], [true, 'Connect sams-wiki']);
  const next = stateOf('Kim');
  next.body.chats[0].id = 'U2';
  answers.state = () => next;
  answers.tools = () => ({ body: { open: true, tools: [] } });
  page.clock();
  await settle();
  const clean = () => assert.deepEqual([page.$('sheet').open, page.$('sheet-title').textContent.includes('sams'), page.$('tools').hidden], [false, false, false]);
  clean();
  page.walk(-1);
  await settle();
  clean();
});

test('a tool that is connected as the session ends, or as someone else signs in, is not named afterwards', async () => {
  for (const end of ['signed out', 'someone else']) {
    const browser = new Set();
    const tools = { list: () => ({ body: { open: true, tools: [], presets: PICKS } }) };
    const answers = { state: () => stateOf('Sam'), tools: () => tools.list(), change: () => ({}) };
    const page = await open(answers, browser);
    page.$('to-tools').onclick();
    await settle();
    pickOwn(page);
    page.$('tool-name').value = 'sams-wiki';
    page.$('tool-url').value = 'https://wiki.example/mcp';
    const kim = stateOf('Kim');
    kim.body.chats[0].id = 'U2';
    const out = { status: 401, body: { error: 'signed_out' } };
    let late;
    tools.list = () => new Promise((done) => { late = done; });
    page.$('tool-form').onsubmit({ preventDefault() {} });
    await settle();
    assert.ok(late, 'it is connected, and the list is asked for');
    tools.list = () => ({ body: { open: true, tools: [], presets: PICKS } });
    answers.state = () => (end === 'signed out' ? out : kim);
    if (end !== 'signed out') for (const other of browser) other.onmessage?.({ data: 'session' });
    late(end === 'signed out' ? out : { body: { open: true, tools: [{ name: 'sams-wiki', url: 'https://wiki.example/mcp', auth: 'none', state: 'ready', bots: [] }] } });
    await settle();
    assert.equal(page.$('sheet').open, false, end);
    for (const id of ['notice', 'sheet-title', 'sheet-note', 'tool-list', 'tool-parts']) assert.doesNotMatch(textOf(page.$(id)), /sams/, `${end}: ${id}`);
  }
});

test('the list to connect from says what each tool is about, and connecting one leads to its window', async () => {
  const answers = { state: () => stateOf('Sam'), tools: () => ({ body: { open: true, tools: [], presets: PICKS } }) };
  const page = await open(answers);
  page.$('to-tools').onclick();
  await settle();
  assert.deepEqual([page.$('available').hidden, page.$('connected').hidden, page.$('tool-none').hidden], [false, true, false]);
  assert.deepEqual(newTools(page).choices, [['new:linear', 'Linear', 'Issues and projects. You sign in on its own page'], ['new:github', 'GitHub', 'Issues, pull requests and code. Needs a key'], ['own', 'Another one, by its address', 'For a tool that isn’t listed']]);
  pickTool(page, 'Linear');
  assert.equal(newTools(page).value, '', 'nothing stays picked');
  answers.tools = () => ({ body: { open: true, tools: [{ name: 'linear', url: PICKS[0].url, auth: 'key', state: 'ready', bots: [] }], presets: PICKS } });
  answers.change = () => ({});
  page.$('tool-form').onsubmit({ preventDefault() {} });
  await settle();
  assert.deepEqual([page.$('sheet-title').textContent, page.$('connected').hidden, page.$('tool-list').children[0].hidden, page.$('tool-none').hidden], ['Linear', false, false, true]);
});

test('tools leave the page when another tab changes the session', async () => {
  const browser = new Set();
  const answers = { state: () => stateOf('Sam'), tools: () => ({ body: { open: true, tools: [{ name: 'docs', url: 'https://docs.example/mcp', auth: 'none', state: 'ready', bots: [] }] } }) };
  const page = await open(answers, browser);
  page.$('to-tools').onclick();
  await settle();
  assert.match(textOf(page.$('tool-parts')), /docs\.example/);
  page.$('tool-key').value = 'half-typed';
  answers.state = () => new Promise(() => {});
  for (const other of browser) other.onmessage?.({ data: 'session' });
  assert.doesNotMatch(textOf(page.$('tool-list')) + textOf(page.$('tool-parts')), /docs/);
  assert.equal(page.$('tool-key').value, '');
});

test('a question that was for an earlier person is not called closed to the next one, and can\'t be answered meanwhile', async () => {
  for (const someoneElse of [false, true]) {
    const browser = new Set();
    const answers = { hash: '#add', state: () => stateOf('Sam'), adding: () => ({ body: { id: 'x', surface: 'discord', name: 'sam' } }) };
    const page = await open(answers, browser);
    await settle();
    assert.equal(page.$('adding').hidden, false);
    answers.adding = () => ({ status: 409, body: { error: 'offer_over' } });
    if (someoneElse) {
      for (const other of browser) other.onmessage?.({ data: 'session' });
      assert.equal(page.$('adding-yes').disabled, true);
      await settle();
      assert.equal(page.$('notice').textContent, '');
    } else {
      page.$('adding-yes').onclick();
      await settle();
      assert.match(page.$('notice').textContent, /no longer open/);
    }
    assert.equal(page.$('home').hidden, false);
  }
});

test('after a failed save the problem stays in sight: the focus goes back without scrolling to it', async () => {
  const answers = { state: () => stateOf('Sam') };
  const page = await open(answers);
  await settle();
  const { document } = page;
  const save = () => page.$('memory-suggestions').children[0].children.at(-1).children.find((b) => b.textContent === 'Save');
  for (const [fails, gone] of [[true, false], [false, false], [true, true], [false, true]]) {
    const focused = [];
    const button = { focus(o) { focused.push(['button', !o?.preventScroll]); if (!gone) document.activeElement = button; }, getClientRects: () => (gone ? [] : [1]) };
    page.$('memory').contains = (el) => el === button;
    page.$('memory-title').focus = (o) => { focused.push(['title', !o?.preventScroll]); document.activeElement = page.$('memory-title'); };
    document.activeElement = button; // the person pressed it
    let answer;
    answers.other = (path) => (path === '/api/memory/save' ? new Promise((r) => { answer = r; }) : {});
    save().onclick();
    await settle();
    document.activeElement = document.body; // it lost the focus while it waited
    answer(fails ? { status: 500, body: { error: 'failed' } } : {});
    await settle();
    // The button again, or the panel's title if the row is gone. Scrolled to only after a success.
    assert.deepEqual(focused, [['button', !fails], ...(gone ? [['title', !fails]] : [])]);
    assert.equal(page.$('notice').textContent !== '', fails);
  }
});

test('a preset fills in the form and says how it connects, and one already connected is not offered', async () => {
  const presets = [{ name: 'linear', label: 'Linear', url: 'https://mcp.linear.app/mcp', how: 'sign_in' },
    { name: 'github', label: 'GitHub', url: 'https://api.githubcopilot.com/mcp/', how: 'key', key: 'A personal access token from GitHub settings.' },
    { name: 'docs2', label: 'Docs', url: 'https://docs.example/other', how: 'sign_in' },
    { name: 'flights', label: 'Flights Inc (flights)', url: 'https://flights.example/mcp', how: 'open', personal: true }];
  const answers = {};
  const { page } = await openTools({ tools: [structuredClone(docs)] }, answers);
  answers.tools = () => ({ body: { open: true, tools: [structuredClone(docs)], presets } });
  page.$('tools-retry').onclick();
  await settle();
  const offers = newTools(page).choices.map(([value]) => value);
  assert.deepEqual(offers.sort(), ['new:flights', 'new:github', 'new:linear', 'own'], 'docs.example is connected already');
  let asked = 0;
  answers.change = () => { asked += 1; return {}; };
  pickTool(page, 'GitHub');
  assert.deepEqual([page.$('sheet').open, page.$('sheet-title').textContent, page.$('tool-new').hidden], [true, 'Connect GitHub', false]);
  assert.deepEqual([page.$('tool-name').value, page.$('tool-url').value, page.$('tool-key').value], ['github', 'https://api.githubcopilot.com/mcp/', '']);
  assert.match(page.$('tool-key-where').textContent, /^GitHub needs a key\. A personal access token/);
  pickTool(page, 'Linear');
  assert.equal(page.$('tool-name').value, 'linear');
  assert.match(page.$('tool-key-where').textContent, /sign in on Linear’s own page/);
  pickTool(page, 'Flights Inc');
  assert.equal(page.$('tool-key-where').textContent, 'Flights Inc needs no account and no key. Leave the key empty.');
  pickTool(page, 'Linear');
  await settle();
  assert.equal(asked, 0, 'a pick connects nothing by itself');
  page.$('tool-url').oninput();
  assert.equal(page.$('tool-key-where').hidden, true);
  pickOwn(page);
  assert.equal(page.$('sheet-title').textContent, 'Connect your own');
  assert.deepEqual([page.$('tool-name').value, page.$('tool-url').value], ['', ''], 'one to type in starts empty');
});

test('an everyday look-up is not among what can be connected, but one that was added can be disconnected from all its bots at once', async () => {
  const everyday = [{ name: 'books', label: 'Books', url: 'https://openlibrary.org/', about: 'Find books.', sends: 'It goes to Open Library.' }];
  for (const bots of [['notes', 'other'], []]) {
    const answers = {};
    const { page, find } = await openTools({ tools: [] }, answers);
    answers.tools = () => ({ body: structuredClone({ open: true, tools: [{ name: 'books', url: everyday[0].url, auth: 'none', state: 'ready', bots, everyday: everyday[0].sends }], everyday }) });
    page.$('tools-retry').onclick();
    await settle();
    assert.deepEqual([page.$('connected').hidden, page.$('tool-none').hidden, newTools(page).choices.map(([value]) => value)], [false, true, ['own']]);
    openTool(page, 'Books');
    assert.equal(find((e) => e.className === 'at').textContent, 'Looked up by archie itself');
    assert.match(find((e) => e.className === 'hint').textContent, /without asking you each time\. It goes to Open Library/);
    let asked;
    answers.change = (path, body) => { asked = [path, body]; return {}; };
    find((e) => e.textContent === 'Disconnect').onclick();
    assert.equal(asked, undefined, 'asked first');
    find((e) => e.textContent === 'Yes, disconnect it').onclick();
    await settle();
    assert.deepEqual(asked, ['/api/connections/remove', { name: 'books' }]);
  }
});

test('a look by the clock leaves the row and the window of a tool that stayed the same, with a question that is open there', async () => {
  const mine = (over) => [{ ...structuredClone(docs), name: 'aa', bots: [] }, { ...structuredClone(docs), bots: [], ...over }];
  const answers = {};
  const { page } = await openTools({ tools: mine() }, answers);
  openTool(page, 'aa');
  const [row, part] = [page.$('tool-list').children[0], page.$('tool-parts').children[0]];
  within(part).find((e) => e.textContent === 'Disconnect').onclick();
  const other = page.$('tool-parts').children[1];
  for (const tools of [mine({ bots: ['notes'] }), [...mine().slice(0, 1)], [{ ...docs, name: 'a' }, ...mine()]]) {
    answers.tools = () => ({ body: structuredClone({ open: true, tools }) });
    await page.$('tools-retry').onclick();
    await settle();
    assert.deepEqual(page.$('tool-parts').children.map((el) => el.dataset.key), tools.map((x) => `tool:${x.name}`));
    assert.ok(page.$('tool-list').children.includes(row) && page.$('tool-parts').children.includes(part));
  }
  assert.ok(!page.$('tool-parts').children.includes(other), 'the one that changed is drawn anew');
  assert.equal(within(part).find((e) => e.textContent === 'Yes, disconnect it') && within(part).find((e) => e.textContent === 'Disconnect').hidden, true, 'the question is still open');
});

test('a tool no bot can use here yet is not called connected and ready, and what was said about a key goes once it is connected', async () => {
  const github = { name: 'github', label: 'GitHub', url: 'https://api.githubcopilot.com/mcp/', how: 'key', key: 'A token.' };
  for (const off of [false, true]) {
    const server = { tools: [] };
    const answers = {};
    const { page, find } = await openTools(server, answers);
    answers.tools = () => ({ body: { open: true, tools: structuredClone(server.tools), presets: [github] } });
    page.$('tools-retry').onclick();
    await settle();
    pickTool(page, 'GitHub');
    page.$('tool-key').value = 'a-long-enough-key';
    assert.equal(page.$('tool-key-where').hidden, false);
    answers.change = () => { server.tools = [{ name: 'github', url: github.url, auth: 'key', state: 'ready', bots: [], ...(off && { off }) }]; return { body: {} }; };
    page.$('tool-form').onsubmit({ preventDefault() {} });
    await settle();
    assert.equal(page.$('tool-key-where').hidden, true);
    assert.match(page.$('notice').textContent, off ? /^github is connected, but your bots can’t use it here yet\.$/ : /Now add it to a bot\. We haven’t tried your key\.$/);
    assert.match(find((el) => el.className === 'how').textContent, off ? /^Off for now/ : /^Connected with your key/);
  }
  // The same after signing in on the tool's own page.
  for (const off of [false, true]) {
    const tool = { name: 'notion', url: 'https://mcp.notion.com/mcp', auth: 'sign_in', state: 'ready', bots: [], ...(off && { off }) };
    const page = await open({ hash: '#tools', kept: { 'at-tool': 'notion' }, state: () => stateOf('Sam'), tools: () => ({ body: { open: true, tools: [structuredClone(tool)] } }) });
    await settle();
    assert.match(page.$('notice').textContent, off ? /^notion is connected, but your bots can’t use it here yet\.$/ : /^notion is connected\. Now add it to a bot\.$/);
  }
});

const PICKS = [{ name: 'linear', label: 'Linear (issues)', url: 'https://mcp.linear.app/mcp', how: 'sign_in' }, { name: 'github', label: 'GitHub', url: 'https://api.githubcopilot.com/mcp/', how: 'key', key: 'A token.' }];
const LINEAR = 'https://linear.app/authorize?state=x';
/** A page that was opened from the button in the chat, with what it asked the server. */
async function fromChat(o, answers = {}) {
  const picked = ({ tool }) => { const p = PICKS.find((x) => x.name === tool); return { body: p ? { name: p.name, url: p.url, key: p.how === 'key' } : {} }; };
  const w = { asked: [], tools: [], picked, ...o };
  w.page = await open({ state: () => stateOf('Sam'), tools: () => ({ body: { open: true, tools: structuredClone(w.tools), presets: PICKS } }),
    other: (path, body) => { w.asked.push([path, body]); return path === '/api/connect' ? { body: w.connect } : null; },
    change: (path, body) => {
      if (path === '/api/connections/picked') return w.picked(body);
      w.asked.push([path, body]);
      if (body.name === 'linear') return { body: { signIn: LINEAR } };
      w.tools = [{ name: body.name, url: body.url, auth: 'key', state: 'ready', bots: body.bot === 'b-notes' ? ['notes'] : [] }];
      return { body: {} };
    }, ...answers });
  await settle();
  w.changes = () => w.asked.filter(([path]) => path.startsWith('/api/connections'));
  w.said = () => textOf(w.page.$('notice')).replace(/\s+/g, ' ').trim();
  return w;
}
const TO_LINEAR = '#connect=tok_1-a&tool=linear&was=&bot=b-notes';

test('a form from the chat is for its bot only while it is open: what is connected on Tools later is for no bot', async () => {
  const connect = { here: true, surface: 'slack' };
  const submit = async (w, name) => {
    Object.assign(w.page.$('tool-name'), { value: name });
    Object.assign(w.page.$('tool-url'), { value: `https://${name}.example/mcp` });
    w.page.$('tool-key').value = 'a-long-enough-key';
    w.page.$('tool-form').onsubmit({ preventDefault() {} });
    await settle();
    return w.changes().at(-1)[1];
  };
  const own = '#connect=tok&tool=&was=&bot=b-notes';
  const w = await fromChat({ connect }, { hash: own });
  assert.deepEqual([w.page.$('sheet').open, w.page.$('tool-for').hidden], [true, false]);
  assert.match(w.page.$('tool-for').textContent, /^Once it’s connected, notes may use it\. If you had this tool already, bots that use it now keep it\.$/);
  assert.equal((await submit(w, 'wiki')).bot, 'b-notes', 'the form itself still does what the chat asked');

  for (const hash of [own, '#connect=tok&tool=github&was=&bot=b-notes']) {
    const left = await fromChat({ connect }, { hash });
    left.page.$('sheet-close').onclick();
    await settle();
    assert.equal(left.page.$('sheet').open, false);
    if (hash === own) pickOwn(left.page); else pickTool(left.page, 'GitHub');
    assert.equal(left.page.$('tool-for').hidden, true, 'no bot is named');
    const sent = hash === own ? await submit(left, 'wiki') : await (async () => { left.page.$('tool-key').value = 'a-long-enough-key'; left.page.$('tool-form').onsubmit({ preventDefault() {} }); await settle(); return left.changes().at(-1)[1]; })();
    assert.equal('bot' in sent, false, `${hash}: nothing is given to the bot`);
    assert.match(left.said(), /Now add it to a bot/);
  }
});

test('a tool picked in the chat that turns out to need a key is still for that bot, and says so', async () => {
  const sent = [];
  const w = await fromChat({ connect: { here: true, surface: 'slack' } }, { hash: TO_LINEAR, change: (path, body) => {
    if (path === '/api/connections/picked') return { body: { name: 'linear', url: PICKS[0].url, key: false } };
    sent.push(body);
    return body.key ? { body: {} } : { status: 400, body: { error: 'tool_needs_key' } };
  } });
  assert.deepEqual([w.page.$('sheet').open, w.page.$('tool-for').hidden], [true, false]);
  w.page.$('tool-key').value = 'a-long-enough-key';
  w.page.$('tool-form').onsubmit({ preventDefault() {} });
  await settle();
  assert.deepEqual(sent.map((b) => b.bot), ['b-notes', 'b-notes']);
});

test('after a sign-in for the chat that failed, trying again in that tool’s window gives it to no bot: that window names none', async () => {
  const kept = { 'at-tool': 'wiki', 'for-chat': JSON.stringify({ tool: '', was: '', bot: 'b-notes', surface: 'slack' }) };
  const w = await fromChat({ tools: [{ name: 'wiki', url: 'https://wiki.example/mcp', auth: 'sign_in', state: 'sign_in_again', bots: [] }] }, { search: '?problem=tool_failed', kept });
  assert.deepEqual([w.page.$('sheet-title').textContent, w.page.$('sheet').open], ['wiki', true]);
  within(w.page.$('tool-parts')).find((e) => e.textContent === 'Sign in again').onclick();
  await settle();
  assert.deepEqual(w.changes().at(-1), ['/api/connections', { name: 'wiki', url: 'https://wiki.example/mcp' }]);
  assert.match(w.said(), /Now add it to a bot/);
});

test('from the chat straight to a tool\'s own sign-in, and back: what the server says of it, with the way back to the chat', async () => {
  const w = await fromChat({ connect: { here: true, surface: 'slack' } }, { hash: TO_LINEAR });
  assert.deepEqual(w.asked.filter(([path]) => path.startsWith('/api/connect')), [['/api/connect', { token: 'tok_1-a', tool: true }], ['/api/connections', { name: 'linear', url: PICKS[0].url, bot: 'b-notes', was: '' }]]);
  assert.deepEqual(w.page.went, [LINEAR]);
  assert.equal(w.page.been.at(-1).url, '/', 'the link is not in the address bar');
  const kept = Object.fromEntries(w.page.kept);
  const tool = (bots) => ({ name: 'linear', url: PICKS[0].url, auth: 'sign_in', state: 'ready', bots });
  for (const [bots, said] of [[['notes'], /^linear is connected, and notes can use it from its next message\. Back to Slack$/], [[], /^linear is connected\. Now add it to a bot\. Back to Slack$/]]) {
    const back = await fromChat({ tools: [tool(bots)] }, { hash: '#tools', kept });
    assert.deepEqual(back.changes(), [], 'coming back changes nothing: the server did it with the sign-in');
    assert.match(back.said(), said);
    assert.equal(within(back.page.$('notice')).find((el) => el.href).href, 'https://app.slack.com/client/T1');
    assert.equal(back.page.kept.size, 0);
  }
});

test('a button from the chat does nothing when the server says it is not theirs or not that tool any more', async () => {
  const connect = { here: true, surface: 'slack' };
  const other = () => { const s = stateOf('Kim'); s.body.bots[0].id = 'b-kims'; return s; };
  const picked = (seen) => (body) => { seen.push(body); return { status: 409, body: { error: 'changed' } }; };
  const elsewhere = [{ name: 'github', url: 'https://github.example.com/mcp', auth: 'key', state: 'failed', bots: [] }];
  for (const [o, answers] of [[{}, { hash: TO_LINEAR, state: other }], [{ tools: elsewhere }, { hash: '#connect=tok&tool=github&was=&bot=b-notes' }], [{}, { hash: '#connect=tok&tool=gone&was=&bot=b-notes' }]]) {
    const seen = [];
    const w = await fromChat({ connect, picked: picked(seen), ...o }, answers);
    assert.deepEqual(seen.map((b) => [b.was, b.bot]), [['', 'b-notes']]);
    assert.deepEqual([w.changes(), w.page.went, w.page.$('tool-url').value], [[], [], '']);
    assert.match(w.said(), /have changed since you opened that form, or you’re signed in here as somebody else/);
  }
  // They connect something else by hand instead: that isn't for the bot.
  const w = await fromChat({ connect }, { hash: '#connect=tok&tool=github&was=&bot=b-notes' });
  w.page.$('tool-url').value = 'https://github.example.com/mcp';
  w.page.$('tool-key').value = 'a-long-enough-key';
  w.page.$('tool-form').onsubmit({ preventDefault() {} });
  await settle();
  assert.deepEqual([w.changes().length, 'bot' in w.changes()[0][1]], [1, false]);
});

test('whoever isn\'t signed in does that first; the page goes on only when it is back from that very sign-in', async () => {
  const url = 'https://slack.com/openid/connect/authorize?state=st-1';
  const w = await fromChat({ connect: { url, surface: 'slack' } }, { hash: TO_LINEAR });
  assert.deepEqual([w.page.went, w.changes()], [[url], []]);
  const kept = Object.fromEntries(w.page.kept);
  const back = await fromChat({}, { hash: '#in=st-1', kept });
  assert.deepEqual([back.changes().length, back.page.went], [1, [LINEAR]]);
  for (const o of [{ hash: '#in=st-2', kept }, { hash: '#in=st-1' }, { hash: '', kept }]) {
    const other = await fromChat({}, o);
    assert.deepEqual([other.changes(), other.page.went, other.page.kept.size], [[], [], 0]);
  }
  const over = await open({ hash: TO_LINEAR, other: () => ({ status: 409, body: { error: 'link_expired' } }) });
  assert.deepEqual([over.went, over.$('welcome').hidden], [[], false]);
});

test('from the chat to the key of a tool, or to an address: the form is ready, and what is connected there is on for that bot', async () => {
  const connect = { here: true, surface: 'discord' };
  for (const name of ['github', '']) {
    const w = await fromChat({ connect }, { hash: `#connect=tok&tool=${name}&was=&bot=b-notes` });
    assert.deepEqual([w.changes(), w.page.went], [[], []], 'nothing before they press Connect');
    if (name) assert.deepEqual([w.page.$('tool-name').value, w.page.$('tool-url').value, w.page.$('tool-key').value], ['github', PICKS[1].url, '']);
    else { w.page.$('tool-name').value = 'mine'; w.page.$('tool-url').value = 'https://mine.example/mcp'; }
    w.page.$('tool-key').value = 'a-long-enough-key';
    w.page.$('tool-form').onsubmit({ preventDefault() {} });
    await settle();
    assert.deepEqual(w.changes().map(([path, body]) => [path, body.name, body.bot]), [['/api/connections', name || 'mine', 'b-notes']]);
    assert.match(w.said(), /can use it from its next message\. We haven’t tried your key\. Back to Discord/);
  }
  // One that needs them again: the server's address for that very connection, not the well-known one by that name.
  const mine = { name: 'github', url: 'https://github.example.com/mcp' };
  const again = await fromChat({ connect, tools: [{ ...mine, auth: 'key', state: 'failed', bots: [] }], picked: () => ({ body: { ...mine, key: true, again: true } }) }, { hash: '#connect=tok&tool=github&was=c-1.7&bot=b-notes' });
  assert.equal(again.page.$('tool-url').value, mine.url);
  again.page.$('tool-key').value = 'a-long-enough-key';
  again.page.$('tool-form').onsubmit({ preventDefault() {} });
  await settle();
  assert.deepEqual(again.changes(), [['/api/connections', { ...mine, key: 'a-long-enough-key', bot: 'b-notes', was: 'c-1.7' }]]);
  const done = await fromChat({ connect, tools: [{ name: 'github', url: PICKS[1].url, auth: 'key', state: 'ready', bots: [] }] }, { hash: '#connect=tok&tool=github&was=&bot=b-notes' });
  assert.deepEqual(done.changes(), [], 'connected already: a link pressed twice changes nothing');
});

test('the owner sees the change and the list after signing in for it, and it counts only when they press the button', async () => {
  const one = (person, tools, owner, name, ...more) => ({ person, tools, owner, name, accounts: [{ surface: person.split(':')[0], id: person.split(':')[1], name }, ...more] });
  const LIST = [one('slack:UOWNER', true, true, 'sam', { surface: 'discord', id: '9', name: 'sammy' }), one('slack:UANN', true, false, 'Ann'), one('discord:5', false, false, null)];
  const NEW = one('slack:U0NEW', false, false, null);
  const people = (page) => page.$('people-list').children.map((li) => li.children.map((p) => p.textContent));
  for (const [action, held, title, text, button] of [
    ['allow', false, /Let them in/, /Slack account U0NEW may use archie, but may not connect tools\. That goes for any chat account they add/, 'Allow'],
    ['remove', false, /Take them off/, /Slack account U0NEW may no longer use archie, from any of their chat accounts/, 'Remove'],
    ['look', true, /list right/, /restored from a backup/, 'Yes, let them in'],
    ['look', false, /Who may use archie/, /\/archie allow or \/archie remove/, null],
  ]) {
    const asked = [];
    const answers = { hash: '#people', people: async (path) => { asked.push(path); return { body: { id: 'p1', action, person: action === 'look' ? null : 'slack:U0NEW', tools: false, held, owner: 'slack:UOWNER', list: LIST, asked: action === 'look' ? null : NEW } }; } };
    const page = await open(answers);
    assert.match(page.$('welcome-title').textContent, title);
    assert.match(page.$('welcome-text').textContent, text);
    assert.deepEqual(people(page), [['sam (you, the owner)', 'Slack: sam · Discord: sammy'], ['Ann', 'Slack: Ann', 'May connect their own tools'], ['Hasn’t signed in yet', 'Discord account 5']], 'each person once');
    assert.equal(page.$('connect').hidden, !button);
    assert.equal(asked.length, 1, 'nothing is changed by looking');
    if (!button) continue;
    assert.equal(page.$('connect').textContent, button);
    await page.$('connect').onclick();
    assert.equal(asked.length, 2);
    assert.match(page.$('welcome-title').textContent, /Done/);
    assert.equal(page.$('people-list').hidden, true);
    assert.equal(page.$('connect').hidden, true);
  }
  for (const action of ['allow', 'remove']) {
    const page = await open({ hash: '#people', people: async () => ({ body: { id: 'p1', action, person: 'slack:U0NEW', tools: false, held: true, owner: 'slack:UOWNER', list: LIST, asked: NEW } }) });
    assert.match(page.$('welcome-text').textContent, /U0NEW may[^]*still only you get in until you confirm the whole list/);
    await page.$('connect').onclick();
    assert.match(page.$('welcome-text').textContent, /saved. Only you get in until you confirm the list/);
  }
  const less = await open({ hash: '#people', people: async () => ({ body: { id: 'p1', action: 'allow', person: 'slack:UANN', tools: false, held: false, owner: 'slack:UOWNER', list: LIST, asked: LIST[1] } }) });
  assert.deepEqual([less.$('welcome-title').textContent, less.$('connect').textContent], ['Take their tools away?', 'Take away']);
  assert.match(less.$('welcome-text').textContent, /^Ann \(Slack: Ann\) may use archie, but may not connect tools\.[^]* If one of their bots is working on something now, it is stopped/);
  const over = await open({ hash: '#people', people: async () => ({ status: 409, body: { error: 'link_expired' } }) });
  assert.match(over.$('welcome-text').textContent, /expired or was already used/);
  const id = '0b7c2f7e-1111-4222-8333-444455556666';
  const asked = [];
  const link = await open({ hash: `#people=${id}`, people: async (path) => { asked.push(path); return { status: 409, body: { error: 'link_expired' } }; } });
  assert.deepEqual([asked, link.$('connect').hidden], [[], false], 'opening the link does nothing by itself');
  await link.$('connect').onclick();
  assert.deepEqual(asked, ['/api/people/start']);
  assert.match(link.$('welcome-text').textContent, /expired or was already used/);
  // Signed in already: the list at once, without going to Slack or Discord. Otherwise off to sign in.
  const look = { id: 'p1', action: 'look', person: null, tools: false, held: false, owner: 'slack:UOWNER', list: LIST, asked: null };
  for (const [body, went, shown] of [[{ list: look }, [], 3], [{ ready: true }, [], 3], [{ url: 'https://slack.test/in' }, ['https://slack.test/in'], 0]]) {
    const page = await open({ hash: `#people=${id}`, people: async (path) => ({ body: path === '/api/people/start' ? body : look }) });
    await page.$('connect').onclick();
    assert.deepEqual([page.went, people(page).length], [went, shown]);
  }
});

test('the chat accounts can be reached before there is a machine or a bot', async () => {
  const chats = [{ surface: 'slack', workspaceId: 'T1', id: 'U1', name: 'Sam' }];
  const page = await open({ state: () => { const s = stateOf('Sam'); Object.assign(s.body, { machine: 'none', bots: [], chats, accounts: { add: ['discord'], again: ['slack'], kept: null, here: 'slack:U1', fresh: true } }); return s; } });
  await settle();
  assert.deepEqual([page.$('step-machine').hidden, page.$('to-chats').hidden], [false, false]);
  page.$('to-chats').onclick();
  assert.deepEqual([page.$('sheet').open, page.$('sheet-title').textContent, page.$('account-chats').hidden, page.$('step-machine').hidden], [true, 'Your chat accounts', false, false], 'over the step they are at');
  assert.match(textOf(page.$('chat-accounts')), /Sam[^]*Add Discord/);
  await refresh(page);
  assert.equal(page.$('sheet').open, true, 'another look leaves it open');
  page.$('sheet-close').onclick();
  assert.deepEqual([page.$('sheet').open, page.$('step-machine').hidden], [false, false]);
  page.document.querySelectorAll = (q) => (q === 'main > section' ? ['step-machine', 'delete'].map((id) => Object.assign(page.$(id), { id })) : []);
  page.$('to-delete').onclick();
  page.$('to-chats').onclick();
  assert.deepEqual([page.$('sheet').open, page.$('delete').hidden, page.$('step-machine').hidden], [true, true, false], 'also from the page about deleting');
  page.$('sheet-close').onclick();
  await page.$('logout').onclick();
  await settle();
  assert.deepEqual([page.$('welcome').hidden, page.$('to-chats').hidden], [false, true]);
});

test('under Settings are the person\'s chat accounts: added by signing in, disconnected after a second press', async () => {
  const slack = { surface: 'slack', workspaceId: 'T1', id: 'U1', name: 'Sam' };
  const discord = { surface: 'discord', workspaceId: '', id: '5', name: 'sammy' };
  const sent = [];
  let chats = [slack];
  let accounts = { add: ['discord'], again: ['slack'], kept: 'slack:U1', here: 'slack:U1', fresh: true };
  let out = false;
  const answers = { state: () => { const s = stateOf('Sam'); Object.assign(s.body, { chats, accounts }); return s; },
    other: (path, body) => { if (path.startsWith('/api/accounts/')) sent.push([path, body]); return { body: path === '/api/accounts/start' ? { url: 'https://discord.test/in' } : { ok: true, signedOut: out } }; } };
  const page = await open(answers);
  await settle();
  page.$('to-account').onclick();
  assert.equal(page.$('accounts-status').textContent, 'Slack');
  page.$('to-accounts').onclick();
  assert.deepEqual([page.$('sheet').open, page.$('sheet-title').textContent], [true, 'Your chat accounts']);
  const part = () => page.$('chat-accounts');
  const button = (text) => within(part()).find((el) => el.textContent === text);
  assert.match(textOf(part()), /Slack[^]*Sam[^]*as its owner by this account[^]*Add Discord/);
  assert.equal(button('Disconnect'), undefined, 'the only one stays');
  await button('Add Discord').onclick();
  await settle();
  assert.deepEqual([sent, page.went], [[['/api/accounts/start', { surface: 'discord' }]], ['https://discord.test/in']]);

  chats = [slack, discord];
  accounts = { ...accounts, add: [], again: ['slack', 'discord'] };
  sent.length = 0;
  await refresh(page);
  assert.equal(within(part()).filter((el) => el.textContent === 'Disconnect').length, 1, 'not the one archie knows its owner by');
  button('Disconnect').onclick();
  const asking = button('Yes, disconnect it');
  await refresh(page);
  assert.equal(button('Yes, disconnect it'), asking, 'the question stays open when the page looks again');
  assert.deepEqual(sent, []);
  chats = [slack];
  await asking.onclick();
  await settle();
  assert.deepEqual(sent, [['/api/accounts/disconnect', { surface: 'discord', workspaceId: '', id: '5' }]]);
  assert.doesNotMatch(textOf(part()), /sammy/);

  // A sign-in of days ago: that comes first.
  chats = [slack, discord];
  accounts = { ...accounts, fresh: false };
  await refresh(page);
  assert.match(textOf(part()), /Sign in again first/);
  assert.equal(button('Disconnect'), undefined);
  await button('Sign in with Discord').onclick();
  await settle();
  assert.deepEqual(sent.at(-1), ['/api/accounts/start', { surface: 'discord' }]);

  // The one they signed in here with: signed out, and nothing of them stays on the page.
  accounts = { ...accounts, fresh: true, here: 'discord:5' };
  await refresh(page);
  button('Disconnect').onclick();
  assert.match(textOf(part()), /You are signed out here/);
  out = true;
  answers.state = () => signedOut;
  await button('Yes, disconnect it').onclick();
  await settle();
  assert.match(page.$('welcome-text').textContent, /Discord is disconnected/);
  assert.equal(page.$('sheet').open, false);
  assert.equal(textOf(part()).trim(), '');
});

test('others may talk to a bot only after its owner said yes to what they get and can find out', async () => {
  const app = { id: 'b1', version: 7, name: 'Owl app', status: 'ok' };
  const state = () => { const s = stateOf('Sam'); Object.assign(s.body, { ownApps: true, bots: [{ id: 'b1', name: 'owl', job: 'x', ready: true, discordApp: structuredClone(app) }] }); return s; };
  const asked = [];
  const page = await open({ state, other: (path, body) => { if (path.startsWith('/api/bots/discord-app/')) { asked.push([path.split('/').at(-1), body]); if (body.level) app.levels = { [body.permission]: body.level }; else app.permissions = { [body.permission]: body.on }; } return {}; } });
  await settle();
  openSettings(page);
  assert.equal(choiceOf(page, 'talk-discord').value, 'channels', 'only its owner');
  assert.match(textOf(page.$('part-list')), /answers\s+only you/);
  await choose(page, 'talk-discord', 'less', false);
  assert.deepEqual([asked, choiceOf(page, 'talk-discord').value], [[], 'channels'], 'a no changes nothing');
  await choose(page, 'talk-discord', 'less', true);
  assert.match(textOf(page.$('ask-text')), /They would only get a reply[^]*people may still get them out of it, so take private things out/);
  assert.deepEqual(asked.splice(0), [['level', { id: 'b1', version: 7, permission: 'guests', level: 'less' }], ['permission', { id: 'b1', version: 7, permission: 'guests', on: true }]], 'the limit first: it never does more than was chosen');
  assert.equal(choiceOf(page, 'talk-discord').value, 'less');
  assert.match(textOf(page.$('part-list')), /you, and others on Discord[^]*They only get a reply/);
  await choose(page, 'talk-discord', 'channels');
  assert.deepEqual(asked, [['permission', { id: 'b1', version: 7, permission: 'guests', on: false }]]);
  assert.deepEqual([/Saved/.test(textOf(page.$('saved'))), undoOf(page)], [true, undefined], 'letting them in again would ask first, so there is no Undo');
});

test('a bot is deleted from its page: it asks first, then the page is back at the others with room for a new one; what goes wrong leaves it there', async () => {
  const asked = [];
  const bots = [{ id: 'b1', name: 'owl', displayName: 'Night Owl', job: 'x', ready: true }, { id: 'b2', name: 'fox', job: 'x', ready: true }, { id: 'b3', name: 'elk', job: 'x', ready: false }];
  let wrong = true;
  const page = await open({ state: () => { const s = stateOf('Sam'); s.body.bots = [...bots]; return s; }, other: (path, body) => {
    if (path !== '/api/bots/delete') return {};
    asked.push(body);
    if (wrong) return { status: 409, body: { error: 'busy' } };
    bots.splice(bots.findIndex((b) => b.id === body.id), 1);
    return { body: { ok: true } };
  } });
  page.document.querySelectorAll = (q) => (q === 'main > section' ? ['home', 'settings', 'step-bot'].map((id) => Object.assign(page.$(id), { id })) : []);
  await settle();
  openSettings(page);
  const press = async (answer) => {
    const done = within(page.$('bot-parts')).find((el) => el.onclick && el.textContent === 'Delete Night Owl…').onclick();
    assert.equal(page.$('ask').open, true, 'it asks first');
    assert.match(textOf(page.$('ask-text')), /its memory and all its files\. That can’t be undone/);
    page.$(answer).onclick();
    await done;
    await settle();
  };
  await press('ask-no');
  assert.deepEqual(asked, [], 'a no deletes nothing');
  await press('ask-yes');
  assert.deepEqual([page.$('home').hidden, page.$('notice').hidden, bots.length], [true, false, 3], 'it is still there, and the page says what went wrong');
  wrong = false;
  await press('ask-yes');
  assert.deepEqual(asked, [{ id: 'b1' }, { id: 'b1' }]);
  assert.equal(page.$('home').hidden, false, 'back at the others');
  assert.match(textOf(page.$('saved')), /Night Owl is deleted/);
  assert.equal(undoOf(page), undefined);
  assert.equal(page.$('to-make').hidden, false, 'there is room again');

  // One that was never finished takes a place too.
  within(page.$('bots')).find((el) => el.ariaLabel === 'Finish elk').onclick();
  assert.equal(page.$('bot-delete').hidden, false);
  page.$('bot-delete').onclick();
  page.$('ask-yes').onclick();
  await settle();
  assert.deepEqual([asked.at(-1), page.$('home').hidden], [{ id: 'b3' }, false]);
  page.$('to-make').onclick();
  assert.equal(page.$('bot-delete').hidden, true, 'a new one has nothing to delete');
});

test('the form of an unfinished bot deletes that very bot only: not one that took its name since, nor one that was finished elsewhere', async () => {
  const draft = { id: 'b1', name: 'elk', job: 'x', ready: false };
  const asked = [];
  for (const since of [{ ...draft, id: 'b2' }, { ...draft, ready: true }]) {
    let bots = [draft];
    const page = await open({ state: () => { const s = stateOf('Sam'); s.body.bots = [...bots]; return s; }, other: (path, body) => { if (path === '/api/bots/delete') asked.push(body); return { body: { ok: true } }; } });
    await settle();
    within(page.$('bots')).find((el) => el.ariaLabel === 'Finish elk').onclick();
    assert.equal(page.$('bot-delete').hidden, false);
    bots = [since];
    page.show(false);
    page.show(true);
    await settle();
    assert.equal(page.$('bot-delete').hidden, true);
    page.$('bot-delete').onclick();
    assert.equal(!!page.$('ask').open, false);
  }
  assert.deepEqual(asked, []);
});

test('a question about opening a bot up is answered by its button only, and a page that is left or a session that ends is a no', async () => {
  const asked = [];
  let answer = () => { const s = stateOf('Sam'); s.body.bots = [{ id: 'b1', name: 'owl', job: 'x', ready: true }]; return s; };
  const page = await open({ state: () => answer(), logout: () => ({}), other: (path, body) => { if (path.startsWith('/api/bots/')) asked.push([path, body]); return {}; } });
  await settle();
  openSettings(page);
  assert.deepEqual(asked, [], 'opening the page saves nothing');
  for (const [how, no] of [['Escape', () => page.$('ask').oncancel()], ['the browser itself', () => { page.$('ask').close(); page.$('ask').onclose(); }], ['No', () => page.$('ask-no').onclick()], ['Back', () => page.walk(-1)], ['signing out', () => { answer = () => signedOut; return page.$('logout').onclick(); }]]) {
    const el = choiceOf(page, 'channels');
    el.value = 'yes';
    const done = el.onchange();
    assert.equal(page.$('ask').open, true, how);
    const yes = page.$('ask-yes').onclick;
    await no();
    await done;
    assert.equal(page.$('ask').open, false, how);
    await yes(); // a press that comes too late
    await settle();
    assert.deepEqual(asked, [], how);
    if (how === 'Back') openSettings(page);
    if (how !== 'signing out') assert.equal(choiceOf(page, 'channels').value, 'no', how);
  }
});

test('a yes only counts for what the question said: when the settings behind it change meanwhile, it asks again', async () => {
  const app = { id: 'a1', version: 3, name: 'Owl', status: 'ok', permissions: { channels: true, guests: false, joins: false }, levels: { guests: 'normal', joins: 'normal' } };
  const asked = [];
  let onSave = () => {};
  const page = await open({ state: () => { const s = stateOf('Sam'); s.body.bots = [{ id: 'b1', name: 'owl', job: 'x', ready: true, guestTools: [], ...(app.gone ? {} : { slackApp: structuredClone(app) }) }]; return s; },
    other: (path, body) => { if (path.startsWith('/api/bots/slack-app/')) { asked.push([body.version, body.permission, body.on ?? body.level]); onSave(body.permission, body.on); } return {}; } });
  await settle();
  openSettings(page);
  const text = () => textOf(page.$('ask-text'));
  const start = () => { const el = choiceOf(page, 'talk-slack'); el.value = 'normal'; return el.onchange(); };
  let done = start();
  assert.doesNotMatch(text(), /could then read its answers/);
  app.permissions.channels = false; // in another tab
  await refresh(page);
  page.$('ask-yes').onclick();
  await settle();
  assert.deepEqual([asked, page.$('ask').open], [[], true], 'nothing is saved on that yes');
  assert.match(text(), /changed while this was open[^]*could then read its answers/, 'now it says what channels mean too');
  app.version = 4; // and a new token
  await refresh(page);
  page.$('ask-yes').onclick();
  await settle();
  assert.deepEqual([asked, page.$('ask').open], [[], true]);
  await refresh(page); // nothing new
  page.$('ask-yes').onclick();
  await done;
  assert.deepEqual(asked.splice(0), [[4, 'channels', true], [4, 'guests', true]]);

  // the app is replaced by one that already answers others more often: this would now be a limit going down, which needs no question
  Object.assign(app, { permissions: { channels: true, guests: false, joins: false } });
  await refresh(page);
  done = start();
  Object.assign(app, { id: 'a2', version: 1, permissions: { channels: true, guests: true, joins: false }, levels: { guests: 'more', joins: 'normal' } });
  await refresh(page);
  page.$('ask-yes').onclick();
  await done;
  assert.deepEqual([asked, page.$('ask').open, choiceOf(page, 'talk-slack').value], [[], false, 'more'], 'that yes was for another app');
  assert.match(textOf(page.$('saved')), /Nothing was saved: its settings changed/);

  // another tab turns channels on while the question is open: Undo goes back to that, not to before it
  Object.assign(app, { permissions: { channels: false, guests: false, joins: false }, levels: { guests: 'normal', joins: 'normal' } });
  await refresh(page);
  const saves = (permission, on) => { if (on !== undefined) app.permissions[permission] = on; };
  done = start();
  app.permissions.channels = true;
  await refresh(page);
  page.$('ask-yes').onclick();
  await settle();
  assert.equal(page.$('ask').open, true);
  onSave = saves;
  page.$('ask-yes').onclick();
  await done;
  assert.deepEqual(asked.splice(0), [[1, 'guests', true]]);
  await undoOf(page).onclick();
  assert.deepEqual(asked.splice(0), [[1, 'guests', false]], 'channels stay as the other tab left them');

  // and Undo saves nothing once what it was offered for has changed
  await choose(page, 'talk-slack', 'normal', true);
  asked.length = 0;
  const undo = undoOf(page);
  app.levels.guests = 'less';
  await refresh(page);
  await undo.onclick();
  assert.deepEqual([asked, choiceOf(page, 'talk-slack').value], [[], 'less']);
  assert.match(textOf(page.$('saved')), /Nothing was saved/);

  app.permissions.guests = false;
  await refresh(page);
  done = start();
  app.gone = true;
  await refresh(page);
  page.$('ask-yes').onclick();
  await done;
  assert.deepEqual([asked, page.$('ask').open], [[], false], 'the app is gone: nothing to save');
});

test('Slack: channels go on before others are let in, one change closes them all, and waiting reminders are only deleted after a yes', async () => {
  const app = { id: 'a1', version: 3, name: 'Owl', status: 'ok', permissions: { channels: false, guests: false, joins: false }, levels: { guests: 'normal', joins: 'normal' } };
  const bot = { id: 'b1', name: 'owl', job: 'x', ready: true, guestTools: [], guestReminders: true };
  const asked = [];
  let refuse = null;
  const page = await open({ state: () => { const s = stateOf('Sam'); s.body.bots = [{ ...bot, slackApp: structuredClone(app) }]; return s; }, other: (path, body) => {
    if (!path.startsWith('/api/bots/slack-app/')) return {};
    asked.push(body.level ? `${body.permission} ${body.level}` : `${body.permission} ${body.on}`);
    assert.deepEqual([body.id, body.version], ['a1', 3]);
    if (body.permission === refuse) return { status: 409, body: { error: 'changed' } };
    if (body.level) app.levels[body.permission] = body.level;
    else if (body.permission !== 'channels' && body.on && !app.permissions.channels) return { status: 409, body: { error: 'changed' } }; // as the database has it
    else Object.assign(app.permissions, { [body.permission]: body.on }, body.permission === 'channels' && !body.on && { guests: false, joins: false });
    return {};
  } });
  await settle();
  openSettings(page);
  const now = () => choiceOf(page, 'talk-slack').value;
  assert.deepEqual([now(), choiceOf(page, 'joins-slack')], ['dm', undefined], 'it can’t join in where it doesn’t answer');
  refuse = 'guests';
  await choose(page, 'talk-slack', 'normal', true);
  assert.match(textOf(page.$('ask-text')), /could then read its answers[^]*app_mentions:read[^]*channels:read \(public channels\) and groups:read/);
  assert.deepEqual([asked.splice(0), now(), textOf(page.$('saved')).trim()], [['channels true', 'guests true'], 'channels', ''], 'half of it failed: the page shows what is so, and doesn’t say Saved');
  refuse = null;
  await choose(page, 'talk-slack', 'more', true);
  assert.deepEqual([asked.splice(0), now()], [['guests more', 'guests true'], 'more']);
  await choose(page, 'joins-slack', 'quiet', true);
  assert.match(textOf(page.$('ask-text')), /would read the last 20 messages[^]*Only turn this on where people are fine[^]*message\.channels and the scopes channels:history and channels:read/);
  assert.deepEqual([asked.splice(0), choiceOf(page, 'joins-slack').value], [['joins quiet', 'joins true'], 'quiet']);
  await choose(page, 'talk-slack', 'dm', false);
  assert.match(textOf(page.$('ask-text')), /deletes every reminder/);
  assert.deepEqual([asked, now()], [[], 'more']);
  await choose(page, 'talk-slack', 'dm', true);
  assert.deepEqual([asked.splice(0), now(), app.permissions], [['channels false'], 'dm', { channels: false, guests: false, joins: false }]);
  bot.guestReminders = false;
  Object.assign(app.permissions, { channels: true, guests: true });
  await refresh(page);
  await choose(page, 'talk-slack', 'channels');
  assert.deepEqual([asked, now()], [['guests false'], 'channels'], 'no reminders to lose, so no question');
});

test('a bot’s page says how each thing stands, in boxes, and stays where it was when it is drawn again', async () => {
  const app = (more = {}) => ({ id: 'b1', version: 7, name: 'Owl', status: 'ok', permissions: { channels: true, guests: true, joins: true }, ...more });
  const bot = { id: 'b1', name: 'owl', job: 'x', ready: true, guestTools: ['web_search'], discordApp: app(), slackApp: app({ permissions: { channels: false } }) };
  const answers = { state: () => { const s = stateOf('Sam'); s.body.bots = [structuredClone(bot)]; return s; } };
  const page = await open(answers);
  await settle();
  const card = within(page.$('bots'));
  assert.deepEqual(card.map((el) => el.textContent).filter((x) => /app/.test(x)), [], 'an app that works needs no words on the card');
  openSettings(page);
  const parts = () => page.$('bot-parts').children;
  const boxes = () => page.$('part-list').children.filter((el) => el.className === 'box');
  const list = () => within(page.$('part-list')).filter((el) => el.className === 'lines').flatMap((ul) => ul.children.map((li) => li.children[0]));
  const heads = () => list().map((el) => within(el).filter((x) => ['name', 'status', 'value'].includes(x.className)).map((x) => x.textContent));
  const picks = () => within(page.$('part-list')).filter((el) => el.choices).map((el) => [el.dataset.key, el.choices.find(([one]) => one === el.value)[1]]);
  const inSight = () => (page.$('sheet').open ? parts().map((el, i) => (el.hidden ? null : heads()[i][0])).filter(Boolean) : []);
  const holds = (el, text) => within(el).some((x) => x.textContent === text);
  assert.deepEqual(boxes().map((el) => within(el).find((x) => ['Who it is', 'Its tools', 'Other people', 'By itself', 'Advanced'].includes(x.textContent)).textContent), ['Who it is', 'Its tools', 'Other people', 'By itself', 'Advanced']);
  assert.deepEqual(heads(), [['Look and personality', 'Name, picture and how it talks'], ['What others can use', 'Web search'], ['Channels', 'Where it is now, and what it does in each'],
    ['Rules', 'When this happens, do that'], ['What it remembers', 'Its notes and latest conversations'], ['Undo', 'Put its memory and files back'], ['Without asking', 'Calls you told it not to ask about'], ['Everything in one list', 'Others can talk to it, it joins in'],
    ['Its own Slack app', 'Its own app'], ['Its own Discord app', 'Its own app, others can talk to it, joins in'], ['Activity', 'How much it’s used, and why it was quiet'], ['Save as a file', 'To keep, or to make another bot from'], ['Share as a template', 'A link to its job and personality'], ['Delete this bot', 'With its memory and files']]);
  assert.deepEqual(picks(), [['talk-slack', 'Only you'], ['talk-discord', `Others too, up to ${GUEST_LEVELS.normal.perOwnerDay} replies a day`], ['joins-discord', 'When it can help'], ['channels', 'No'], ['first', 'Never'], ['hands', 'No'], ['alone', 'No']]);
  assert.deepEqual(inSight(), [], 'it starts with the page, and nothing over it');
  for (const [i, text] of [[2, 'See its channels'], [4, 'See what it remembers'], [5, 'See earlier points'], [10, 'See how much it’s used'], [10, 'Why has it been quiet?']]) assert.ok(holds(parts()[i], text), text);
  const folds = () => within(page.$('part-list')).filter((el) => el.className === 'more');
  assert.deepEqual(folds().map((el) => !!el.open), [false, false, false], 'explanations and what is rarely needed are folded at first');
  Object.assign(folds()[2], { open: true }).ontoggle();

  list()[9].onclick();
  assert.deepEqual([inSight(), page.$('sheet-title').textContent], [['Its own Discord app'], 'Its own Discord app']);
  bot.guestTools = [];
  bot.slackApp = app({ public: true });
  await refresh(page);
  assert.deepEqual([1, 7, 8, 9].map((i) => heads()[i][1]), ['Nothing yet, only answers', 'Others can talk to it, it joins in', 'Warning: its app is public', 'Its own app, others can talk to it, joins in']);
  assert.match(textOf(boxes()[2]), /Warning: its app is public\./);
  assert.deepEqual(inSight(), ['Its own Discord app']);
  assert.deepEqual(folds().map((el) => !!el.open), [false, false, true], 'what was unfolded stays so');
  list()[1].onclick();
  assert.deepEqual(inSight(), ['What others can use']);
  bot.checkIns = { on: true, perDay: 2, from: 22, to: 8 };
  delete bot.slackApp;
  bot.discordApp = app({ status: 'broken', permissions: {} });
  await refresh(page);
  assert.deepEqual(picks(), [['talk-discord', 'Only you'], ['joins-discord', 'Never'], ['channels', 'No'], ['first', 'At most twice a day'], ['from', '22:00'], ['until', '08:00'], ['hands', 'No'], ['alone', 'No']]);
  assert.match(textOf(boxes()[2]), /Stopped working: needs a new token\./);
  assert.deepEqual(inSight(), [], 'the part that was open is gone, and its window with it');
  within(boxes()[2]).find((el) => el.ariaLabel === 'Fix its Discord app').onclick();
  assert.deepEqual(inSight(), ['Its own Discord app']);
  page.$('sheet-close').onclick();
  within(boxes()[2]).find((el) => el.ariaLabel === 'Set up its own Slack app').onclick();
  assert.deepEqual(inSight(), ['Its own Slack app']);
  page.$('sheet-close').onclick();

  const settings = () => within(page.$('bot-parts')).find((el) => el.className === 'more' && holds(el, 'App settings'));
  assert.ok(holds(settings(), 'Back to the shared archie'));
  assert.ok(holds(page.$('bot-parts'), 'New token') && !holds(settings(), 'New token'), 'what fixes it is in sight');
  bot.discordApp = app();
  await refresh(page);
  assert.ok(holds(settings(), 'New token'), 'and folded away while it works');
});

test('the sentence at the top of a bot’s page tells who it answers, its tools and whether it writes first, and nothing it doesn’t know', async () => {
  const bot = { id: 'b1', name: 'owl', displayName: 'Owl', job: 'x', ready: true, guestTools: [] };
  let list = () => { throw new Error('down'); };
  const page = await open({ state: () => { const s = stateOf('Sam'); s.body.bots = [structuredClone(bot)]; return s; }, tools: () => list() });
  await settle();
  openSettings(page);
  await settle();
  const said = () => textOf(page.$('part-list').children.find((el) => el.className === 'sum')).replace(/\s+/g, ' ').replace(/ ([.,])/g, '$1').trim();
  assert.equal(said(), 'Owl answers only you. It searches the web. It never messages you first.');
  const tool = (name, bots, state = 'ready') => ({ name, url: 'https://x.test', auth: 'key', state, bots });
  list = () => ({ body: { open: true, tools: [tool('notion', ['owl']), tool('github', ['cat']), tool('old', ['owl'], 'removing')] } });
  Object.assign(bot, { checkIns: { on: true, perDay: 1, from: 21, to: 9 }, slackApp: { id: 'a', version: 1, name: 'O', status: 'ok', permissions: { channels: true, guests: true } } });
  await refresh(page);
  await settle();
  assert.equal(said(), 'Owl answers you, and others on Slack. It searches the web and uses notion. It may message you once a day.');
  const also = async (tools, open = true) => { list = () => ({ body: { open, tools } }); await refresh(page); await settle(); return said(); };
  assert.match(await also([tool('notion', ['owl']), tool('github', ['owl'], 'sign_in_again')]), /uses notion, but not github right now\./);
  assert.match(await also([{ ...tool('notion', ['owl']), off: true }]), /uses no tools right now\./, 'told again when only that changed');
  assert.match(await also([tool('notion', ['owl'])]), /uses notion\./);
  assert.match(await also([tool('notion', ['owl'])], false), /uses no tools right now\./, 'tools aren’t open to this person');
  bot.slackApp.status = 'broken';
  assert.match(await also([]), /^Owl answers only you\. Its Slack app has stopped working\. It searches the web and uses no tools yet\./);
});

test('one list says everything a bot may do, for its owner and for others, and calls on only what works', async () => {
  const YOU = ['Answer you in Discord servers', 'Answer you in Slack channels', 'Read other channels', 'Message you first', 'Hand work to your other bots', 'Work on its own', 'Use tools you connected'];
  const OTHERS = ['Talk to it on Discord', 'Hear from it unasked on Discord', 'Talk to it on Slack', 'Hear from it unasked on Slack', 'Get reminders from it', 'Get answers with web search', 'Get answers with Linear'];
  const app = (permissions) => ({ id: 'b1', version: 1, name: 'Owl', status: 'ok', permissions });
  const everything = { guests: true, joins: true };
  const look = async (discord, slack, more = {}, tools = [], may = true) => {
    const bot = { id: 'b1', name: 'owl', job: 'x', ready: true, guestTools: [], guestToolsConnected: ['linear'], ...(discord && { discordApp: app(discord) }), ...(slack && { slackApp: app(slack) }), ...more };
    let page = null;
    page = await open({ state: () => { const s = stateOf('Sam'); s.body.bots = [structuredClone(bot)]; return s; }, tools: () => { if (page?.down) throw new Error('down'); return { body: { open: may, tools } }; } });
    await settle();
    openSettings(page);
    const rows = within(page.$('bot-parts')).filter((el) => el.className === 'may').flatMap((el) => el.children);
    const read = () => rows.map((li) => ({ what: li.children[0].children[0].textContent, state: li.children[0].children[1].textContent, about: li.children[1].textContent, change: li.children[2] }));
    return { page, read, on: () => read().filter((x) => x.state === 'On').map((x) => x.what) };
  };

  const off = await look({}, {});
  assert.deepEqual(off.read().map((x) => x.what), [...YOU, ...OTHERS], 'what is off is listed too');
  assert.deepEqual(off.read().filter((x) => x.state === 'Off' && /^(When|By|It reads)/.test(x.about)).map((x) => x.what), [], 'what is off isn’t told as if it were on');
  assert.deepEqual(off.on(), ['Answer you in Discord servers'], 'its own Discord app answers its owner; everything else starts off');

  const own = 'Answer you in Discord servers';
  for (const [discord, slack, more, on] of [
    [{ guests: true }, {}, {}, [own, 'Talk to it on Discord']],
    [{ joins: true }, {}, {}, [own, 'Hear from it unasked on Discord']],
    [{}, { channels: true }, {}, [own, 'Answer you in Slack channels']],
    [{}, { channels: true, guests: true }, {}, [own, 'Answer you in Slack channels', 'Talk to it on Slack']],
    [{}, { channels: true, joins: true }, {}, [own, 'Answer you in Slack channels', 'Hear from it unasked on Slack']],
    [{}, everything, {}, [own]], // waits for channels
    [{}, {}, { readChannels: true }, [own, 'Read other channels']],
    [{}, {}, { handsOff: true }, [own, 'Hand work to your other bots']],
    [{}, {}, { worksAlone: 'on' }, [own, 'Work on its own']],
    [{}, {}, { worksAlone: 'mail' }, [own]], // it asks each time all the same
    [{}, {}, { checkIns: { on: true, perDay: 1, from: 21, to: 9, zone: 'UTC' } }, [own, 'Message you first']],
    [{}, {}, { checkIns: { on: false, perDay: 1, from: 21, to: 9, zone: 'UTC' } }, [own]],
    [{}, {}, { guestTools: ['web_search', 'linear'] }, [own]], // waits for others to talk to it
    [{ guests: true }, {}, { guestTools: ['web_search'] }, [own, 'Talk to it on Discord', 'Get answers with web search']],
    [{}, {}, { guestReminders: true }, [own]], // the same
    [{ guests: true }, {}, { guestReminders: true }, [own, 'Talk to it on Discord', 'Get reminders from it']],
    [{ guests: true }, {}, { guestTools: ['linear'] }, [own, 'Talk to it on Discord', 'Get answers with Linear']],
    [{ guests: true }, {}, { guestTools: ['web_search', 'linear'] }, [own, 'Talk to it on Discord', 'Get answers with Linear']], // Linear goes instead of the web
    [{ guests: true }, {}, { guestTools: ['web_search', 'linear'], guestToolsConnected: undefined }, [own, 'Talk to it on Discord', 'Get answers with web search']], // no Linear to use
    [everything, {}, { guestTools: ['web_search'], discordApp: { ...app(everything), status: 'broken' } }, []],
    [undefined, {}, { guestTools: ['web_search'], slackApp: { ...app({ channels: true, ...everything }), status: 'broken' } }, []],
    [everything, {}, { guestTools: ['web_search'], discordApp: { ...app(everything), status: 'broken' }, slackApp: app({ channels: true, guests: true }) }, ['Answer you in Slack channels', 'Talk to it on Slack', 'Get answers with web search']],
  ]) assert.deepEqual((await look(discord, slack, more)).on(), on, JSON.stringify([discord, slack, more]));

  const shared = await look();
  assert.deepEqual(shared.read().map((x) => [x.what, x.state]).filter(([what]) => /Talk|Answer|Hear/.test(what)), [['Talk to it', 'Off']], 'without an app of its own there is nobody else');
  const tooled = await look({}, {}, {}, [{ name: 'notion', url: 'https://x.test', auth: 'key', state: 'ready', bots: ['owl'] }, { name: 'github', url: 'https://y.test', auth: 'key', state: 'ready', bots: ['cat'] }]);
  const row = tooled.read().find((x) => x.what === 'Use tools you connected');
  assert.equal(row.state, 'On');
  assert.match(row.about, /^notion, /, 'only the tools this bot has');
  const again = await look({}, {}, {}, [{ name: 'notion', url: 'https://x.test', auth: 'sign_in', state: 'sign_in_again', bots: ['owl'] }]);
  assert.deepEqual([again.on(), again.read().find((x) => x.what === 'Use tools you connected').state], [[own], 'Not now'], 'a sign-in that is over');
  for (const [status, state, says] of [['ok', 'On', /^discord, /], ['broken', 'Not now', /discord can’t be used until its own app there works again/]]) {
    const r = (await look({}, {}, { discordApp: { ...app({}), status } }, [{ name: 'discord', url: 'https://discord.archie-look-up/', auth: 'none', state: 'ready', asks: true, acts: 'discord', bots: ['owl'] }])).read().find((x) => x.what === 'Use tools you connected');
    assert.deepEqual([r.state, says.test(r.about)], [state, true], r.about);
  }
  for (const [tool, says] of [[{ state: 'ready', off: true }, /can’t be used here for now/], [{ state: 'off' }, /can’t be used here for now/], [{ state: 'removing' }, /is being removed/]]) {
    const r = (await look({}, {}, {}, [{ name: 'notion', url: 'https://x.test', auth: 'key', bots: ['owl'], ...tool }])).read().find((x) => x.what === 'Use tools you connected');
    assert.equal(r.state, 'Not now');
    assert.match(r.about, says);
  }

  // access to tools withdrawn: what they had stays saved, and reaches no bot
  const shut = await look({ guests: true }, undefined, { guestTools: ['web_search', 'linear'] }, [{ name: 'linear', url: 'https://mcp.linear.app/mcp', auth: 'sign_in', state: 'ready', bots: ['owl'] }], false);
  assert.deepEqual(shut.on(), [own, 'Talk to it on Discord', 'Get answers with web search']);
  assert.deepEqual(shut.read().filter((x) => x.state === 'Not now').map((x) => [x.what, /isn’t open to you now/.test(x.about)]), [['Use tools you connected', true], ['Get answers with Linear', true]]);
  shut.page.down = true; // the next look at the tools fails, and the one at the account doesn't
  await refresh(shut.page);
  await settle();
  const list = () => within(shut.page.$('bot-parts')).filter((el) => el.className === 'may').flatMap((el) => el.children).map((li) => ({ what: li.children[0].children[0].textContent, state: li.children[0].children[1], about: li.children[1].textContent }));
  const unsure = list().filter((x) => x.state.hidden);
  assert.deepEqual(unsure.map((x) => x.what), ['Use tools you connected', 'Get answers with web search', 'Get answers with Linear'], 'nothing is claimed that it can’t know');
  assert.ok(unsure.every((x) => /ouldn’t look/.test(x.about)));
  shut.page.down = false;
  await refresh(shut.page);
  await settle();
  assert.deepEqual(list().filter((x) => x.state.textContent === 'Not now' && !x.state.hidden).map((x) => x.what), ['Use tools you connected', 'Get answers with Linear']);

  const broken = await look(undefined, undefined, { guestTools: ['web_search'], discordApp: { ...app({ guests: true }), status: 'broken' } });
  assert.deepEqual(broken.read().filter((x) => x.state === 'Not now').map((x) => x.what), [own, 'Talk to it on Discord', 'Get answers with web search'], 'allowed, so not off: it is back once the app works');
  assert.match(broken.read()[0].about, /new token/);
  assert.match(broken.page.$('bot-parts').children.map(textOf).join(' '), /people may get those out of it/, 'no promise that others learn nothing');

  const late = await look(undefined, undefined, { guestReminders: true, discordApp: { ...app({ guests: true }), status: 'broken' } });
  assert.deepEqual(late.read().filter((x) => x.what === 'Get reminders from it').map((x) => [x.state, x.about]), [['Not now', 'Nobody else can talk to it until its own app works again.']]);

  const { page, read } = await look({ guests: true }, {});
  const inSight = () => page.$('sheet').open && page.$('sheet-title').textContent;
  for (const [what, part] of [['Get answers with web search', 'What others can use'], ['Get reminders from it', 'What others can use']]) {
    read().find((x) => x.what === what).change.onclick();
    assert.equal(inSight(), part, `Change: ${what}`);
  }
  const quiet = await look({ joins: true }, {});
  for (const [what, key] of [['Talk to it on Slack', 'talk-slack'], ['Hear from it unasked on Slack', 'talk-slack'], ['Hear from it unasked on Discord', 'joins-discord'], ['Read other channels', 'channels'], ['Message you first', 'first'], ['Hand work to your other bots', 'hands'], ['Work on its own', 'alone'], ['Get answers with web search', 'talk-discord']]) {
    rowOf(quiet.page, 'Everything in one list').onclick();
    let reached = 0;
    choiceOf(quiet.page, key).focus = () => { reached++; };
    quiet.read().find((x) => x.what === what).change.onclick();
    assert.deepEqual([quiet.page.$('sheet').open, reached], [false, 1], `Change: ${what}`);
  }
  const old = await look(undefined, undefined, { discordApp: { ...app({ guests: true }), status: 'broken' } });
  old.read().find((x) => x.what === 'Talk to it on Discord').change.onclick();
  assert.equal(old.page.$('sheet-title').textContent, 'Its own Discord app', 'what has to work first');
});

test('reading other channels is one choice on the bot\'s page, off at first, and asks before it goes on', async () => {
  const bot = { id: 'b1', name: 'owl', job: 'x', ready: true, guestTools: [], readChannels: false };
  const asked = [];
  const page = await open({
    state: () => { const s = stateOf('Sam'); Object.assign(s.body, { bots: [structuredClone(bot)] }); return s; },
    other: (path, body) => { if (path === '/api/bots/read-channels') { asked.push(body); bot.readChannels = body.on; } return {}; },
  });
  await settle();
  openSettings(page);
  assert.equal(choiceOf(page, 'channels').value, 'no');
  await choose(page, 'channels', 'yes', true);
  assert.match(textOf(page.$('ask-text')), /only gets channels they can see themselves/);
  assert.equal(choiceOf(page, 'channels').value, 'yes');
  await undoOf(page).onclick();
  assert.deepEqual([asked, choiceOf(page, 'channels').value], [[{ id: 'b1', on: true }, { id: 'b1', on: false }], 'no']);
  assert.deepEqual([/Put back/.test(textOf(page.$('saved'))), undoOf(page)], [true, undefined]);
});

test('working on its own is one choice on the bot\'s page: off at first, with what it does and the risk said before it is on', async () => {
  const bot = { id: 'b1', name: 'owl', job: 'x', ready: true, guestTools: [] };
  const asked = [];
  let is = 'on';
  const page = await open({
    state: () => { const s = stateOf('Sam'); Object.assign(s.body, { bots: [structuredClone(bot)] }); return s; },
    other: (path, body) => { if (path === '/api/bots/works-alone') { asked.push(body); bot.worksAlone = body.on ? is : undefined; } return {}; },
  });
  await settle();
  openSettings(page);
  assert.equal(choiceOf(page, 'alone').value, 'no');
  await choose(page, 'alone', 'yes', false);
  assert.deepEqual([asked, choiceOf(page, 'alone').value], [[], 'no']);
  await choose(page, 'alone', 'yes', true);
  const said = textOf(page.$('ask-text'));
  for (const about of [/without asking you first/, /Stop and Send now/, /goes by itself after about a minute/, /The risk:/, /publishing an announcement/, /a Slack message that only one person sees/, /still waits for your Allow for what can’t be undone/, /Gmail/, new RegExp(`After ${ALONE.day} such things`)]) assert.match(said, about);
  assert.equal(ALONE.countMs, 60_000, 'about a minute');
  assert.equal(choiceOf(page, 'alone').value, 'yes');
  await undoOf(page).onclick();
  await choose(page, 'alone', 'yes', true);
  await choose(page, 'alone', 'no');
  assert.deepEqual(asked.map((a) => a.on), [true, false, true, false]);
  assert.equal(undoOf(page), undefined, 'going back would open it up again');
  is = 'mail';
  assert.doesNotMatch(textOf(page.$('part-list')), /It still asks you each time/);
  await choose(page, 'alone', 'yes', true);
  assert.match(textOf(page.$('part-list')), /It still asks you each time: it has Gmail, or may know something from your mail/);
});

test('a card that goes by itself counts down on the page, and says so when a Stop came too late', async (t) => {
  const late = { status: 409, body: { error: 'no_such_button' } };
  let answer = { body: {} };
  const chat = chatty({ '/api/chat/press': () => answer });
  const card = (goes) => message('4', 'notes is about to do this', { bot: null, buttons: [{ action: 'tool:ok:1', label: 'Send now', style: 'primary' }, { action: 'tool:no:1', label: 'Stop' }], ...(goes !== undefined && { goes }) });
  const say = (m, more) => { chat.said = { messages: [m], whole: true, since: 's1', waiting: true, doing: 'sends', ...more }; };
  say(card());
  const page = await open(chat.answers);
  await settle();
  await chatWith(page);
  const log = () => textOf(page.$('chat-log'));
  const look = async () => { page.clock(); await settle(); };
  assert.doesNotMatch(log(), /Goes by itself/, 'no card is known to be out');
  say(card(42_000));
  await look();
  const line = () => within(page.$('chat-log')).find((el) => el.className === 'goes');
  assert.match(line().textContent, /^Goes by itself in 4[12] seconds$/);
  assert.deepEqual([line().role, line().ariaLive], ['timer', 'off']);
  const [first, stop] = [line(), within(page.$('chat-log')).find((el) => el.textContent === 'Stop')];
  say(card(800));
  await look();
  assert.equal(line(), first, 'the card itself stays, and with it the button under somebody’s finger');
  assert.equal(line().textContent, 'Goes by itself in 1 second');
  // The clock of the device is set back while the page waits for an answer.
  const clock = Date.now;
  const theirs = chat.answers.other;
  chat.answers.other = (path, sent) => { if (path === '/api/chat') t.mock.method(Date, 'now', () => clock() - 60_000); return theirs(path, sent); };
  say(card(30_000));
  await look();
  assert.match(line().textContent, /^Goes by itself in (29|30) seconds$/);
  chat.answers.other = theirs;
  t.mock.restoreAll();
  say(card(false));
  await look();
  assert.match(line().textContent, /^It won’t go by itself any more\. Press Send now/);
  say(card(0));
  await look();
  assert.equal(line().textContent, 'Going now');
  const pressing = stop.onclick();
  assert.equal(line().textContent, 'Pressed. One moment…');
  await pressing;
  await settle();
  answer = late;
  await stop.onclick();
  await settle();
  assert.match(page.$('chat-problem').textContent, /That came too late\. The card says how it ended\./);
  // The card is over before the press is answered.
  let reply;
  answer = new Promise((r) => { reply = r; });
  say(card(0));
  await look();
  const last = within(page.$('chat-log')).find((el) => el.textContent === 'Stop').onclick();
  assert.equal(page.$('chat-problem').textContent, '');
  say(message('4', 'Nobody pressed Stop, so it was sent, once.', { bot: null }), { waiting: false, doing: null });
  await look();
  assert.deepEqual([line(), /it was sent, once/.test(log())], [undefined, true]);
  reply(late);
  await last;
  assert.match(page.$('chat-problem').textContent, /That came too late\./);
});

test('What they did says of a bot that works on its own what went by itself, and what was stopped', async () => {
  const now = Date.now();
  const did = ['sent', 'alone_sent', 'alone_failed', 'alone_declined', 'alone_pending'].map((status, i) => ({ bot: 'b1', at: new Date(now - i * 1000).toISOString(), kind: 'tool', status, tool: 'create_issue', service: 'Linear' }));
  const lines = feedDays(did, () => 'Owl', now).flatMap((d) => d.lines).map((l) => [l.title.split(' ')[0], l.text.replace(/^Owl, [^,]+, /, '')]);
  assert.deepEqual(lines, [['Used', 'with your OK'], ['Used', 'by itself'], ['Used', 'by itself, but it didn’t work'], ['Wanted', 'you stopped it, so nothing was sent'], ['Wanted', 'it goes by itself in a moment, unless you stop it']]);
});

test('handing work over is one choice on the bot\'s page, off at first, with its limits', async () => {
  const bot = { id: 'b1', name: 'owl', job: 'x', ready: true, guestTools: [], handsOff: false };
  const asked = [];
  const page = await open({
    state: () => { const s = stateOf('Sam'); Object.assign(s.body, { bots: [structuredClone(bot)] }); return s; },
    other: (path, body) => { if (path === '/api/bots/hand-offs') { asked.push(body); bot.handsOff = body.on; } return {}; },
  });
  await settle();
  openSettings(page);
  assert.equal(choiceOf(page, 'hands').value, 'no');
  assert.match(textOf(page.$('part-list')), new RegExp(`at most ${HAND_OFFS.perAnswer} jobs, a job is handed on at most ${HAND_OFFS.deep} times in a row, and at most ${HAND_OFFS.perStart} come from one message`));
  await choose(page, 'hands', 'yes', false);
  assert.deepEqual(asked, []);
  await choose(page, 'hands', 'yes', true);
  assert.match(textOf(page.$('ask-text')), /Each uses your Claude plan/);
  assert.equal(choiceOf(page, 'hands').value, 'yes');
  await undoOf(page).onclick();
  assert.deepEqual(asked, [{ id: 'b1', on: true }, { id: 'b1', on: false }]);
  await choose(page, 'hands', 'yes', true);
  await choose(page, 'hands', 'no');
  assert.equal(undoOf(page), undefined, 'going back would open it up again');
  page.$('to-account').onclick();
  assert.equal(textOf(page.$('saved')).trim(), '', 'what was saved is not told on another page');
});

test('searching the web is one choice on the bot\'s page: off at once, on again only after a question', async () => {
  const bot = { id: 'b1', name: 'owl', job: 'x', ready: true, guestTools: ['web_search'], noWeb: false, discordApp: { status: 'connected', permissions: { guests: true } } };
  const asked = [];
  let choice = true;
  const page = await open({
    state: () => { const s = stateOf('Sam'); Object.assign(s.body, { webChoice: choice, bots: [structuredClone(bot)] }); return s; },
    other: (path, body) => { if (path === '/api/bots/web-search') { asked.push(body); bot.noWeb = !body.on; } return {}; },
  });
  await settle();
  openSettings(page);
  assert.equal(choiceOf(page, 'web').value, 'yes');
  await choose(page, 'web', 'no');
  assert.deepEqual([asked, choiceOf(page, 'web').value, undoOf(page)], [[{ id: 'b1', on: false }], 'no', undefined], 'going back would open it up again');
  assert.match(textOf(page.$('part-list')), /doesn’t search the web/);
  assert.match(textOf(page.$('bot-parts')), /Searching the web is off for this bot\. You allowed it for others/);
  await choose(page, 'web', 'yes', false);
  assert.equal(asked.length, 1);
  await choose(page, 'web', 'yes', true);
  assert.match(textOf(page.$('ask-text')), /without asking you each time.*search for others who talk to it too/s);
  assert.deepEqual([asked.at(-1), choiceOf(page, 'web').value], [{ id: 'b1', on: true }, 'yes']);
  await undoOf(page).onclick();
  assert.equal(bot.noWeb, true);
  // Not offered while the machines can't do it, unless it is off already.
  bot.noWeb = false; choice = false;
  await refresh(page);
  assert.equal(choiceOf(page, 'web'), undefined);
  assert.match(textOf(page.$('part-list')), /It +searches the web/);
  bot.noWeb = true;
  await refresh(page);
  assert.equal(choiceOf(page, 'web').value, 'no');
});

test('the morning digest: a row in Settings, and a window with its time, days, service and bots', async () => {
  const bots = [{ id: 'b1', name: 'owl', job: 'x', ready: true, guestTools: [] }, { id: 'b2', name: 'fox', displayName: 'Fox', job: 'x', ready: true, guestTools: [] }, { id: 'b3', name: 'new', job: 'x', ready: false, guestTools: [] }];
  const chats = [{ surface: 'slack', workspaceId: 'T1', id: 'U1' }, { surface: 'discord', workspaceId: '', id: '1' }];
  const asked = [];
  let digest = null;
  let fail = null;
  const page = await open({
    state: () => { const s = stateOf('Sam'); Object.assign(s.body, { bots: structuredClone(bots), chats, digest }); return s; },
    other: (path, body) => {
      if (path !== '/api/digest') return {};
      asked.push(body);
      if (fail) return { status: 400, body: { error: fail } };
      digest = { ...body };
      return {};
    },
  });
  await settle();
  page.$('to-account').onclick();
  await settle();
  const box = () => page.$('account-digest');
  const button = (text) => within(box()).find((el) => el.textContent === text);
  const fields = () => within(box()).filter((el) => el.className === 'level').map((label) => label.children.at(-1));
  const ticks = () => within(box()).filter((el) => el.type === 'checkbox');
  const form = () => within(box()).find((el) => el.onsubmit);
  const send = async () => { await form().onsubmit({ preventDefault() {} }); await settle(); };
  assert.match(page.$('digest-status').textContent, /^Off/);
  page.$('to-digest').onclick();
  await settle();
  assert.deepEqual([page.$('sheet').open, page.$('sheet-title').textContent, box().hidden], [true, 'Morning digest', false]);
  assert.deepEqual([fields().map((f) => f.value), ticks().map((x) => [x.value, x.checked])], [['08:30', 'all', 'slack'], [['b1', true], ['b2', true]]], 'only bots that are ready');
  assert.ok(!button('Turn it off'));
  fields()[0].value = '07:05'; fields()[1].value = 'weekdays'; fields()[2].value = 'discord'; ticks()[0].checked = false;
  fail = 'no_digest_bot';
  await send();
  assert.match(page.$('notice').textContent, /Tick at least one bot/);
  assert.deepEqual([fields()[0].value, ticks()[0].checked], ['07:05', false], 'what was chosen is still there');
  fail = null;
  await send();
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const saved = { on: true, minute: 425, weekdays: true, surface: 'discord', bots: ['b2'], zone };
  assert.deepEqual(asked, [saved, saved]);
  assert.deepEqual([page.$('sheet').open, page.$('digest-status').textContent], [false, 'Weekdays at 07:05, from 1 bot']);
  page.$('to-digest').onclick();
  await settle();
  assert.deepEqual([fields().map((f) => f.value), ticks().map((x) => x.checked)], [['07:05', 'weekdays', 'discord'], [false, true]]);
  await button('Turn it off').onclick();
  await settle();
  assert.deepEqual(asked.at(-1), { ...saved, on: false });
  assert.match(page.$('digest-status').textContent, /^Off/);
});

test('suggestions: a row in Settings, off until turned on, and its window says how often and what it costs', async () => {
  const sent = [];
  let suggests = false;
  let fail = null;
  const page = await open({
    state: () => { const s = stateOf('Sam'); Object.assign(s.body, { suggests }); return s; },
    other: (path, body) => {
      if (path !== '/api/suggestions') return {};
      sent.push(body);
      if (fail) return { status: 400, body: { error: fail } };
      suggests = body.on;
      return {};
    },
  });
  await settle();
  page.$('to-account').onclick();
  await settle();
  const button = (text) => within(page.$('account-suggest')).find((el) => el.textContent === text);
  const begin = async () => { page.$('to-suggest').onclick(); await settle(); };
  assert.equal(page.$('suggest-row').hidden, false);
  assert.match(page.$('suggest-status').textContent, /^Off/);
  await begin();
  assert.deepEqual([page.$('sheet').open, page.$('sheet-title').textContent, page.$('account-suggest').hidden, sent.length], [true, 'Suggestions', false, 0], 'opening it changes nothing');
  const said = textOf(page.$('account-suggest'));
  const S = SUGGESTIONS;
  for (const text of ['Nothing is added without your Yes', 'one short request from your Claude plan, at most once a day', `at least ${S.said} times`, `at least ${S.apart} days between two`, `${S.quietly} after three in a row`,
    'on this page, with Yes, Not now and Stop suggesting', 'Text you pasted into a message yourself is part of it', 'nowhere to send a suggestion', `between ${S.quiet.to}:00 and ${S.quiet.from}:00`, `in the last ${S.days} days`]) assert.ok(said.includes(text), text);
  assert.deepEqual([S.row, S.wait], [3, 24], 'as the page says: three in a row, and a day');
  fail = 'bad_field';
  await button('Turn them on').onclick();
  await settle();
  assert.deepEqual([page.$('notice').hidden, /^Off/.test(page.$('suggest-status').textContent)], [false, true], 'not saved, and it says so');
  fail = null;
  await button('Turn them on').onclick();
  await settle();
  assert.deepEqual([sent.at(-1).on, typeof sent.at(-1).zone, page.$('sheet').open], [true, 'string', false]);
  assert.match(page.$('suggest-status').textContent, /^On/);
  await begin();
  assert.equal(button('Turn them on'), undefined);
  await button('Turn them off').onclick();
  await settle();
  assert.equal(sent.at(-1).on, false);
  assert.match(page.$('suggest-status').textContent, /^Off/);
});

test('where they are: the browser is asked only on a press, and nothing is shared when it says no or the window was closed meanwhile', async () => {
  const sent = [];
  const looks = [];
  let whereSince = null;
  const page = await open({
    tools: () => ({ body: { open: true, tools: [], everyday: [{ name: 'nearby', label: 'Near me', url: 'https://nearby.archie-look-up/', about: 'x', sends: 'y' }] } }),
    geolocation: { getCurrentPosition: (yes, no) => looks.push({ yes, no }) },
    state: () => { const s = stateOf('Sam'); Object.assign(s.body, { whereSince }); return s; },
    other: (path, body) => {
      if (!path.startsWith('/api/where')) return {};
      sent.push([path, body]);
      whereSince = path === '/api/where' ? '2027-01-02T10:00:00.000Z' : null;
      return {};
    },
  });
  await settle();
  page.$('to-account').onclick();
  await settle();
  const button = (text) => within(page.$('account-where')).find((el) => el.textContent === text);
  const begin = async () => { page.$('to-where').onclick(); await settle(); button(whereSince ? 'Share it again' : 'Share where you are').onclick(); await settle(); };
  const spot = { coords: { latitude: 52.5163, longitude: 13.3777, accuracy: 30 } };
  assert.equal(page.$('where-row').hidden, false);
  assert.match(page.$('where-status').textContent, /^Not shared/);
  page.$('to-where').onclick();
  await settle();
  assert.deepEqual([page.$('sheet').open, page.$('sheet-title').textContent, page.$('account-where').hidden, looks.length], [true, 'Where you are', false, 0], 'opening it asks nothing');
  assert.ok(!button('Delete it'));
  button('Share where you are').onclick();
  button('Asking your browser…').onclick();
  assert.equal(looks.length, 1, 'once, however often it is pressed');
  looks[0].no({ code: 1 });
  await settle();
  assert.match(page.$('notice').textContent, /didn’t allow it/);
  assert.ok(button('Share where you are'), 'it can be tried again');
  button('Share where you are').onclick();
  looks[1].no({ code: 3 });
  await settle();
  assert.match(page.$('notice').textContent, /couldn’t tell where you are/);
  button('Share where you are').onclick();
  page.$('sheet-close').onclick();
  await settle();
  looks[2].yes(spot);
  await settle();
  assert.deepEqual(sent, [], 'a yes after the window was closed shares nothing');
  await begin();
  looks[3].yes({ coords: { ...spot.coords, accuracy: 4200 } });
  await settle();
  assert.deepEqual(sent, [['/api/where', { lat: 52.5163, lon: 13.3777 }]]);
  assert.match(page.$('where-status').textContent, /^Shared, last updated /);
  assert.match(textOf(page.$('saved')), /only to about 4 km/);
  page.$('to-where').onclick();
  await settle();
  await button('Delete it').onclick();
  await settle();
  assert.deepEqual([sent.at(-1), page.$('where-status').textContent.startsWith('Not shared'), page.$('sheet').open], [['/api/where/forget', {}], true, false]);
});

test('where they are: an answer of the browser that comes after the window was left, whichever way, shares nothing', async () => {
  const ways = {
    'straight back to the first page': (page) => page.walk(-2),
    'one step back': (page) => page.walk(-1),
    'closed, while the browser is still going back': (page) => { page.later = true; page.$('sheet-close').onclick(); },
    'another page of the menu': (page) => page.$('to-home').onclick(),
    'signed out': (page) => { page.$('logout').onclick(); },
    'left and opened again': async (page) => { page.$('sheet-close').onclick(); await settle(); page.$('to-where').onclick(); },
  };
  for (const [way, leave] of Object.entries(ways)) {
    const sent = [];
    let yes;
    const page = await open({
      tools: () => ({ body: { open: true, tools: [], everyday: [{ name: 'nearby', label: 'Near me', url: 'https://nearby.archie-look-up/', about: 'x', sends: 'y' }] } }),
      geolocation: { getCurrentPosition: (fn) => { yes = fn; } },
      state: () => stateOf('Sam'),
      other: (path) => { if (path.startsWith('/api/where')) sent.push(path); return {}; },
    });
    await settle();
    page.$('to-account').onclick();
    await settle();
    page.$('to-where').onclick();
    await settle();
    within(page.$('account-where')).find((el) => el.textContent === 'Share where you are').onclick();
    await leave(page);
    if (!page.later) await settle();
    yes({ coords: { latitude: 52.5163, longitude: 13.3777, accuracy: 30 } });
    await settle();
    assert.deepEqual(sent, [], way);
  }
});

test('where they are: shared once, the page looks again by itself, only in sight and in a browser that allows it', async () => {
  const at = '2027-01-02T10:00:00.000Z';
  const spot = (accuracy) => ({ coords: { latitude: 1, longitude: 2, accuracy } });
  for (const [what, o, goes] of [
    ['allowed', {}, 1], ['the browser would ask', { allowed: 'prompt' }, 0], ['refused', { allowed: 'denied' }, 0], ['a browser that doesn\'t say', { allowed: null }, 0],
    ['not shared', { since: null, stays: false }, 0], ['shared before it could stay', { stays: false }, 0], ['only a rough idea', { accuracy: 4000 }, 0],
  ]) {
    const { allowed = 'granted', since = at, stays = true, accuracy = 30 } = o;
    const sent = [];
    let looks = 0;
    const page = await open({
      geolocation: { getCurrentPosition: (yes) => { looks += 1; yes(spot(accuracy)); } },
      permissions: allowed && { query: async () => ({ state: allowed }) },
      state: () => { const s = stateOf('Sam'); Object.assign(s.body, { whereSince: since, whereStays: stays }); return s; },
      other: (path, body) => { if (path.startsWith('/api/where')) sent.push([path, body]); return path === '/api/where/again' ? { body: { since: at } } : {}; },
    });
    await settle();
    assert.deepEqual(sent, goes ? [['/api/where/again', { lat: 1, lon: 2 }]] : [], what);
    assert.equal(looks, goes || o.accuracy ? 1 : 0, `${what}: the browser is not asked`);
    page.clock();
    await settle();
    assert.equal(sent.length, goes, `${what}: not at every look at the state`);
  }
});

test('where they are: a bot\'s link opens the window, and asks nothing by itself', async () => {
  let looks = 0;
  const page = await open({
    hash: '#where',
    tools: () => ({ body: { open: true, tools: [], everyday: [{ name: 'nearby', label: 'Near me', url: 'https://nearby.archie-look-up/', about: 'x', sends: 'y' }] } }),
    geolocation: { getCurrentPosition: () => { looks += 1; } },
    state: () => stateOf('Sam'),
  });
  await settle();
  assert.deepEqual([page.$('sheet').open, page.$('sheet-title').textContent, looks], [true, 'Where you are', 0]);
  assert.ok(within(page.$('account-where')).some((el) => el.textContent === 'Share where you are'));
  page.$('sheet-close').onclick();
  await settle();
  page.clock();
  await settle();
  assert.equal(page.$('sheet').open, false, 'once');
});

test('where they are: no row where the look-up isn\'t offered, and a browser that can\'t tell says so', async () => {
  const none = await open({ state: () => stateOf('Sam') });
  await settle();
  none.$('to-account').onclick();
  await settle();
  assert.equal(none.$('where-row').hidden, true);
  // Shared before, and not offered any more: it can still be deleted.
  const page = await open({ state: () => { const s = stateOf('Sam'); s.body.whereSince = '2027-01-02T10:00:00.000Z'; return s; } });
  await settle();
  page.$('to-account').onclick();
  await settle();
  page.$('to-where').onclick();
  await settle();
  await within(page.$('account-where')).find((el) => el.textContent === 'Share it again').onclick();
  assert.match(page.$('notice').textContent, /couldn’t tell where you are/);
  assert.ok(within(page.$('account-where')).some((el) => el.textContent === 'Delete it'));
});

test('messaging first says what it costs before it goes on, then takes how often and the quiet hours', async () => {
  const bot = { id: 'b1', name: 'owl', job: 'x', ready: true, guestTools: [] };
  const asked = [];
  let fail = false;
  const page = await open({
    state: () => { const s = stateOf('Sam'); Object.assign(s.body, { bots: [structuredClone(bot)] }); return s; },
    other: (path, body) => {
      if (path !== '/api/bots/check-ins') return {};
      asked.push(body);
      if (fail) return { status: 400, body: { error: 'bad_field' } };
      bot.checkIns = { ...body, id: undefined };
      return {};
    },
  });
  await settle();
  openSettings(page);
  assert.deepEqual([choiceOf(page, 'first').value, choiceOf(page, 'from')], ['0', undefined], 'no quiet hours while it never does');
  await choose(page, 'first', '1', true);
  assert.match(textOf(page.$('ask-text')), /one full answer from your Claude plan for each time a day you allow, also when it finds nothing worth sending, and up to 8 short looks/);
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  assert.deepEqual(asked, [{ id: 'b1', on: true, perDay: 1, from: 21, to: 9, zone }]);
  assert.deepEqual(['first', 'from', 'until'].map((key) => choiceOf(page, key).value), ['1', '21', '9']);
  assert.deepEqual([choiceOf(page, 'from').choices.length, choiceOf(page, 'until').choices.length], [23, 23], 'the two hours can\'t be the same');
  await choose(page, 'first', '3', true);
  assert.match(textOf(page.$('ask-text')), /up to 3 times a day instead of 1/);
  assert.deepEqual([asked.at(-1).perDay, choiceOf(page, 'first').value], [3, '3']);
  fail = true;
  await choose(page, 'from', '23');
  assert.deepEqual([asked.at(-1).from, asked.at(-1).perDay], [23, 3]);
  assert.deepEqual([choiceOf(page, 'from').value, textOf(page.$('saved')).trim()], ['21', ''], 'not saved, so not shown');
  fail = false;
  await choose(page, 'until', '7');
  await undoOf(page).onclick();
  assert.deepEqual(asked.slice(-2).map((x) => [x.from, x.to]), [[21, 7], [21, 9]]);
  await choose(page, 'first', '0');
  assert.deepEqual([asked.at(-1), undoOf(page)], [{ id: 'b1', on: false, perDay: 3, from: 21, to: 9, zone }, undefined]);
});

test('what others can use through a bot has its own switch, shown once they can talk to it', async () => {
  const bot = { id: 'b1', name: 'owl', job: 'x', ready: true, guestTools: [], discordApp: { id: 'b1', version: 7, name: 'Owl app', status: 'ok', permissions: { guests: false } } };
  const state = () => { const s = stateOf('Sam'); Object.assign(s.body, { ownApps: true, bots: [structuredClone(bot)] }); return s; };
  const asked = [];
  const open1 = async () => {
    const page = await open({ state, other: (path, body) => { if (path === '/api/bots/guest-tool') { asked.push(body); bot.guestTools = body.on ? [body.tool] : []; } return {}; } });
    await settle();
    openSettings(page);
    return page;
  };
  const all = (el) => (typeof el === 'string' ? [] : [el, ...el.children.flatMap(all)]);
  const button = (page, text) => all(page.$('bot-parts')).find((el) => el.textContent === text);
  assert.equal(button(await open1(), 'Let it search the web for others'), undefined, 'nobody else can talk to it');
  bot.slackApp = { id: 'b1', version: 1, name: 'Owl', status: 'ok', permissions: { channels: false, guests: true } };
  assert.equal(button(await open1(), 'Let it search the web for others'), undefined, 'nor in Slack while channels are off');
  bot.discordApp.permissions.guests = true;
  const page = await open1();
  assert.match(textOf(page.$('bot-parts')), /can’t look anything up for others/);
  await button(page, 'Let it search the web for others').onclick();
  await settle();
  assert.match(textOf(page.$('bot-parts')), /It can search the web when others ask/);
  await button(page, 'Stop searching the web for others').onclick();
  assert.deepEqual(asked, [true, false].map((on) => ({ id: 'b1', tool: 'web_search', on })));
});

test('how much a bot is used: numbers for its owner, itself and each other person, only when asked', async () => {
  const none = { week: 0, month: 0 };
  const asked = [];
  let use = { you: { week: 3, month: 12 }, itself: none, others: { week: 4, month: 9, people: 3 }, people: [{ surface: 'discord', guest: '42', week: 4, month: 6 }, { surface: 'slack', guest: 'U<b>7', week: 0, month: 3 }] };
  const page = await open({ state: () => { const s = stateOf('Sam'); s.body.bots = [{ id: 'b1', name: 'owl', job: 'x', ready: true }]; return s; }, other: (path, body) => { if (path !== '/api/bots/use') return {}; asked.push(body); return { body: use }; } });
  await settle();
  openSettings(page);
  const all = (el) => (typeof el === 'string' ? [] : [el, ...el.children.flatMap(all)]);
  const button = (text) => all(page.$('bot-parts')).find((el) => el.textContent === text);
  const shown = () => textOf(page.$('bot-parts'));
  page.$('bot-parts').querySelectorAll = (which) => all(page.$('bot-parts')).filter((el) => `.${el.className}` === which);
  assert.deepEqual(asked, []);
  await button('See how much it’s used').onclick();
  assert.deepEqual(asked, [{ id: 'b1' }]);
  assert.match(shown(), /You[^]*3 in 7 days, 12 in 30 days[^]*On its own[^]*0 in 7 days, 0 in 30 days[^]*Other people \(3\)[^]*4 in 7 days, 9 in 30 days[^]*Discord user 42[^]*4 in 7 days, 6 in 30 days[^]*Slack user U<b>7[^]*0 in 7 days, 3 in 30 days[^]*the 2 who used it most/);
  assert.deepEqual(all(page.$('bot-parts')).filter((el) => el.textContent === 'Open their profile').map((el) => el.href), ['https://discord.com/users/42']);
  button('Close').onclick();
  assert.doesNotMatch(shown(), /user 42/);
  use = { you: none, itself: none, others: { ...none, people: 0 }, people: [] };
  await button('See how much it’s used').onclick();
  assert.doesNotMatch(shown(), /Who else|used it most/);
  page.show(false);
  assert.doesNotMatch(shown(), /in 30 days/, 'out of sight, somebody else may sign in');
});

test('what uses the Claude plan is looked up when its owner asks, under Settings: by bot and what it was for, and gone when they go elsewhere', async () => {
  let use = { days: 7, since: '2026-12-29T10:00:00Z', bots: [
    { bot: 'b1', share: 0.796, for: [{ kind: 'schedule', plan: 't1', text: 'the <b>news</b>', times: 3, share: 0.7 }, { kind: 'message', times: 1, share: 0.09 }, { kind: 'task', times: 2, share: 0.004 }, { kind: 'check_in', share: 0.002 }] },
    { bot: null, share: 0.204, for: [] }] };
  const asked = [];
  let bots = [{ id: 'b1', name: 'owl', displayName: 'Owl', job: 'x', ready: true }];
  const page = await open({ state: () => { const s = stateOf('Sam'); s.body.bots = structuredClone(bots); return s; }, other: (path, body) => { if (path !== '/api/plan-use') return {}; asked.push(body); return { body: use }; } });
  await settle();
  page.$('to-account').onclick();
  const box = page.$('claude-use');
  const button = (text) => within(box).find((el) => el.textContent === text);
  assert.equal(asked.length, 0);
  await button('See what uses it').onclick();
  assert.equal(asked.length, 1);
  assert.match(textOf(box), /The last 7 days[^]*Counted since [^]*Owl: 80%[^]*A schedule: the <b>news<\/b>[^]*70%, 3 times[^]*Your messages[^]*9%, once[^]*A task that’s gone[^]*under 1%, 2 times[^]*Check-ins[^]*under 1%[^]*Bots you deleted: 20%[^]*Claude doesn’t tell archie/);
  page.show(false);
  assert.doesNotMatch(textOf(box), /news/, 'out of sight, somebody else may sign in');
  use = { days: 7, since: null, bots: [] };
  page.show(true);
  await settle();
  await button('See what uses it').onclick();
  assert.match(textOf(box), /Nothing counted yet/);
  assert.doesNotMatch(textOf(box), /Counted since|Claude doesn’t tell/);
});

test('what the breakdown of the Claude account shows goes with leaving Settings, also an answer still on its way, and it is there without a bot that is ready', async () => {
  const give = [];
  const body = { days: 7, since: null, bots: [{ bot: 'b1', share: 1, for: [{ kind: 'schedule', plan: 't1', text: 'SECRET plan', times: 1, share: 1 }] }] };
  const page = await open({ state: () => { const s = stateOf('Sam'); s.body.bots = [{ id: 'b1', name: 'owl', job: 'x', ready: false }]; return s; }, other: (path) => (path === '/api/plan-use' ? new Promise((done) => { give.push(() => done({ body })); }) : {}) });
  await settle();
  page.$('to-account').onclick();
  const box = page.$('claude-use');
  assert.equal(box.hidden, false);
  const press = () => within(box).find((el) => el.textContent === 'See what uses it').onclick();
  press();
  give[0]();
  await settle();
  assert.match(textOf(box), /SECRET plan/);
  page.$('to-home').onclick();
  assert.doesNotMatch(textOf(box), /SECRET/);
  page.$('to-account').onclick();
  assert.doesNotMatch(textOf(box), /SECRET/);
  press();
  page.$('to-home').onclick();
  give[1]();
  await settle();
  page.$('to-account').onclick();
  assert.doesNotMatch(textOf(box), /SECRET/);
  assert.equal(give.length, 2, 'asked for only with a press');
});

test('what a bot may do without asking is listed in its settings, and each is stopped after a second press', async () => {
  const asked = [];
  let rules = [{ id: 'r1', says: 'It may use <b>comment</b> on Linear.', same: [{ name: 'team', value: 'T' }], used: 3, today: 1, last: '2027-03-01T09:00:00Z', ends: '2027-03-20T09:00:00Z' }, { id: 'r2', says: 'It may use search on Notion.', same: [], used: 0, today: 0, last: null, ends: '2027-03-21T09:00:00Z' }];
  const page = await open({ state: () => { const s = stateOf('Sam'); s.body.bots = [{ id: 'b1', name: 'owl', job: 'x', ready: true }]; return s; }, other: (path, body) => {
    if (!path.startsWith('/api/bots/without-asking')) return {};
    asked.push([path.slice('/api/bots/without-asking'.length), body]);
    if (path.endsWith('/stop')) rules = rules.filter((r) => r.id !== body.rule);
    return { body: { most: 20, rules } };
  } });
  await settle();
  openSettings(page);
  const button = (text) => within(page.$('bot-parts')).find((el) => el.textContent === text);
  const shown = () => textOf(page.$('bot-parts'));
  assert.deepEqual(asked, [], 'only when asked');
  await button('See what it may do').onclick();
  assert.match(shown(), /<b>comment<\/b> on Linear[^]*Always the same: team T[^]*Used 3 times, 1 of 20 today[^]*search on Notion[^]*Not used yet/);
  button('Stop this').onclick();
  assert.equal(asked.length, 1, 'nothing yet');
  await button('Yes, stop it').onclick();
  assert.deepEqual(asked.at(-1), ['/stop', { id: 'b1', rule: 'r1' }]);
  assert.doesNotMatch(shown(), /Linear/);
  button('Stop this').onclick();
  await button('Yes, stop it').onclick();
  assert.match(shown(), /Nothing\. It asks you about every call/);
});

test('a bot with its own app lists its channels when that is opened; silent is saved at once, speaking there again asks first', async () => {
  const asked = [];
  const c = (id, name, more = {}) => ({ id, name, private: false, silent: false, ...more });
  let services = [{ service: 'slack', state: 'ok', channels: [c('C2', '<b>launch</b>'), c('G3', 'board', { private: true }), c('C9', 'old', { silent: true, mark: 'C9 as shown' })], hidden: 2, mark: 'm2', more: false, lacks: ['groups:read'] }, { service: 'discord', state: 'failed', channels: [], hidden: 1, mark: 'm1', more: false, lacks: [] }];
  let fail = false;
  const app = { id: 'b1', version: 7, name: 'Owl app', status: 'ok', permissions: { channels: true } };
  let bot = { id: 'b1', name: 'owl', job: 'x', ready: true };
  const page = await open({ state: () => { const s = stateOf('Sam'); Object.assign(s.body, { ownApps: true, bots: [bot] }); return s; }, other: (path, body) => {
    if (!path.startsWith('/api/bots/channels')) return {};
    asked.push([path.slice('/api/bots/channels'.length), body]);
    if (fail) return { status: 409, body: { error: 'no_such_channel' } };
    const one = services.find((s) => s.service === body.service);
    if (path.endsWith('/choose')) Object.assign(one.channels.find((x) => x.id === body.channel), { silent: body.choice === 'silent', only: ['owner', 'mentions'].includes(body.choice) ? body.choice : undefined });
    if (path.endsWith('/forget')) Object.assign(one, { hidden: 0, mark: undefined });
    return { body: structuredClone(one ? { ok: true, now: one } : { services }) };
  } });
  await settle();
  openSettings(page);
  assert.equal(rowOf(page, 'Where it is now'), undefined, 'nothing about channels without an app of its own');
  bot = { ...bot, slackApp: app, discordApp: { ...app } };
  await refresh(page);
  assert.deepEqual(asked, [], 'only when it is opened');
  const parts = () => page.$('bot-parts');
  const shown = () => textOf(parts());
  const drops = () => within(parts()).filter((el) => el.choices?.some(([one]) => one === 'silent')).map((el) => Object.assign(el, { isConnected: true, focus() {} }));
  rowOf(page, 'Where it is now').onclick();
  await settle();
  assert.deepEqual(asked, [['', { id: 'b1' }]]);
  assert.match(shown(), /3 channels, silent in 1[^]*#old[^]*It reads and says nothing there\.[^]*#<b>launch<\/b>[^]*may not list private channels\. Add groups:read[^]*also silent in 2 channels that aren’t on this list[^]*Discord didn’t give its channels just now[^]*silent in a channel that isn’t on this list/);
  const lets = () => within(parts()).filter((el) => el.textContent === 'Let it speak there again');
  assert.equal(lets().length, 1, 'not for the one that could not be asked');
  const board = drops()[2];
  board.value = 'silent';
  await board.onchange();
  assert.equal(page.$('ask').open, false, 'it takes something away: no question');
  assert.equal(asked.at(-1)[0], '/choose');
  assert.deepEqual(drops().map((el) => el.value), ['silent', 'silent', 'usual']);
  const count = asked.length;
  for (const [yes, sent] of [[false, 0], [true, 1]]) {
    const old = drops()[1];
    old.value = 'usual';
    const done = old.onchange();
    assert.equal(page.$('ask').open, true);
    page.$(yes ? 'ask-yes' : 'ask-no').onclick();
    await done;
    assert.equal(asked.length, count + sent);
    if (!yes) assert.equal(old.value, 'silent', 'a no leaves it as it was');
  }
  assert.deepEqual([asked.at(-1)[1].choice, asked.at(-1)[1].mark], ['usual', 'C9 as shown']);
  for (const yes of [false, true]) {
    const done = lets()[0].onclick();
    page.$(yes ? 'ask-yes' : 'ask-no').onclick();
    await done;
    assert.equal(asked.length, count + 1 + yes);
  }
  assert.deepEqual(asked.at(-1), ['/forget', { id: 'b1', service: 'slack', mark: 'm2' }]);
  assert.equal(lets().length, 0);
  fail = true;
  const last = drops().at(-1);
  last.value = 'silent';
  await last.onchange();
  assert.equal(last.value, 'usual', 'what was not saved is not shown as saved');
  assert.match(shown(), /couldn’t find that channel just now, so nothing was changed/);
  page.$('sheet-close').onclick();
  rowOf(page, 'Where it is now').onclick();
  assert.match(shown(), /Looking them up/);
  await settle();
  assert.match(shown(), /so nothing was changed/);
  assert.doesNotMatch(shown(), /Looking them up/, 'not once it failed');
});

test('a channel offers only what makes a difference there, and doing more asks first while doing less does not', async () => {
  const c = (id, more = {}) => ({ id, name: id.toLowerCase(), private: false, silent: false, mark: 'usual', ...more }); // here a mark is what was chosen
  const slack = { service: 'slack', state: 'ok', channels: [c('C1'), c('C2', { only: 'owner' }), c('C3', { silent: true })], newSilent: false, listed: 'l1', hidden: 2, less: 1, mark: 'm1', more: false, lacks: [] };
  const asked = [];
  let permissions = { channels: true };
  const page = await open({ state: () => { const s = stateOf('Sam'); Object.assign(s.body, { ownApps: true, bots: [{ id: 'b1', name: 'owl', job: 'x', ready: true, slackApp: { id: 'b1', version: 7, name: 'Owl app', status: 'ok', permissions } }] }); return s; }, other: (path, body) => {
    if (!path.startsWith('/api/bots/channels')) return {};
    if (!path.endsWith('/choose')) return { body: { services: [structuredClone(slack)] } };
    asked.push([body.channel, body.mark, body.choice]);
    Object.assign(slack.channels.find((x) => x.id === body.channel), { mark: body.choice, silent: body.choice === 'silent', only: ['owner', 'mentions'].includes(body.choice) ? body.choice : undefined });
    return { body: structuredClone({ ok: true, now: slack }) };
  } });
  await settle();
  const shown = () => textOf(page.$('bot-parts'));
  const drops = () => Object.fromEntries(within(page.$('bot-parts')).filter((el) => el.choices?.some(([one]) => one === 'silent')).map((el) => [el.ariaLabel.slice(4), Object.assign(el, { isConnected: true, focus() {} })]));
  const offered = (id) => drops()[id].choices.map(([one]) => one).join();
  const look = async () => { openSettings(page); rowOf(page, 'Where it is now').onclick(); await settle(); };
  await look();
  assert.deepEqual([offered('c1'), offered('c2')], ['usual,silent', 'usual,owner,silent'], 'what is chosen is always there');
  assert.match(shown(), /silent in 1, less for others in 1[^]*#c3[^]*#c2[^]*It answers only you there\. Its rules still work\.[^]*#c1[^]*also does less than elsewhere in 2 channels that aren’t on this list[^]*As everywhere there again/);
  permissions = { channels: true, guests: true, joins: true };
  await refresh(page);
  await look();
  assert.equal(offered('c1'), 'usual,mentions,owner,silent');
  const pick = async (id, to, yes) => {
    const el = drops()[id];
    el.value = to;
    const done = el.onchange();
    const { open: asks } = page.$('ask');
    const text = asks ? textOf(page.$('ask-text')) : '';
    if (asks) page.$(yes ? 'ask-yes' : 'ask-no').onclick();
    await done;
    return [asks, text];
  };
  for (const to of ['mentions', 'owner', 'silent']) assert.equal((await pick('c1', to))[0], false, `${to} is less than before`);
  assert.deepEqual(asked, [['C1', 'usual', 'mentions'], ['C1', 'mentions', 'owner'], ['C1', 'owner', 'silent']]);
  for (const [to, says] of [['owner', /answers you there, and nobody else[^]*rules work there again/], ['mentions', /when it’s mentioned: you, and others if[^]*doesn’t join in there unasked\. Its rules still work there/], ['usual', /what it does in its other channels/]]) {
    const was = drops().c1.value;
    const [no] = await pick('c1', to, false);
    assert.deepEqual([no, drops().c1.value], [true, was], 'a no leaves it');
    const [asks, text] = await pick('c1', to, true);
    assert.ok(asks);
    assert.match(text, says);
    assert.equal(/look back/.test(text), was === 'silent');
    assert.deepEqual(asked.at(-1), ['C1', was, to]);
  }
  for (const [newSilent, less, says] of [[true, 1, /Of those where it only does less now, it stays silent in any that count as new/], [true, 2, /again\. It stays silent in those that count as new/], [false, 1, null]]) {
    Object.assign(slack, { newSilent, less }); // of 2: the other one it is silent in by itself, and that ends
    await look();
    const ending = within(page.$('bot-parts')).find((el) => el.textContent === 'As everywhere there again').onclick();
    const text = textOf(page.$('ask-text'));
    if (says) assert.match(text, says); else assert.doesNotMatch(text, /stays silent/);
    page.$('ask-no').onclick();
    await ending;
  }
  delete slack.less; // another tab made it silent in those instead
  await pick('c1', 'mentions');
  assert.match(shown(), /#c1[^]*doesn’t join in there unasked\. Its rules still work\.[^]*also silent in 2 channels that aren’t on this list[^]*Let it speak there again/);
});

test('a rule is turned off in one channel under that channel, folded away, and nothing is shown without rules or where it is silent', async () => {
  const c = (id, more = {}) => ({ id, name: id.toLowerCase(), private: false, silent: false, mark: `m${id}`, ...more });
  const spec = (word) => ({ on: 'mention', who: 'anyone', words: [word], do: 'message' });
  const slack = { service: 'slack', state: 'ok', channels: [c('C1'), c('C2', { rulesOff: ['r1'] }), c('C3', { silent: true, rulesOff: ['r1'] })], newSilent: false, listed: 'l1', hidden: 0, more: false, lacks: [] };
  const asked = [];
  let fails = null;
  const page = await open({ state: () => { const s = stateOf('Sam'); Object.assign(s.body, { ownApps: true, bots: [{ id: 'b1', name: 'owl', job: 'x', ready: true, slackApp: { id: 'b1', version: 7, name: 'Owl app', status: 'ok', permissions: { channels: true } } }] }); return s; }, other: (path, body) => {
    if (path === '/api/triggers/list') return { body: { triggers: [{ id: 'r1', botId: 'b1', botName: 'owl', kind: 'rule', enabled: true, nextRunAt: null, spec: spec('refund'), missedAt: null, offIn: 2 }] } };
    if (!path.startsWith('/api/bots/channels')) return {};
    if (path === '/api/bots/channels') return { body: { services: [structuredClone(slack)] } };
    asked.push([path.split('/').at(-1), body]);
    if (fails) return { status: 409, body: { error: fails } };
    if (!path.endsWith('/rule')) { slack.channels[2].silent = false; return { body: structuredClone({ ok: true, now: slack }) }; }
    const at = slack.channels.find((x) => x.id === body.channel);
    at.rulesOff = body.on ? undefined : [body.rule];
    at.mark += '+';
    slack.rules[0].offIn += body.on ? -1 : 1;
    return { body: structuredClone({ ok: true, now: slack }) };
  } });
  await settle();
  const look = async () => { openSettings(page); rowOf(page, 'Where it is now').onclick(); await settle(); };
  const folds = () => within(page.$('bot-parts')).filter((el) => el.className === 'more' && /^Rules in/.test(el.children[0]?.ariaLabel ?? ''));
  await look();
  assert.equal(folds().length, 0, 'no rules, nothing more to see');
  slack.rules = [{ id: 'r1', enabled: true, spec: spec('refund'), offIn: 2 }, { id: 'r2', enabled: false, spec: spec('price'), offIn: 0 }];
  await refresh(page);
  await look();
  assert.deepEqual(folds().map((el) => [el.children[0].ariaLabel, el.children[0].textContent, el.open]), [['Rules in #c1: 2, 1 off here', '2 rules, 1 off here', false], ['Rules in #c2: 2, 2 off here', '2 rules, 2 off here', false]].sort());
  const pickIn = (i) => within(folds()[i]).filter((el) => el.choices).map((el) => Object.assign(el, { isConnected: true, focus() {} }));
  assert.deepEqual([pickIn(0).map((el) => [el.ariaLabel, el.value]), pickIn(1).map((el) => el.value)], [[['In #c1: When anyone writes to it in a channel with “refund” in it, archie messages you what they wrote', 'on']], ['off']]);
  assert.match(textOf(folds()[0]), /Off everywhere\. You turn it on under Rules\.[^]*A reminder it has set, or a message it has passed on, still goes ahead/);
  Object.assign(folds()[0], { open: true }).ontoggle();
  const [pick] = pickIn(0);
  pick.value = 'off';
  await pick.onchange();
  assert.equal(page.$('ask').open, false);
  assert.deepEqual(asked.splice(0), [['rule', { id: 'b1', service: 'slack', channel: 'C1', rule: 'r1', on: false, mark: 'mC1' }]]);
  assert.deepEqual([folds().map((el) => el.open), pickIn(0)[0].value], [[true, false], 'off'], 'it stays open');
  assert.match(textOf(page.$('bot-parts')), /Off in 3 channels, as you chose under Channels/, 'the Rules window too');
  fails = 'rule_gone';
  const [back] = pickIn(1);
  back.value = 'on';
  await back.onchange();
  assert.deepEqual([asked.splice(0)[0][1].on, back.value], [true, 'off'], 'as it was');
  assert.match(textOf(page.$('bot-parts')), /changed or deleted in the meantime, so nothing was saved/);
  fails = null;
  const speak = within(page.$('bot-parts')).find((el) => el.ariaLabel === 'In #c3');
  Object.assign(speak, { isConnected: true, focus() {}, value: 'usual' });
  const done = speak.onchange();
  assert.match(textOf(page.$('ask-text')), /Its rules work there again, except those you turned off there\./);
  page.$('ask-yes').onclick();
  await done;
  assert.equal(folds().length, 3);
});

test('silent in new channels: chosen for the list as shown, asks only before it may speak there again', async () => {
  const slack = { service: 'slack', state: 'ok', channels: Array.from({ length: 60 }, (_, i) => ({ id: `C${i}`, name: `room-${i}`, private: false, silent: i < 2 })), newSilent: false, listed: 'l1', hidden: 0, more: false, lacks: [] };
  const asked = [];
  let fail = false;
  const app = { id: 'b1', version: 7, name: 'Owl app', status: 'ok', permissions: { channels: true } };
  const page = await open({ state: () => { const s = stateOf('Sam'); Object.assign(s.body, { ownApps: true, bots: [{ id: 'b1', name: 'owl', job: 'x', ready: true, slackApp: app, discordApp: { ...app } }] }); return s; }, other: (path, body) => {
    if (!path.startsWith('/api/bots/channels')) return {};
    asked.push([path.slice('/api/bots/channels'.length), body]);
    if (fail) return { status: 409, body: { error: 'channels_changed' } };
    if (path.endsWith('/new')) Object.assign(slack, { newSilent: body.silent, listed: body.silent ? 'l2' : 'l3' });
    if (path.endsWith('/new')) return { body: structuredClone({ ok: true, now: slack, ...(body.silent ? { planned: { count: 1, more: false, mark: 'p1' } } : {}) }) };
    return { body: { services: [structuredClone(slack), { service: 'discord', state: 'failed', channels: [], newSilent: true, hidden: 0, more: false, lacks: [] }] } };
  } });
  await settle();
  openSettings(page);
  const shown = () => textOf(page.$('bot-parts'));
  const picks = () => within(page.$('bot-parts')).filter((el) => el.choices?.some(([one]) => one === 'quiet')).map((el) => Object.assign(el, { isConnected: true, focus() {} }));
  rowOf(page, 'Where it is now').onclick();
  await settle();
  assert.equal(picks().length, 1, 'not for a service that did not answer');
  assert.match(shown(), /10 more\. Type part of a name/);
  assert.match(picks()[0].choices.find(([value]) => value === 'quiet')[2], /^The 60 channels found here stay as they are\. In any other it’s silent/, 'those only a search shows too');
  assert.match(shown(), /When it’s added to a new channel[^]*It’s silent in new channels\./);
  const choose = (value) => { const [pick] = picks(); pick.value = value; return [pick, pick.onchange()]; };
  const [, on] = choose('quiet');
  await settle();
  assert.match(textOf(page.$('ask-text')), /1 message it planned in Slack[^]*One due within a minute goes out anyway/);
  page.$('ask-no').onclick();
  await on;
  assert.deepEqual(asked.at(-1), ['/new', { id: 'b1', service: 'slack', silent: true, listed: 'l1' }]);
  assert.match(shown(), /Silent in any channel not found here, until you let it speak there/);
  const count = asked.length;
  const [kept, no] = choose('speak');
  assert.match(textOf(page.$('ask-text')), /any it’s in already that archie didn’t find here[^]*The 60 channels found here stay as they are: 2 of them silent\./);
  page.$('ask-no').onclick();
  await no;
  assert.deepEqual([kept.value, asked.length], ['quiet', count]);
  fail = true;
  const [same, bad] = choose('speak');
  page.$('ask-yes').onclick();
  await bad;
  assert.equal(same.value, 'quiet', 'not saved, not shown as saved');
  fail = false;
  const [, off] = choose('speak');
  page.$('ask-yes').onclick();
  await off;
  assert.deepEqual(asked.at(-1)[1], { id: 'b1', service: 'slack', silent: false, listed: 'l2' }, 'with the mark the change before gave');
  assert.equal(picks()[0].value, 'speak');
});

test('what is searched for while a channel is being saved waits too, and a question sends the mark it was asked with', async () => {
  const slack = { service: 'slack', state: 'ok', channels: Array.from({ length: 20 }, (_, i) => ({ id: `C${i}`, name: `room-${i}`, private: false, silent: false })), newSilent: false, listed: 'l1', hidden: 1, mark: 'm1', more: false, lacks: [] };
  const asked = [];
  let answer = null;
  const page = await open({ state: () => { const s = stateOf('Sam'); Object.assign(s.body, { ownApps: true, bots: [{ id: 'b1', name: 'owl', job: 'x', ready: true, slackApp: { id: 'b1', version: 7, name: 'Owl app', status: 'ok', permissions: { channels: true } } }] }); return s; }, other: (path, body) => {
    if (!path.startsWith('/api/bots/channels')) return {};
    asked.push([path.slice('/api/bots/channels'.length), body]);
    if (path.endsWith('/channels')) return { body: { services: [slack] } };
    return new Promise((resolve) => { answer = resolve; });
  } });
  await settle();
  openSettings(page);
  rowOf(page, 'Where it is now').onclick();
  await settle();
  const parts = page.$('bot-parts');
  const rooms = (from = parts) => within(from).filter((el) => el.choices?.some(([one]) => one === 'silent'));
  const box = within(parts).find((el) => within(el).includes(rooms()[0]) && el.className === 'bot-memory');
  const list = within(box).find((el) => el.className === 'channel-list');
  for (const el of [box, list]) el.querySelectorAll = () => rooms(el);
  const [first] = rooms();
  Object.assign(first, { isConnected: true, focus() {}, value: 'silent' });
  const saving = first.onchange();
  const find = within(box).find((el) => el.id === 'channel-find');
  find.value = 'room-1';
  find.oninput();
  assert.ok(rooms().length > 1 && rooms().every((el) => el.disabled), 'no second one while the first is on its way');
  answer({ status: 409, body: { error: 'no_such_channel' } });
  await saving;
  assert.ok(rooms().every((el) => !el.disabled), 'usable again, also when it failed');
  find.value = '';
  find.oninput();
  const letting = within(parts).find((el) => el.textContent === 'Let it speak there again').onclick();
  slack.mark = 'm2';
  page.$('ask-yes').onclick();
  await settle();
  assert.deepEqual(asked.at(-1), ['/forget', { id: 'b1', service: 'slack', mark: 'm1' }]);
  answer({ body: { ok: true, now: { ...slack, hidden: 0, mark: undefined } } });
  await letting;
  const now = within(box).find((el) => el.className === 'channel-list');
  assert.ok(rooms(now).every((el) => !el.disabled));
  const [again] = rooms(now);
  Object.assign(again, { isConnected: true, focus() {}, value: 'silent' });
  const drawn = [];
  page.document.activeElement = page.document.body;
  const { createElement } = page.document;
  page.document.createElement = (tag) => { const el = createElement(tag); el.querySelectorAll = () => rooms(el); el.focus = () => { drawn.push([el.ariaLabel, !!el.disabled]); }; return el; };
  const done = again.onchange();
  await settle();
  answer({ body: { ok: true, now: { ...slack, channels: slack.channels.map((c) => ({ ...c, silent: c.id === 'C0' })), hidden: 0, mark: undefined } } });
  await done;
  assert.deepEqual(drawn.at(-1), ['In #room-0', false], 'the focus goes to a choice that can have it');
});

test('making a bot silent asks at once about what it planned in Slack for there, and says so for as long as there is any', async () => {
  const asked = [];
  let silent = false;
  let planned = { count: 2, more: false, mark: 'p2' };
  const app = { id: 'b1', version: 7, name: 'Owl app', status: 'ok', permissions: { channels: true } };
  const page = await open({ state: () => { const s = stateOf('Sam'); Object.assign(s.body, { ownApps: true, bots: [{ id: 'b1', name: 'owl', job: 'x', ready: true, slackApp: app }] }); return s; }, other: (path, body) => {
    if (!path.startsWith('/api/bots/channels')) return {};
    asked.push([path.slice('/api/bots/channels'.length), body]);
    if (path.endsWith('/choose')) { silent = body.choice === 'silent'; return { body: { ok: true, ...(silent && planned ? { planned } : {}) } }; }
    if (path.endsWith('/unplan')) { planned = body.mark === 'p2' ? { count: 1, more: false, mark: 'p1' } : undefined; return { body: { ok: true, ...(planned ? { cancelled: 1, of: 2, planned } : { cancelled: 0, of: 1 }) } }; }
    return { body: { services: [{ service: 'slack', state: 'ok', channels: [{ id: 'C2', name: 'launch', private: false, silent, mark: 'mC2' }], hidden: 0, more: false, lacks: [], ...(silent && planned ? { planned } : {}) }] } };
  } });
  await settle();
  openSettings(page);
  const parts = () => page.$('bot-parts');
  const shown = () => textOf(parts());
  const cancel = () => within(parts()).find((el) => el.textContent === 'Cancel what it planned');
  rowOf(page, 'Where it is now').onclick();
  await settle();
  assert.equal(cancel(), undefined);
  const pick = within(parts()).filter((el) => el.choices?.some(([one]) => one === 'silent')).map((el) => Object.assign(el, { isConnected: true, focus() {} }))[0];
  pick.value = 'silent';
  const done = pick.onchange();
  await settle();
  assert.equal(page.$('ask').open, true);
  assert.match(textOf(page.$('ask-text')), /2 messages it planned in Slack will still be sent/);
  page.$('ask-no').onclick();
  await done;
  assert.deepEqual(asked.map(([path]) => path), ['', '/choose'], 'a no cancels nothing');
  assert.match(shown(), /2 messages it planned in Slack will still be sent where it’s silent/);
  for (const mark of ['p2', 'p1']) {
    const going = cancel().onclick();
    page.$('ask-yes').onclick();
    await going;
    assert.deepEqual(asked.at(-1), ['/unplan', { id: 'b1', mark }]);
    if (mark === 'p2') assert.match(shown(), /1 message it planned/);
    assert.match(textOf(page.$('saved')), mark === 'p2' ? /1 of 2 cancelled\. Slack may have sent the rest already/ : /It wasn’t cancelled\. Slack may have sent it already/, 'an empty list is no yes from Slack');
  }
  assert.equal(cancel(), undefined);
  planned = { count: 0, more: true };
  rowOf(page, 'Where it is now').onclick();
  await settle();
  assert.match(shown(), /more messages planned in Slack than archie could look through/);
  assert.equal(cancel(), undefined);
  const speak = within(parts()).filter((el) => el.choices?.some(([one]) => one === 'silent')).map((el) => Object.assign(el, { isConnected: true, focus() {} }))[0];
  speak.value = 'usual';
  const ends = speak.onchange();
  page.$('ask-yes').onclick();
  await ends;
  assert.deepEqual(asked.at(-1), ['/choose', { id: 'b1', service: 'slack', channel: 'C2', choice: 'usual', mark: 'mC2' }]);
  assert.doesNotMatch(shown(), /planned in Slack/, 'silent nowhere any more: nothing to say');
});

test('reminders for others: a switch, and while it is on the list of what is waiting, cancelled after a second press', async () => {
  const bot = { id: 'b1', name: 'owl', job: 'x', ready: true, guestTools: ['web_search'], guestReminders: false, discordApp: { id: 'b1', version: 7, name: 'Owl app', status: 'ok', permissions: { guests: true } } };
  const asked = [];
  let list = [{ id: 'r1', guest: '42', words: 'Send <b>it</b>', due: '2027-03-01T09:00:00Z', surface: 'discord', workspaceId: '', channelId: 'c1' }, { id: 'r2', guest: 'U7', words: 'tea', due: '2027-03-02T09:00:00Z', surface: 'slack', workspaceId: 'T1', channelId: 'C/9' }];
  let fail = true;
  const page = await open({ state: () => { const s = stateOf('Sam'); Object.assign(s.body, { ownApps: true, bots: [structuredClone(bot)] }); return s; }, other: (path, body) => {
    if (!path.startsWith('/api/bots/guest-reminders')) return {};
    asked.push([path.slice('/api/bots/guest-reminders'.length), body]);
    if (path.endsWith('/cancel')) { if (fail) return { status: 500, body: { error: 'failed' } }; list = list.filter((r) => r.id !== body.reminder); }
    if ('on' in body) { bot.guestReminders = body.on; return { body: { ok: true } }; }
    return { body: { reminders: list } };
  } });
  await settle();
  openSettings(page);
  const all = (el) => (typeof el === 'string' ? [] : [el, ...el.children.flatMap(all)]);
  const button = (text) => all(page.$('bot-parts')).find((el) => el.textContent === text || el.ariaLabel?.endsWith(text));
  const shown = () => textOf(page.$('bot-parts'));
  page.$('bot-parts').querySelectorAll = (which) => all(page.$('bot-parts')).filter((el) => `.${el.className}` === which);
  assert.match(shown(), /can’t remind others of anything[^]*Turning this off deletes the reminders that are waiting/);
  assert.equal(button('See what’s waiting'), undefined);
  await button('Let others ask for reminders').onclick();
  await settle();
  assert.match(textOf(page.$('part-list')), /Web search, Reminders/);
  assert.equal(asked.length, 1, 'the list only when asked');
  await button('See what’s waiting').onclick();
  assert.match(shown(), /2027[^]*For Discord user 42[^]*Send <b>it<\/b>[^]*For Slack user U7[^]*tea/);
  assert.deepEqual(all(page.$('bot-parts')).filter((el) => /^Open the(ir profile| channel)$/.test(el.textContent)).map((el) => el.href), ['https://discord.com/users/42', 'https://app.slack.com/client/T1/C%2F9']);
  all(page.$('bot-parts')).find((el) => /^Cancel this: .*, Send <b>it/.test(el.ariaLabel)).onclick();
  assert.equal(asked.length, 2, 'nothing yet');
  await button('Yes, cancel it').onclick();
  assert.match(shown(), /Send <b>it[^]*Something went wrong/);
  fail = false;
  await button('Yes, cancel it').onclick();
  assert.doesNotMatch(shown(), /Send <b>it/);
  assert.match(shown(), /tea/);
  page.show(false);
  assert.doesNotMatch(shown(), /tea/, 'out of sight, somebody else may sign in');
  page.show(true);
  await settle();
  const stop = button('Stop reminding others');
  stop.onclick();
  assert.match(shown(), /This deletes every reminder that is waiting, for good/);
  button('Keep it on').onclick();
  assert.equal(stop.hidden, false);
  assert.equal(asked.length, 4, 'one press deletes nothing');
  stop.onclick();
  await button('Yes, stop and delete them').onclick();
  assert.deepEqual(asked, [['', { id: 'b1', on: true }], ['/list', { id: 'b1' }], ['/cancel', { id: 'b1', reminder: 'r1' }], ['/cancel', { id: 'b1', reminder: 'r1' }], ['', { id: 'b1', on: false }]]);
});

test('using Linear for others has a switch of its own, offered only where it can work, and says the owner is asked each time', async () => {
  const bot = { id: 'b1', name: 'owl', job: 'x', ready: true, guestTools: [], discordApp: { id: 'b1', version: 7, name: 'Owl app', status: 'ok', permissions: { guests: true } } };
  const state = () => { const s = stateOf('Sam'); Object.assign(s.body, { ownApps: true, bots: [structuredClone(bot)] }); return s; };
  const asked = [];
  const open1 = async () => {
    const page = await open({ state, other: (path, body) => { if (path === '/api/bots/guest-tool') { asked.push(body); bot.guestTools = body.on ? [body.tool] : []; } return {}; } });
    await settle();
    openSettings(page);
    return page;
  };
  const all = (el) => (typeof el === 'string' ? [] : [el, ...el.children.flatMap(all)]);
  const button = (page, text) => all(page.$('bot-parts')).find((el) => el.textContent === text);
  const without = await open1();
  assert.equal(button(without, 'Let it use Linear for others'), undefined);
  assert.doesNotMatch(textOf(without.$('bot-parts')), /Linear/);
  bot.guestToolsConnected = ['linear'];
  const page = await open1();
  assert.match(textOf(page.$('bot-parts')), /nothing happens unless you press Allow[^]*everybody in that channel can read it/);
  await button(page, 'Let it use Linear for others').onclick();
  await settle();
  assert.match(textOf(page.$('bot-parts')), /You have 4 minutes to answer/);
  delete bot.guestToolsConnected;
  const later = await open1();
  await button(later, 'Stop using Linear for others').onclick();
  assert.deepEqual(asked, [true, false].map((on) => ({ id: 'b1', tool: 'linear', on })), 'it can be turned off when Linear is gone');
});

test('a bot joins in on its own only after its owner said yes to what it reads and costs', async () => {
  const app = { id: 'b1', version: 7, name: 'Owl app', status: 'ok', public: true };
  const state = () => { const s = stateOf('Sam'); Object.assign(s.body, { ownApps: true, bots: [{ id: 'b1', name: 'owl', job: 'x', ready: true, discordApp: { ...app } }] }); return s; };
  const asked = [];
  const page = await open({ state, other: (path, body) => { if (path === '/api/bots/discord-app/permission') { asked.push(body); app.permissions = { [body.permission]: body.on }; } return {}; } });
  await settle();
  openSettings(page);
  assert.equal(choiceOf(page, 'joins-discord').value, 'never');
  await choose(page, 'joins-discord', 'normal', true);
  assert.match(textOf(page.$('ask-text')), /would read the last 20 messages[^]*use your Claude plan each time[^]*Message Content Intent/);
  assert.match(choiceOf(page, 'joins-discord').choices.find(([value]) => value === 'normal')[2], /60 a day/);
  assert.equal(choiceOf(page, 'joins-discord').value, 'normal');
  assert.equal(choiceOf(page, 'talk-discord').value, 'channels', 'the other choice is as it was');
  await choose(page, 'joins-discord', 'never');
  assert.deepEqual(asked, [true, false].map((on) => ({ id: 'b1', version: 7, permission: 'joins', on })));
});

test('what the keyboard moves to stops below the message, however long that is', async () => {
  const page = await open({ state: () => stateOf('Sam') });
  await settle();
  for (const height of [62, 240, 0]) {
    page.$('notice').offsetHeight = height;
    page.$('notice').resized();
    assert.equal(page.document.documentElement.style.scrollPaddingTop, `${height + 24}px`);
  }
  let moved = 0;
  const button = page.document.activeElement;
  Object.assign(button, { closest: () => ({}), scrollIntoView: () => { moved++; } });
  page.$('notice').getBoundingClientRect = () => ({ top: 12, bottom: 74, height: 62 });
  for (const [top, times] of [[17, 1], [300, 1], [-500, 1]]) { // under the message, below it, scrolled away
    button.getBoundingClientRect = () => ({ top, bottom: top + 44, height: 44 });
    page.$('notice').resized();
    assert.equal(moved, times, `button at ${top}`);
  }
});

test('a part of a bot’s settings opens in a window over its page, and closing it leads back to its row', async () => {
  let bots = ['owl'];
  const page = await open({ state: () => { const s = stateOf('Sam'); s.body.bots = bots.map((name) => ({ id: name, name, job: 'x', ready: true, discordApp: { id: name, version: 1, name, status: 'ok', permissions: { guests: bots.length < 2 } } })); return s; } });
  await settle();
  openSettings(page);
  const sheet = page.$('sheet');
  const isOpen = () => { assert.equal(sheet.open, page.$('settings-body').dataset.open === 'yes'); return sheet.open; };
  const part = (name) => rowOf(page, name);
  assert.equal(isOpen(), false);
  let read = 0;
  page.$('sheet-title').focus = () => { read++; };
  part('What it remembers').onclick();
  assert.deepEqual([isOpen(), read > 0], [true, true], 'its heading is read out');
  assert.equal(page.$('sheet-room').children.includes(page.$('notice')) && page.$('sheet-room').children.includes(page.$('doing')), true, 'what goes wrong is said inside it: the page behind is out of reach');
  let back = 0;
  part('What it remembers').focus = () => { back++; };
  page.$('sheet-close').onclick();
  assert.deepEqual([isOpen(), back], [false, 1], 'and the row is where it was');

  const press = (from, to) => { sheet.onpointerdown({ target: from }); sheet.onclick({ target: to }); };
  const kept = { target: sheet, preventDefault() { this.stopped = true; } };
  for (const [close, how] of [[() => sheet.oncancel(kept), 'Escape'], [() => press(sheet, sheet), 'a press beside it'], [() => { sheet.close(); sheet.onclose(); }, 'the browser itself']]) {
    part('Activity').onclick();
    assert.equal(isOpen(), true);
    close();
    assert.equal(isOpen(), false, how);
  }
  assert.equal(kept.stopped, true, 'the page closes it, so that history follows');
  part('Activity').onclick();
  press({}, sheet);
  press(sheet, {});
  sheet.oncancel({ target: {}, preventDefault() {} });
  assert.equal(isOpen(), true, 'not for a press that began or ended inside, or a file field left without a choice');
  page.$('sheet-close').onclick();

  part('What others can use').onclick();
  await refresh(page);
  assert.equal(isOpen(), true, 'drawing it again leaves it open');
  bots = ['owl', 'cat'];
  await refresh(page);
  assert.equal(isOpen(), false, 'the part that was open is gone, and its window with it');
  part('Activity').onclick();
  openSettings(page);
  assert.equal(isOpen(), false, 'opening a bot starts at its page');
});

test('what goes wrong in the window of a part is said in it, and what was typed is still there after closing it', async () => {
  const page = await open({ state: () => { const s = stateOf('Sam'); s.body.bots = [{ id: 'b1', name: 'owl', job: 'x', ready: true }]; return s; }, other: (path) => (path === '/api/bots/persona' ? { status: 500, body: { error: 'failed' } } : {}) });
  await settle();
  openSettings(page);
  rowOf(page, 'Look and personality').onclick();
  const field = () => within(page.$('bot-parts')).find((el) => el.ariaLabel === 'Personality' && el.maxLength);
  field().value = 'half a thought';
  within(page.$('bot-parts')).find((el) => el.type === 'file').files = [];
  await within(page.$('bot-parts')).find((el) => el.onsubmit).onsubmit({ preventDefault() {} });
  assert.deepEqual([page.$('sheet').open, page.$('notice').hidden, page.$('sheet-room').children.includes(page.$('notice'))], [true, false, true]);
  page.$('sheet-close').onclick();
  assert.equal(page.$('sheet').open, false);
  rowOf(page, 'Look and personality').onclick();
  assert.equal(field().value, 'half a thought');
});

test('closing a window that led to another one goes back to the page both belong to, and one opened from another page leaves no window behind', async () => {
  const page = await open({ state: () => { const s = stateOf('Sam'); s.body.bots = [{ id: 'b1', name: 'owl', job: 'x', ready: true, slackApp: { id: 'a', version: 1, name: 'O', status: 'token_refused', permissions: { channels: true, guests: true } }, discordApp: { id: 'd', version: 1, name: 'O', status: 'ok', permissions: { guests: true } } }]; return s; } });
  await settle();
  page.document.querySelectorAll = (q) => (q === 'main > section' ? ['home', 'settings', 'account'].map((id) => Object.assign(page.$(id), { id })) : []);
  openSettings(page);
  const list = page.at();
  rowOf(page, 'Everything in one list').onclick();
  within(page.$('bot-parts')).find((el) => el.ariaLabel === 'Change: Get reminders from it').onclick();
  assert.deepEqual([page.at(), page.$('sheet-title').textContent], [list + 2, 'What others can use']);
  page.walk(-1);
  assert.deepEqual([page.$('sheet').open, page.$('sheet-title').textContent], [true, 'Everything in one list'], 'Back leads to the list it came from');
  page.walk(1);
  page.later = true;
  page.$('sheet-close').onclick();
  page.$('sheet-close').onclick();
  page.later();
  assert.deepEqual([page.at(), page.$('sheet').open], [list, false], 'once, also when it is pressed twice');

  const reached = [];
  for (const name of ['Everything in one list', 'What others can use', 'Its own Slack app']) rowOf(page, name).focus = () => { reached.push(name); };
  rowOf(page, 'Its own Slack app').onclick();
  page.walk(-1);
  assert.deepEqual(reached, ['Its own Slack app'], 'the browser’s Back leads the keyboard to the row that was pressed');
  for (const close of [() => page.$('sheet-close').onclick(), () => { page.walk(-1); page.walk(-1); }]) {
    rowOf(page, 'Everything in one list').onclick();
    within(page.$('bot-parts')).find((el) => el.ariaLabel === 'Change: Get reminders from it').onclick();
    close();
    assert.equal(reached.pop(), 'Everything in one list', 'also when that window led to another');
  }

  page.$('to-account').onclick();
  const home = page.at();
  page.$('account-bots').children[0].children[0].onclick();
  assert.deepEqual([page.at(), page.$('sheet').open], [home + 1, true]);
  page.$('sheet-close').onclick();
  assert.deepEqual([page.at(), page.$('sheet').open, page.$('settings').hidden], [home + 1, false, false]);
  page.walk(-1);
  assert.equal(page.$('account').hidden, false, 'not to a window that was closed');
});

test('Back leads through the places the person was, a part of a bot’s settings too, and Forward to where they were', async () => {
  let bots = ['owl', 'cat'];
  const page = await open({ state: () => { const s = stateOf('Sam'); s.body.bots = bots.map((name) => ({ id: { owl: 'b1', cat: 'b2' }[name], name, job: 'secret job', ready: true })); return s; } });
  await settle();
  page.document.querySelectorAll = (q) => (q === 'main > section' ? ['home', 'tools', 'account', 'settings', 'delete', 'step-bot'].map((id) => { const el = page.$(id); el.id = id; return el; }) : []);
  const now = () => ['home', 'tools', 'account', 'settings', 'delete'].find((id) => !page.$(id).hidden);
  assert.equal(page.been.length, 1, 'opening the page adds nothing');
  await refresh(page);
  assert.equal(page.been.length, 1, 'nor does looking again');

  openSettings(page);
  const part = (name) => rowOf(page, name);
  part('What it remembers').onclick();
  page.$('to-account').onclick();
  assert.equal(page.$('sheet').open, false, 'the window goes with the page it was over');
  assert.equal(page.been.length, 4);
  assert.doesNotMatch(JSON.stringify(page.been), /owl|secret|Sam/, 'no names or texts are kept there');
  assert.equal(new Set(page.been.map(({ url }) => url)).size, 1, 'the address stays as it is');

  const isOpen = () => page.$('settings-body').dataset.open === 'yes';
  page.walk(-1);
  assert.deepEqual([now(), isOpen(), page.$('sheet').open, page.$('sheet-title').textContent], ['settings', true, true, 'What it remembers']);
  page.walk(-1);
  assert.equal(page.$('sheet').open, false);
  assert.deepEqual([now(), isOpen()], ['settings', false], 'the list of parts');
  page.walk(-1);
  assert.equal(now(), 'home');
  page.walk(2);
  assert.deepEqual([now(), isOpen()], ['settings', true], 'Forward');
  assert.equal(page.been.length, 4, 'going back and forth adds nothing');

  bots = ['cat'];
  await refresh(page);
  page.walk(-1);
  assert.equal(now(), 'home', 'a bot that is gone has no settings to go back to');
});

test('Back while something is being done goes nowhere, and leads on as before when that is over', async () => {
  let done;
  const bot = { id: 'b1', name: 'owl', job: 'x', ready: true };
  const page = await open({ state: () => { const s = stateOf('Sam'); s.body.bots = [structuredClone(bot)]; return s; }, change: () => new Promise((r) => { done = () => r({}); }), tools: () => ({ body: { open: true, tools: [{ name: 'notion', url: 'https://x.test', auth: 'key', state: 'ready', bots: [] }] } }) });
  await settle();
  page.document.querySelectorAll = (q) => (q === 'main > section' ? ['home', 'tools'].map((id) => Object.assign(page.$(id), { id })) : []);
  const now = () => ['home', 'tools'].find((id) => !page.$(id).hidden);
  page.$('to-tools').onclick();
  openTool(page, 'notion');
  const before = structuredClone(page.been);
  within(page.$('tool-parts')).find((el) => el.textContent === 'Yes, disconnect it').onclick();
  page.walk(-1);
  assert.deepEqual([now(), page.at(), page.been], ['tools', 2, before], 'nothing moved and no entry was lost');
  done();
  await settle();
  page.walk(-2);
  assert.deepEqual([now(), page.at()], ['home', 0]);
  page.walk(1);
  assert.deepEqual([now(), page.at(), page.$('sheet').open], ['tools', 1, false]);
  assert.deepEqual(page.been, before);
});

test('closing a part goes back to the bot’s page, so Back after it leaves the settings', async () => {
  const page = await open({ state: () => { const s = stateOf('Sam'); s.body.bots = [{ id: 'b1', name: 'owl', job: 'x', ready: true }]; return s; } });
  await settle();
  page.document.querySelectorAll = (q) => (q === 'main > section' ? ['home', 'settings'].map((id) => Object.assign(page.$(id), { id })) : []);
  openSettings(page);
  const list = page.at();
  const memory = rowOf(page, 'What it remembers');
  memory.onclick();
  assert.deepEqual([page.at(), page.$('settings-body').dataset.open], [list + 1, 'yes']);
  page.$('sheet-close').onclick();
  assert.deepEqual([page.at(), page.$('settings-body').dataset.open], [list, undefined]);
  page.walk(-1);
  assert.equal(page.$('settings').hidden, true);
});

test('Back and Forward to the form for a bot find the bot it was for', async () => {
  const bots = [{ id: 'b1', name: 'owl', job: 'sing', ready: false }, { id: 'b2', name: 'cat', job: 'x', ready: true }];
  const page = await open({ state: () => { const s = stateOf('Sam'); s.body.bots = structuredClone(bots); return s; } });
  await settle();
  const press = (text) => within(page.$('bots')).find((el) => el.textContent === text).onclick();
  const form = () => [page.$('bot-title').textContent, page.$('bot-name').value];
  openCard(page);
  page.$('bot-job').value = 'sing louder';
  page.walk(-1);
  page.walk(1);
  assert.deepEqual([...form(), page.$('bot-job').value], ['Finish owl', 'owl', 'sing louder'], 'with what was typed');
  page.walk(-1);
  press('Make another bot');
  page.walk(-1);
  page.walk(1);
  assert.equal(form()[0], 'Make another bot');
  assert.notEqual(form()[1], 'owl');
});

test('Back changes nothing once the person has signed out', async () => {
  const answers = { state: () => stateOf('Sam') };
  const page = await open(answers);
  openSettings(page);
  answers.state = () => signedOut;
  await refresh(page);
  page.walk(-1);
  assert.doesNotMatch(page.shown(), /Sam/);
});

test('a bot’s look and personality are picked from ready-made ones or written, and only what changed is sent', async () => {
  const bot = { id: 'b1', name: 'owl', job: 'x', ready: true, greeting: 'Ahoy, I am the owl.' };
  const state = () => { const s = stateOf('Sam'); s.body.bots = [structuredClone(bot)]; return s; };
  const asked = [];
  const page = await open({ state, other: (path, body) => { if (path.startsWith('/api/bots/')) asked.push([path, body]); return {}; } });
  await settle();
  openSettings(page);
  asked.length = 0;
  const all = () => within(page.$('bot-parts'));
  const form = () => all().find((el) => el.onsubmit);
  const save = async () => { await form().onsubmit({ preventDefault() {} }); await settle(); };
  const field = (name) => { const [pick, input] = all().find((el) => el.textContent === name && el.children.length === 2).children; return { pick, input }; };
  const choose = (name, title) => { const { pick, input } = field(name); pick.value = pick.choices.find(([, text]) => text === title)[0]; pick.onchange(); return input; };
  all().find((el) => el.type === 'file').files = [];
  assert.equal(field('Greeting').input.value, 'Ahoy, I am the owl.');
  assert.equal(field('Greeting').input.hidden, false, 'its own greeting is there to change');
  assert.equal(field('Personality').input.hidden, true);
  const greeting = choose('Greeting', 'No set greeting');
  assert.deepEqual([greeting.value, greeting.hidden], ['', true]);
  assert.equal(choose('Greeting', 'Write my own').value, 'Ahoy, I am the owl.', 'what somebody wrote comes back');
  const { value: dry } = choose('Personality', 'Dry wit');
  assert.ok(dry.length > 20);
  await save();
  assert.deepEqual(asked, [['/api/bots/persona', { bot: 'owl', personality: dry }]]);

  asked.length = 0;
  all().find((el) => el.type === 'file').files = [];
  const tiles = () => all().filter((el) => el.type === 'radio' && !el.name.endsWith('-behind'));
  const shade = (value) => all().find((el) => el.type === 'radio' && el.name.endsWith('-behind') && el.value === value);
  assert.deepEqual(tiles().map((el) => [el.ariaLabel, el.checked]), [['Cat', false], ['Mug', false]], 'none is picked until somebody does');
  tiles()[1].checked = true;
  tiles()[1].onchange();
  assert.equal(shade('sun').checked, true, 'the colour the bot has');
  shade('sun').checked = false; // as a browser does for the others of a row
  shade('sky').checked = true;
  shade('sky').onchange();
  await save();
  assert.deepEqual(asked, [['/api/bots/avatar', { bot: 'owl', figure: 'mug', background: 'sky' }]]);

  all().find((el) => el.type === 'file').files = [];
  all().find((el) => el.textContent === 'Name shown on its messages').children[0].value = ' Hoot ';
  await save();
  assert.match(textOf(page.$('saved')).trim(), /^Saved\. Hoot uses it from its next message\./, 'the name it has now');
  assert.equal(page.$('notice').hidden, true);
});

test('what is changed in words in About, and what others may use, says Saved with Undo where that is safe', async () => {
  const bot = { id: 'b1', name: 'owl', displayName: 'Owl', personality: 'Dry.', greeting: null, job: 'Watch.', instructions: null, ready: true, guestTools: [], discordApp: { id: 'a1', version: 1, status: 'ok', permissions: { guests: true } } };
  const asked = [];
  let fails = false;
  let after = null;
  const page = await open({
    state: () => { const s = stateOf('Sam'); s.body.bots = [structuredClone(bot)]; return s; },
    other: (path, body) => {
      if (!/persona|guest-tool$/.test(path)) return {};
      asked.push(body);
      if (fails) return { status: 500, body: { error: 'failed' } };
      if (path.endsWith('persona')) {
        const { was, ...changes } = body;
        delete changes.bot;
        delete changes.id;
        if (was && Object.keys(changes).some((field) => bot[field] !== was[field])) return { status: 409, body: { error: 'changed_since' } };
        Object.assign(bot, changes);
        after?.();
      } else bot.guestTools = body.on ? [body.tool] : [];
      return {};
    },
  });
  await settle();
  openSettings(page);
  const all = () => within(page.$('bot-parts'));
  const said = () => textOf(page.$('saved')).trim();
  const write = async (label, value) => {
    const field = all().find((el) => el.textContent === label && el.children.some((kid) => 'value' in kid && kid.maxLength)).children.at(-1);
    for (const el of all()) if (el.type === 'file') el.files = [];
    field.value = value;
    await all().find((el) => el.onsubmit).onsubmit({ preventDefault() {} });
    await settle();
  };
  rowOf(page, 'Look and personality').onclick();
  await write('Personality', 'Salty.');
  assert.match(said(), /^Saved\. Owl uses it from its next message/);
  assert.deepEqual([page.$('sheet').open, page.$('sheet').children.includes(page.$('saved'))], [true, true], 'with a window open, everything behind it is out of reach');
  await undoOf(page).onclick();
  await settle();
  assert.deepEqual([asked.splice(0), bot.personality, undoOf(page)], [[{ bot: 'owl', personality: 'Salty.' }, { id: 'b1', personality: 'Dry.', was: { personality: 'Salty.' } }], 'Dry.', undefined]);
  assert.match(said(), /^Put back/);
  // Changed elsewhere since: Undo would take that away.
  await write('Greeting', 'Hoo.');
  bot.greeting = 'Hello.';
  await undoOf(page).onclick(); // the page hasn’t heard of it yet
  await settle();
  assert.deepEqual([asked.splice(0).at(-1), bot.greeting], [{ id: 'b1', greeting: '', was: { greeting: 'Hoo.' } }, 'Hello.']);
  assert.match(said(), /Nothing was put back/);
  // The same when it changed before the page first saw what it had saved.
  after = () => { bot.personality = 'Theirs.'; after = null; };
  await write('Personality', 'Mine.');
  await undoOf(page).onclick();
  await settle();
  assert.deepEqual([asked.splice(0).at(-1).was, bot.personality], [{ personality: 'Mine.' }, 'Theirs.']);
  await write('Personality', '猫'.repeat(4000));
  await write('Personality', '犬'.repeat(4000));
  assert.ok(undoOf(page), 'one long text twice still fits in a request');
  asked.length = 0;
  // A bot that had no name for its messages has none again.
  bot.displayName = null;
  await refresh(page);
  await write('Name shown on its messages', 'Hoot');
  await undoOf(page).onclick();
  await settle();
  assert.deepEqual([asked.splice(0).at(-1), bot.displayName], [{ id: 'b1', displayName: '', was: { displayName: 'Hoot' } }, '']);
  fails = true;
  await write('Personality', 'Loud.');
  assert.deepEqual([said(), page.$('notice').hidden], ['', false], 'what went wrong isn’t called saved');
  fails = false;
  asked.length = 0;

  const flip = (label) => all().find((el) => el.textContent === label && el.onclick);
  await flip('Let it search the web for others').onclick();
  await settle();
  assert.match(said(), /^Saved/);
  await undoOf(page).onclick();
  await settle();
  assert.deepEqual([asked.map((a) => a.on), bot.guestTools, undoOf(page)], [[true, false], [], undefined]);
  Object.assign(bot, { guestTools: ['web_search'], noWeb: true });
  await refresh(page);
  const panel = all().find((el) => el.className === 'panel' && /Searching the web is off for this bot/.test(textOf(el)));
  assert.equal(within(panel).find((el) => /^state/.test(el.className ?? '')).textContent, 'Off');
});

test('in Settings each bot has its own picture by its name', async () => {
  const avatarId = 'a'.repeat(32);
  const state = () => { const s = stateOf('Sam'); s.body.bots = [{ id: 'b1', name: 'half', job: 'x', ready: false }, { id: 'b2', name: 'owl', job: 'x', ready: true, avatarId }]; return s; };
  const page = await open({ state });
  await settle();
  page.$('to-account').onclick();
  const faces = within(page.$('account-bots')).filter((el) => el.className === 'small-face');
  assert.deepEqual(faces.map((el) => el.innerHTML), [`<img class="portrait" src="/avatar/${avatarId}.png" alt="">`]);
});

test('the starting point fills in a new bot, and its picture is sent after it is made', async () => {
  const asked = [];
  const state = () => { const s = stateOf('Sam'); s.body.bots = []; s.body.templates = [{ id: 'notes', title: 'Notes', job: 'Keep notes' }, { id: 'cooking', title: 'Cooking', job: 'Cook' }]; return s; };
  const page = await open({ state, bots: () => { asked.push('made'); return {}; }, other: (path, body) => { asked.push([path, body]); return path === '/api/bots/avatar' ? { status: 500, body: { error: 'failed' } } : {}; } });
  await settle();
  const fields = () => [page.$('bot-name').value, page.$('bot-job').value];
  const pick = (value) => { const el = kindOf(page); assert.ok(el.choices.some(([one]) => one === value)); el.value = value; el.onchange(); };
  assert.deepEqual(fields(), ['notes', 'Keep notes']);
  pick('cooking');
  assert.deepEqual(fields(), ['cooking', 'Cook']);
  page.$('bot-name').value = 'chef';
  pick('notes');
  assert.deepEqual(fields(), ['chef', 'Keep notes'], 'a name of one’s own stays');
  asked.length = 0;
  page.$('bot-form').onsubmit({ preventDefault() {} });
  await settle();
  assert.equal(asked[0], 'made');
  assert.deepEqual(asked.find(([path]) => path === '/api/bots/avatar')[1], { bot: 'chef', figure: 'cat', background: 'sun' });
  assert.match(page.$('ready-title').textContent, /chef/, 'a picture that fails doesn’t undo the bot');
  assert.equal(page.$('notice').textContent, 'chef is made, but its picture wasn’t saved. Pick it again in About, under Look and personality.');
});

test('the kind of bot sets its picture, its job and whether it searches, until the person picks their own', async () => {
  const kind = (id, figure, background, searches, more) => ({ id, title: id.toUpperCase(), about: `About ${id}`, job: `Do ${id}`, picture: { figure, background }, searches, ...more });
  const sent = [];
  let bots = [];
  let webChoice = true;
  const state = () => { const s = stateOf('Sam'); Object.assign(s.body, { bots, webChoice, templates: [kind('helper', 'mug', 'sun', true), kind('mail', 'cat', 'lilac', false, { needs: 'It needs your mail first.' }), kind('study', 'mug', 'sky', true)] }); return s; };
  const page = await open({ state, bots: (body) => { sent.push(body); return {}; }, other: (path, body) => { if (path === '/api/bots/avatar') sent.push(body); return {}; } });
  await settle();
  const pick = (value) => { kindOf(page).value = value; kindOf(page).onchange(); };
  const picture = () => within(page.$('bot-pictures')).filter((el) => el.type === 'radio' && el.checked).map((el) => el.value);
  const web = () => within(page.$('bot-web')).find((el) => el.choices);
  const make = async () => { page.$('bot-form').onsubmit({ preventDefault() {} }); await settle(); return sent.splice(0); };
  assert.deepEqual(kindOf(page).choices.map(([, title, about]) => [title, about]), [['HELPER', 'About helper'], ['MAIL', 'About mail'], ['STUDY', 'About study'], ['Something else', 'You write its job yourself']]);
  assert.deepEqual([picture(), web().value, page.$('kind-hint').textContent, page.$('bot-work').open], [['mug', 'sun'], 'yes', 'About helper.', false]);
  pick('mail');
  assert.deepEqual([picture(), web().value, page.$('kind-hint').textContent, page.$('bot-job').value], [['cat', 'lilac'], 'no', 'About mail. It needs your mail first.', 'Do mail']);
  const [made, drawn] = await make();
  assert.deepEqual([made.template, made.job, made.searches, drawn.figure, drawn.background], ['mail', 'Do mail', false, 'cat', 'lilac']);
  assert.deepEqual([page.$('ready-needs').hidden, page.$('ready-needs').textContent], [false, 'It needs your mail first.']);

  // The next one starts from the first kind that has no bot yet, with all that goes with it.
  for (const [taken, id, drawing, searches] of [[['helper'], 'mail', ['cat', 'lilac'], 'no'], [['helper', 'mail'], 'study', ['mug', 'sky'], 'yes'], [[], 'helper', ['mug', 'sun'], 'yes']]) {
    bots = taken.map((name) => ({ id: `b-${name}`, name, job: 'x', ready: true }));
    page.clock();
    await settle();
    page.$('ready-more').onclick();
    assert.deepEqual([kindOf(page).value, picture(), web().value], [id, drawing, searches]);
    const [next, itsPicture] = await make();
    assert.deepEqual([next.template, next.searches, itsPicture.figure, itsPicture.background], [id, searches === 'yes', ...drawing]);
  }
  page.$('ready-more').onclick();
  const cat = within(page.$('bot-pictures')).find((el) => el.value === 'cat');
  for (const el of within(page.$('bot-pictures'))) if (el.type === 'radio' && el.name === cat.name) el.checked = el === cat;
  cat.onchange();
  web().value = 'no';
  web().onchange();
  pick('study');
  assert.deepEqual([picture()[0], web().value, page.$('bot-job').value], ['cat', 'no', 'Do study'], 'what the person picked stays');
  pick('');
  assert.deepEqual([page.$('bot-job').value, page.$('bot-work').open, page.$('kind-hint').textContent], ['', true, ''], 'their own job is theirs to write');
  page.$('bot-job').value = 'Watch the birds';
  assert.equal((await make())[0].searches, false);
  assert.equal(page.$('ready-needs').hidden, true);

  bots = [{ id: 'b-owl', name: 'owl', job: 'x', ready: false, noWeb: true }];
  page.clock();
  await settle();
  page.$('to-home').onclick();
  openCard(page);
  pick('study');
  assert.equal(web().value, 'no', 'an unfinished one keeps what was chosen');
  web().value = 'yes';
  web().onchange();
  const [again] = await make();
  assert.deepEqual([again.searches, again.yesFor], [true, 'b-owl'], 'a yes picked for this very bot');
  webChoice = false;
  const old = await open({ state, bots: (body) => { sent.push(body); return {}; } });
  await settle();
  openCard(old);
  assert.equal(within(old.$('bot-web')).some((el) => el.choices), false, 'no choice where it can’t be kept');
  old.$('bot-form').onsubmit({ preventDefault() {} });
  await settle();
  assert.equal('searches' in sent[0], false);
});

test('all bots are paused with one press in the side list, and the page says so until they are back on', async () => {
  let paused = null;
  const asked = [];
  const state = () => { const s = stateOf('Sam'); s.body.bots = [{ id: 'b1', name: 'owl', job: 'x', ready: true }]; s.body.paused = paused; return s; };
  const page = await open({ state, other: (path, body) => { if (path !== '/api/bots/pause') return {}; asked.push(body); paused = body.on ? '2026-12-24T10:00:00Z' : null; return { body: { ok: true } }; } });
  await settle();
  assert.deepEqual([page.$('to-pause').hidden, page.$('pause-text').textContent, page.$('home-alert').hidden], [false, 'Pause all bots', true]);
  page.$('to-pause').onclick();
  await settle();
  assert.deepEqual(asked, [{ on: true }]);
  assert.match(page.$('notice').textContent, /^Paused\./);
  assert.equal(page.$('pause-text').textContent, 'Turn bots back on');
  assert.match(page.$('home-alert-text').textContent, /All your bots are paused/);
  assert.match(textOf(page.$('rail-bots')), /Paused/);
  page.$('home-alert-do').onclick();
  await settle();
  assert.deepEqual(asked, [{ on: true }, { on: false }]);
  assert.deepEqual([page.$('pause-text').textContent, page.$('home-alert').hidden], ['Pause all bots', true]);
  assert.doesNotMatch(textOf(page.$('rail-bots')), /Paused/);
});

test('a card says why its bot has been quiet, when its owner asks', async () => {
  const state = () => { const s = stateOf('Sam'); s.body.bots = [{ name: 'owl', job: 'x', ready: true }]; return s; };
  const calm = { claude: { signedIn: true, expiredAt: null, limitedUntil: null }, apps: [{ service: 'discord', works: true, joins: true, guests: true }], reached: [], lookedAt: null, last: [] };
  let answer = { body: calm };
  const asked = [];
  const page = await open({ state, other: (path, body) => { if (path !== '/api/bots/quiet') return {}; asked.push(body); return answer; } });
  await settle();
  openSettings(page);
  const all = (el) => (typeof el === 'string' ? [] : [el, ...el.children.flatMap(all)]);
  const press = async (text) => { const b = all(page.$('bot-parts')).find((el) => el.textContent === text); await b.onclick({ target: b }); };
  const shown = () => textOf(page.$('bot-parts'));
  answer = { status: 500, body: { error: 'failed' } };
  await press('Why has it been quiet?');
  const said = () => all(page.$('bot-parts')).filter((el) => el.role === 'alert' && el.textContent).length;
  assert.equal(said(), 1, 'what went wrong is said on the card');
  answer = { body: calm };
  await press('Why has it been quiet?');
  assert.match(shown(), /has no finished look at a conversation from the last day/);
  assert.equal(said(), 0);
  const until = '2026-12-24T10:00:00+00:00';
  answer = { body: { claude: { signedIn: false, expiredAt: until, limitedUntil: until }, apps: [{ service: 'discord', works: true, joins: true, guests: true }, { service: 'slack', works: false, joins: false, guests: false }],
    reached: [['joins', 'hour'], ['joins', 'day'], ['joins', 'spoke'], ['guests', 'hour'], ['guests', 'day'], ['guests', 'person']].map(([lane, span]) => ({ service: 'discord', lane, span, until })),
    last: [...['spoke', 'silent', 'failed', 'dropped', ...WHY].map((what) => ({ at: until, lane: 'joins', what })), ...['spoke', 'failed', 'dropped', ...WHY.filter((w) => w !== 'unread')].map((what) => ({ at: until, lane: 'guests', what }))] } };
  answer.body.lookedAt = until;
  await press('Look again');
  assert.doesNotMatch(shown(), /no finished look|joined in on/);
  for (const text of [/sign-in expired on/, /usage limit until about/, /own Slack app has stopped working/, /read along as often as it may this hour/, /read along as often as they may in a day/, /leaves that channel alone until/, /replies to others for this hour/, /replies to others for the day/, /Somebody on Discord/,
    /chose to say nothing/, /Joined in\./, /plan was at its limit/, /repeated its own instructions/, /Answered somebody/]) assert.match(shown(), text);
  assert.doesNotMatch(shown(), /undefined|Invalid/);
  answer = { body: { ...calm, apps: [] } };
  await press('Look again');
  assert.match(shown(), /Joining in on its own is off/);
  await press('Close');
  assert.doesNotMatch(shown(), /Joining in on its own is off/);
  assert.deepEqual(asked, Array(4).fill({ bot: 'owl' }));
});

test('how chatty a bot is and how much others can talk to it are chosen on its page, with the numbers it goes by', async () => {
  for (const service of ['discord', 'slack']) {
    const app = { id: 'b1', version: 7, name: 'Owl app', status: 'ok', permissions: { channels: true, guests: false, joins: true }, levels: { guests: 'normal', joins: 'normal' } };
    const state = () => { const s = stateOf('Sam'); Object.assign(s.body, { ownApps: true, bots: [{ id: 'b1', name: 'owl', job: 'x', ready: true, [`${service}App`]: structuredClone(app) }] }); return s; };
    const asked = [];
    let fail = null;
    const page = await open({ state, other: (path, body) => { if (path.endsWith('/level')) { asked.push([path, body]); if (fail) return fail; app.levels[body.permission] = body.level; } return {}; } });
    await settle();
    openSettings(page);
    const [joins, talk] = [`joins-${service}`, `talk-${service}`];
    const pick = () => choiceOf(page, joins);
    assert.deepEqual([pick().value, choiceOf(page, talk).value], ['normal', 'channels']);
    assert.deepEqual(pick().choices.map(([value]) => value), ['never', ...Object.keys(JOIN_LEVELS)]);
    for (const [value, , note] of pick().choices.slice(1)) { const l = JOIN_LEVELS[value]; assert.ok(note.endsWith(`up to ${l.perBotHour} times an hour, ${l.perOwnerDay} a day`), note); }
    await choose(page, joins, 'chatty', false);
    assert.deepEqual(asked, []);
    await choose(page, joins, 'chatty', true);
    assert.match(textOf(page.$('ask-text')), new RegExp(`up to ${JOIN_LEVELS.chatty.perOwnerDay} times a day instead of ${JOIN_LEVELS.normal.perOwnerDay}`));
    assert.deepEqual(asked, [[`/api/bots/${service}-app/level`, { id: 'b1', version: 7, permission: 'joins', level: 'chatty' }]]);
    assert.equal(pick().value, 'chatty');
    await undoOf(page).onclick();
    assert.equal(pick().value, 'normal');
    await choose(page, joins, 'quiet');
    assert.equal(undoOf(page), undefined, 'less often is saved at once, and more often again asks');
    await choose(page, joins, 'normal', true);
    fail = { status: 409, body: { error: 'changed' } };
    await choose(page, joins, 'quiet');
    assert.equal(pick().value, 'normal', 'not saved, so not shown');
    fail = new Promise(() => {});
    const held = pick();
    held.value = 'quiet';
    const saving = held.onchange();
    await tick();
    await tick();
    page.giveUp();
    await saving;
    assert.deepEqual([pick().disabled, pick().value], [false, 'normal'], 'no answer: it can be chosen again');
    assert.match(page.$('notice').textContent, /Something went wrong/);
    app.permissions = { channels: true, guests: true, joins: false };
    const others = await open({ state });
    await settle();
    openSettings(others);
    const guests = choiceOf(others, talk);
    assert.deepEqual([guests.value, choiceOf(others, joins).value, guests.choices.map(([value]) => value)], ['normal', 'never', [...service === 'slack' ? ['dm'] : [], 'channels', ...Object.keys(GUEST_LEVELS)]]);
    for (const [value, text, note] of guests.choices.slice(-3)) { const l = GUEST_LEVELS[value]; assert.deepEqual([text, note], [`Others too, up to ${l.perOwnerDay} replies a day`, `When they mention it. Up to ${l.perBotHour} an hour`]); }
    await choose(others, talk, 'more', false);
    assert.match(textOf(others.$('ask-text')), new RegExp(`up to ${GUEST_LEVELS.more.perOwnerDay} times a day instead of ${GUEST_LEVELS.normal.perOwnerDay}, and one person up to ${GUEST_LEVELS.more.perPerson} times in ${GUEST_LEVELS.more.perPersonMinutes} minutes`));
    for (const level of Object.keys(GUEST_LEVELS)) {
      app.levels.guests = level;
      await refresh(others);
      const { perPerson, perPersonMinutes } = GUEST_LEVELS[level];
      assert.ok(textOf(others.$('part-list')).includes(`One person gets up to ${perPerson} replies in ${perPersonMinutes} minutes.`), 'and what one person gets');
    }
  }
});

test('a bot gets its own Slack app from a filled-in link and two tokens, and goes back to the shared archie', async () => {
  let app = null;
  const state = () => { const s = stateOf('Sam'); Object.assign(s.body, { ownApps: true, bots: [{ name: 'owl', job: 'x', ready: true, ...(app && { slackApp: app }) }] }); return s; };
  const asked = [];
  const page = await open({ state, other: (path, body) => {
    if (!path.startsWith('/api/bots/slack-app')) return {};
    asked.push([path, body]);
    if (path.endsWith('/link')) return { body: { url: 'https://api.slack.com/apps?new_app=1' } };
    app = path.endsWith('/remove') ? null : { id: 'b1', version: 7, name: 'Owl', status: 'ok', permissions: { channels: false } };
    return { body: { appName: 'Owl' } };
  } });
  await settle();
  const all = (el) => (typeof el === 'string' ? [] : [el, ...el.children.flatMap(all)]);
  const find = (test) => all(page.$('bot-parts')).find(test);
  const button = (text) => find((el) => el.textContent === text);
  openSettings(page);
  const give = button('Give it its own Slack app');
  await give.onclick({ target: give });
  assert.equal(find((el) => el.textContent === 'Make the app in Slack').href, 'https://api.slack.com/apps?new_app=1');
  const [bot, token] = [/^Bot token \(xoxb/, /^App-level token/].map((p) => find((el) => p.test(el.placeholder ?? '')));
  assert.deepEqual([bot.type, token.type], ['password', 'password']);
  bot.value = 'xoxb-1'; token.value = 'xapp-1';
  await find((el) => el.onsubmit && all(el).includes(bot)).onsubmit({ preventDefault() {} });
  await settle();
  assert.deepEqual([bot.value, token.value], ['', '']);
  assert.match(textOf(page.$('bot-parts')), /It is called Owl there\./);
  assert.equal(choiceOf(page, 'talk-slack').value, 'dm', 'only its owner, and only in direct messages');
  const back = button('Back to the shared archie');
  await back.onclick({ target: back });
  await settle();
  assert.deepEqual(asked, [['/api/bots/slack-app/link', { bot: 'owl' }], ['/api/bots/slack-app', { bot: 'owl', botToken: 'xoxb-1', appToken: 'xapp-1' }], ['/api/bots/slack-app/remove', { bot: 'owl' }]]);
  assert.ok(button('Give it its own Slack app'));
});

test('a page that is watched in fixed words: what it looks for, and that no Claude is in it', async () => {
  const one = (id, spec) => ({ id, botId: 'b-notes', botName: 'notes', kind: 'watch', enabled: true, nextRunAt: new Date(Date.now() + 3_600_000).toISOString(), spec: { intervalMinutes: 30, prompt: '', ...spec } });
  const page = await open({ state: () => stateOf('Sam'), other: async (path) => (path === '/api/triggers/list' ? { body: { triggers: [one('w1', { url: 'https://example.com/shop', do: 'message', words: ['sold out', '<b>'] }), one('w2', { url: 'https://example.com/news' })] } } : {}) });
  await settle();
  openSettings(page);
  page.$('tab-plans').onclick();
  const shown = textOf(page.$('plans-list'));
  assert.match(shown, /Watches https:\/\/example\.com\/shop for “sold out” or “<b>”, every 30 minutes[^]*archie tells you itself, without using your Claude plan[^]*Watches https:\/\/example\.com\/news, every 30 minutes/);
  assert.equal(shown.split('without using your Claude plan').length, 2, 'only where it is so');
});

test('what a bot does on its own is shown on its page called Plans and cancelled after a second press', async () => {
  const asked = [];
  const soon = new Date(Date.now() + 3_600_000).toISOString();
  const row = (id, kind, spec, more) => ({ id, botId: 'b-notes', botName: 'notes', kind, spec, enabled: true, nextRunAt: soon, ...more });
  let list = [
    row('s1', 'schedule', { when: 'daily 09:00', prompt: 'Say <b>hi</b>', to: { surface: 'slack', channelId: 'C1' } }),
    row('t1', 'task', { due: soon, prompt: 'Order cake' }, { enabled: false }),
    row('t2', 'task', { due: '2026-01-01T09:00:00Z', prompt: 'LONG GONE' }, { enabled: false, nextRunAt: null }),
    row('s2', 'schedule', { when: 'every 6h', prompt: 'Look around' }, { nextRunAt: null }),
    row('w1', 'watch', { url: 'https://example.com/news', intervalMinutes: 15, prompt: '' }, { lookedAt: '2026-02-03T12:00:00Z', failedLooks: 0 }),
    row('w3', 'watch', { url: 'https://example.com/gone', intervalMinutes: 15, prompt: '' }, { lookedAt: '2026-02-03T12:00:00Z', failedLooks: 4 }),
    row('w4', 'watch', { url: 'https://example.com/never', intervalMinutes: 15, prompt: '' }, { lookedAt: null, failedLooks: 1 }),
  ];
  let gone = { body: { ok: true } };
  let answersWakes = null;
  let broken = false;
  const page = await open({ state: () => (broken ? { status: 500, body: { error: 'failed' } } : stateOf('Sam')), other: async (path, body) => {
    if (path === '/api/triggers/list') return answersWakes?.() ?? { body: { triggers: list } };
    if (path === '/api/triggers/delete') { asked.push([path, body]); return gone; }
    return {};
  } });
  await settle();
  openSettings(page);
  page.$('tab-plans').onclick();
  const all = (el) => (typeof el === 'string' ? [] : [el, ...el.children.flatMap(all)]);
  const button = (text) => all(page.$('plans-list')).find((el) => el.textContent === text || el.ariaLabel === text);
  const shown = () => textOf(page.$('plans-list'));
  assert.match(shown(), /Say <b>hi<\/b>[^]*Repeats: daily 09:00[^]*Next: [^]*Order cake[^]*Once: [^]*Paused[^]*Watches https:\/\/example\.com\/news, every 15 minutes/);
  assert.match(shown(), /hi<\/b>[^]*Arrives in the Slack channel where you asked for it[^]*Order cake[^]*Arrives in your direct messages/);
  assert.doesNotMatch(shown(), /Invalid Date/);
  assert.doesNotMatch(shown(), /LONG GONE/, 'a task that has run is over');
  assert.match(shown(), /example\.com\/news, every 15 minutes\s*Last looked [^]*example\.com\/gone, every 15 minutes\s*Can’t read the page right now\. Last read [^]*example\.com\/never, every 15 minutes\s*Can’t read the page right now\. It hasn’t been read yet/);
  button('Cancel this: Say <b>hi</b>, Repeats: daily 09:00').onclick();
  assert.equal(asked.length, 0, 'nothing yet');
  button('Keep it').onclick();
  button('Cancel this: Say <b>hi</b>, Repeats: daily 09:00').onclick();
  for (const bad of [{ status: 500, body: { error: 'failed' } }, { body: { error: 'bad_trigger' } }]) {
    gone = bad;
    let focused;
    page.$('plans-list').querySelectorAll = () => all(page.$('plans-list')).filter((el) => el.dataset?.key).map((el) => Object.assign(el, { focus() { focused = el; } }));
    for (const [now, left] of [['the body', page.document.body], ['the heading', page.$('plans-title')], ['elsewhere', page.$('tab-about')]]) {
      focused = null;
      const pressed = button('Yes, cancel it').onclick();
      page.document.activeElement = left; // while the answer is on its way
      await pressed;
      await settle();
      assert.match(shown(), /daily 09:00[^]*Something went wrong/, 'a failure leaves it there and says so');
      if (now === 'elsewhere') assert.equal(focused, null, 'somebody who went on is not pulled back to a button that cancels');
      else assert.equal(focused, button('Yes, cancel it'), `from ${now} the focus goes to the button to try again`);
    }
    page.document.activeElement = page.document.body;
  }
  page.$('plans-list').querySelectorAll = () => [];
  gone = { body: { ok: true } };
  list = list.filter((t) => !['s1', 'w3', 'w4'].includes(t.id));
  await button('Yes, cancel it').onclick();
  assert.doesNotMatch(shown(), /daily 09:00|went wrong/);
  assert.match(page.$('plans-wakes').textContent, /Watches example\.com/, 'the line at the top follows');
  gone = { body: { error: 'not_found' } };
  list = list.filter((t) => t.id !== 'w1');
  button('Cancel this: Watches https://example.com/news, every 15 minutes').onclick();
  await button('Yes, cancel it').onclick();
  assert.doesNotMatch(shown(), /example\.com/, 'gone already is as good');
  assert.deepEqual(asked.slice(-2), [['/api/triggers/delete', { id: 's1', kind: 'schedule' }], ['/api/triggers/delete', { id: 'w1', kind: 'watch' }]]);

  // Out of sight, somebody else may sign in.
  assert.match(shown(), /Order cake/);
  page.show(false);
  assert.doesNotMatch(shown(), /Order cake/);
  list = [];
  page.show(true);
  await settle();
  assert.match(shown(), /Nothing yet. Send it “every Friday/);

  answersWakes = () => ({ status: 500, body: { error: 'failed' } });
  page.show(false);
  page.show(true);
  await settle();
  assert.match(shown(), /couldn’t look up its plans/);
  answersWakes = null;
  list = [row('s3', 'schedule', { when: 'daily 10:00', prompt: 'Back again' })];
  await button('Try again').onclick();
  await settle();
  assert.match(shown(), /Back again/);

  // The address of a watch is hidden everywhere it is shown, also when it can't be told whose session it is.
  list = [row('w2', 'watch', { url: 'https://secret.example/x', intervalMinutes: 15, prompt: '' })];
  await refresh(page);
  await settle();
  const everywhere = () => [page.$('plans-list'), page.$('plans-wakes'), page.$('rail-bots')].map(textOf);
  for (const text of everywhere()) assert.match(text, /secret\.example/);
  page.$('tab-about').onclick();
  assert.match(page.$('settings-wakes').textContent, /secret\.example/);
  page.$('tab-plans').onclick();
  page.show(false);
  for (const text of [...everywhere(), page.$('settings-wakes').textContent]) assert.doesNotMatch(text, /secret\.example/);
  broken = true;
  page.show(true);
  await settle();
  for (const text of [...everywhere(), page.$('settings-wakes').textContent]) assert.doesNotMatch(text, /secret\.example/, 'and stays so when the look at the account fails');
  broken = false;
  await refresh(page);
  await settle();
  for (const text of everywhere()) assert.match(text, /secret\.example/);
});

test('undo: the points are asked for by the owner, one is compared before it can be gone back to, and the link from the chat opens it', async () => {
  const asked = [];
  let fail = null;
  const points = [{ id: 'p2', at: '2026-01-02T10:00:00Z', kind: 'message', memory: true, files: true }, { id: 'p1', at: '2026-01-01T10:00:00Z', kind: null, memory: false, files: true }];
  const changes = { back: { paths: [], count: 0 }, older: { paths: ['memory/<b>.md'], count: 1 }, away: { paths: ['workspace/new.md'], count: 3 }, more: false, memory: true, files: true, seen: 's1' };
  let moved = false;
  const page = await open({ hash: '#undo=notes', state: () => stateOf('Sam'), other: async (path, body) => {
    if (!path.startsWith('/api/bots/undo')) return {};
    asked.push([path.slice('/api/bots/undo'.length), body]);
    if (fail) return { status: 409, body: { error: fail } };
    return { body: path.endsWith('/look') || moved ? { changes: { ...changes, memory: !moved, seen: moved ? 's2' : 's1' } } : { points } };
  } });
  await settle();
  const all = (el) => (typeof el === 'string' ? [] : [el, ...el.children.flatMap(all)]);
  const button = (text) => all(page.$('bot-parts')).find((el) => el.textContent === text || el.ariaLabel?.startsWith(text));
  const shown = () => textOf(page.$('bot-parts'));
  assert.equal(page.$('sheet-title').textContent, 'Undo', 'opened by the link');
  assert.deepEqual(asked, [], 'only when asked: it wakes the machine');
  await button('See earlier points').onclick();
  assert.match(shown(), /Before a message, [^]*Before it worked, [^]*Only its work files/);
  await button('See what would change: Before a message').onclick();
  assert.match(shown(), /Go back to how they were \(1\)[^]*memory\/<b>\.md[^]*Go away \(3\)[^]*workspace\/new\.md[^]*and 2 more[^]*doesn’t take back messages it sent/);
  assert.doesNotMatch(shown(), /Come back/);
  button('Keep it as it is').onclick();
  assert.match(shown(), /Before it worked/);
  assert.deepEqual(asked, [['', { id: 'b-notes' }], ['/look', { id: 'b-notes', point: 'p2' }]], 'nothing gone back to yet');
  await button('See what would change: Before a message').onclick();
  fail = 'bot_working';
  await button('Go back to this point').onclick();
  assert.match(shown(), /working right now\. Nothing was changed/);
  fail = null;
  moved = true;
  await button('Go back to this point').onclick();
  assert.deepEqual(asked.at(-1), ['/go', { id: 'b-notes', point: 'p2', seen: 's1' }]);
  assert.match(shown(), /Go away[^]*its work files, not its memory[^]*Nothing was changed: its files are not the same as when you looked[^]{0,60}Go back to this point/);
  moved = false;
  await button('Go back to this point').onclick();
  assert.deepEqual(asked.at(-1), ['/go', { id: 'b-notes', point: 'p2', seen: 's2' }]);
  assert.match(shown(), /Done\. If this wasn’t right, go back to the newest point/);
});

test('what a bot remembers is asked for by its owner, forgotten piece by piece or all after a second press, and gone when the tab is hidden', async () => {
  const asked = [];
  let hold;
  let now = { files: [{ path: 'facts/cat.md', text: 'Has <b>a cat</b>', cut: false, lines: ['- cat: Miso'] }, { path: 'away', text: null, cut: false, lines: [] }], lines: ['- Lives in Oslo'], more: false };
  const page = await open({ state: () => stateOf('Sam'), other: async (path, body) => {
    if (!path.startsWith('/api/bots/memory')) return {};
    asked.push([path, body]);
    await hold;
    return now ? { body: now } : { status: 500, body: { error: 'failed' } };
  } });
  await settle();
  openSettings(page);
  const all = (el) => (typeof el === 'string' ? [] : [el, ...el.children.flatMap(all)]);
  const find = (test) => all(page.$('bot-parts')).find(test);
  const button = (text) => find((el) => el.textContent === text || el.ariaLabel === text);
  const shown = () => textOf(page.$('bot-parts'));
  assert.deepEqual(asked, [], 'only when asked: it wakes the machine');
  await button('See what it remembers').onclick();
  assert.match(shown(), /What notes remembers[^]*facts\/cat\.md[^]*- cat: Miso[^]*Has <b>a cat<\/b>[^]*isn’t a text file[^]*- Lives in Oslo[^]*latest conversations are below[^]*work files can still contain/);
  now = { files: [], lines: ['- Lives in Oslo'], more: false };
  await button('Forget: facts/cat.md').onclick();
  assert.doesNotMatch(shown(), /cat/);
  await button('Forget: - Lives in Oslo').onclick();
  button('Forget everything').onclick();
  assert.match(shown(), /can’t be undone/);
  assert.equal(asked.length, 3, 'nothing yet');
  button('Keep it').onclick();
  button('Forget everything').onclick();
  now = null;
  await button('Yes, forget everything').onclick();
  assert.match(shown(), /Lives in Oslo/, 'a failure leaves what was there');
  await button('Forget: - Lives in Oslo').onclick();
  const alerts = () => all(page.$('bot-parts')).filter((el) => el.role === 'alert' && el.textContent);
  assert.equal(alerts().length, 1, 'only the newest');
  const row = all(page.$('bot-parts')).find((el) => el.children.includes(alerts()[0]));
  assert.ok(row.children.includes(button('Forget: - Lives in Oslo')), 'what went wrong is said next to the button');
  now = { files: [], lines: [], more: false };
  await button('Yes, forget everything').onclick();
  assert.match(shown(), /Nothing yet\./);
  assert.ok(button('Forget everything'), 'still there without notes: its conversations go with it');
  assert.deepEqual(asked, [['/api/bots/memory', { id: 'b-notes' }], ['/api/bots/memory/forget', { id: 'b-notes', file: 'facts/cat.md' }], ['/api/bots/memory/forget', { id: 'b-notes', line: '- Lives in Oslo' }],
    ['/api/bots/memory/forget', { id: 'b-notes', all: true }], ['/api/bots/memory/forget', { id: 'b-notes', line: '- Lives in Oslo' }], ['/api/bots/memory/forget', { id: 'b-notes', all: true }]]);

  // Out of sight, somebody else may sign in: what is shown goes, and so does an answer on its way.
  now = { files: [], lines: ['- PRIVATE'], more: false };
  button('Close').onclick();
  await button('See what it remembers').onclick();
  assert.match(shown(), /PRIVATE/);
  page.show(false);
  assert.doesNotMatch(shown(), /PRIVATE/);
  page.show(true);
  await settle();
  let go;
  hold = new Promise((r) => { go = r; });
  const late = button('See what it remembers').onclick();
  page.show(false);
  go();
  await late;
  assert.doesNotMatch(shown(), /PRIVATE/);
});

test('the latest conversations are asked for by the owner and forgotten one by one or a whole channel after a second press; others\' are only counted', async () => {
  const asked = [];
  const at = '2026-12-24T10:00:00Z';
  const dm = (n) => ({ place: 'private', surface: null, channel: null, own: Array.from({ length: n }, (_, i) => ({ id: String(n - i), said: i ? `dm ${n - i}` : null, answer: `<b>re ${n - i}</b>`, at })), others: null });
  const channel = { place: 'slack:T1:C9', surface: 'slack', channel: 'C9', own: [], others: { count: 2, from: at, to: at } };
  let now = { places: [dm(7), channel], more: true };
  const page = await open({ state: () => stateOf('Sam'), other: async (path, body) => {
    if (path.startsWith('/api/bots/memory')) return { body: { files: [], lines: ['- x'], more: false } };
    if (!path.startsWith('/api/bots/talk')) return {};
    asked.push([path, body]);
    return now ? { body: now } : { status: 500, body: { error: 'failed' } };
  } });
  await settle();
  openSettings(page);
  const all = (el) => (typeof el === 'string' ? [] : [el, ...el.children.flatMap(all)]);
  const button = (text) => all(page.$('bot-parts')).find((el) => el.textContent === text || el.ariaLabel?.startsWith(text));
  const shown = () => textOf(page.$('bot-parts'));
  assert.deepEqual(asked, [], 'only when asked');
  await button('See your latest conversations').onclick();
  assert.match(shown(), /Your direct messages[^]*<b>re 7<\/b>[^]*You: dm 6[^]*Slack channel C9[^]*2 messages from other people, or written by notes on its own[^]*more here than this page can show[^]*See what it remembers above/);
  assert.doesNotMatch(shown(), /dm 2|You: null/);
  button('Show all 7').onclick();
  assert.match(shown(), /You: dm 1/);
  now = { places: [dm(1), channel], more: false };
  await all(page.$('bot-parts')).findLast((el) => el.ariaLabel?.startsWith('Forget what was said')).onclick();
  assert.doesNotMatch(shown(), /dm 6/);
  button('Forget everything said in: Slack channel C9').onclick();
  assert.match(shown(), /also what others said\? This can’t be undone/);
  assert.equal(asked.length, 2, 'nothing yet');
  now = null;
  await button('Yes, forget it').onclick();
  assert.match(shown(), /Slack channel C9/, 'a failure leaves what was there');
  assert.equal(all(page.$('bot-parts')).filter((el) => el.role === 'alert' && el.textContent).length, 1);
  now = { places: [], more: false };
  await button('Yes, forget it').onclick();
  assert.match(shown(), /Nothing yet\./);
  const whole = ['/api/bots/talk/forget', { bot: 'b-notes', place: 'slack:T1:C9', all: true }];
  assert.deepEqual(asked, [['/api/bots/talk', { id: 'b-notes' }], ['/api/bots/talk/forget', { bot: 'b-notes', place: 'private', id: '1' }], whole, whole]);

  // Forgetting everything in the notes takes these too, so what was shown of them goes. So it does out of sight.
  now = { places: [dm(2)], more: false };
  button('Close').onclick();
  await button('See your latest conversations').onclick();
  await button('See what it remembers').onclick();
  button('Forget everything').onclick();
  assert.match(shown(), /and everything it remembers of its latest conversations/);
  assert.match(shown(), /You: dm 1/);
  await button('Yes, forget everything').onclick();
  assert.doesNotMatch(shown(), /dm 1/);
  await button('See your latest conversations').onclick();
  assert.match(shown(), /dm 1/);
  page.show(false);
  assert.doesNotMatch(shown(), /dm 1/);
});

test('a bot without notes can still be told to forget everything, and conversations that arrive after that, or after closing, are not shown', async () => {
  const at = '2026-12-24T10:00:00Z';
  const talk = { body: { places: [{ place: 'private', surface: null, channel: null, own: [{ id: '1', said: 'LATE', answer: 'ok', at }], others: null }], more: true } };
  const asked = [];
  let held = null;
  const page = await open({ state: () => stateOf('Sam'), other: async (path, body) => {
    if (path.startsWith('/api/bots/memory')) { asked.push([path, body]); return { body: { files: [], lines: [], more: false } }; }
    if (!path.startsWith('/api/bots/talk')) return {};
    return new Promise((r) => { held = () => r(talk); });
  } });
  await settle();
  openSettings(page);
  const all = (el) => (typeof el === 'string' ? [] : [el, ...el.children.flatMap(all)]);
  const button = (text) => all(page.$('bot-parts')).find((el) => el.textContent === text);
  const shown = () => textOf(page.$('bot-parts'));
  /** Asks for the conversations, does something else, and only then lets the answer come. */
  const during = async (what) => { const looking = button('See your latest conversations').onclick(); await settle(); await what(); held(); await looking; await settle(); assert.doesNotMatch(shown(), /LATE/); };
  await button('See what it remembers').onclick();
  assert.match(shown(), /Nothing yet\./);
  await during(async () => { button('Forget everything').onclick(); await button('Yes, forget everything').onclick(); });
  assert.deepEqual(asked.at(-1), ['/api/bots/memory/forget', { id: 'b-notes', all: true }]);
  await during(() => page.show(false));
  page.show(true);
  const looking = button('See your latest conversations').onclick();
  await settle();
  held();
  await looking;
  assert.match(shown(), /LATE/, 'one that is still wanted is');
});

test('cancelling and turning off reminders asks first, with the focus on the question; meanwhile no button works, not even after a look at the server, and a failure gives the focus back', async () => {
  const bot = { id: 'b1', name: 'owl', job: 'x', ready: true, guestTools: [], guestReminders: true, discordApp: { id: 'b1', version: 7, name: 'Owl app', status: 'ok', permissions: { guests: true } } };
  let page = null;
  let waiting = null;
  let looks = 0;
  page = await open({ state: () => { looks++; const s = stateOf('Sam'); Object.assign(s.body, { ownApps: true, bots: [structuredClone(bot)] }); return s; }, other: async (path) => {
    if (!path.startsWith('/api/bots/guest-reminders')) return {};
    if (path.endsWith('/list')) return { body: { reminders: [{ id: 'r1', guest: '42', words: 'tea', due: '2027-03-01T09:00:00Z', surface: 'discord', workspaceId: '', channelId: 'c1' }] } };
    page.document.activeElement = page.document.body; // the pressed button waits, so it lost the focus
    const looked = looks;
    page.clock(); // the page looks at the server by itself meanwhile, and sets every button anew
    await settle();
    assert.ok(looks > looked);
    waiting = buttons().filter((b) => /^(Yes, |Keep it)/.test(b.textContent)).map((b) => !!b.disabled);
    assert.equal(buttons().find((b) => b.textContent === 'Close').disabled, path.endsWith('/cancel'), 'the others were set anew');
    return { status: 500, body: { error: 'failed' } };
  } });
  const { document } = page;
  document.createElement = () => { const el = element(); return Object.assign(el, { focus() { document.activeElement = el; }, querySelectorAll: () => within(el).filter((b) => b.onclick) }); };
  const buttons = () => within(page.$('bot-parts')).filter((el) => el.onclick);
  document.querySelectorAll = (q) => (q === 'main button' ? buttons() : []);
  await settle();
  openSettings(page);
  const press = async (text) => { const b = buttons().find((el) => el.textContent === text); b.focus(); await b.onclick({ target: b }); return b; };
  await press('See what’s waiting');
  for (const [first, question, yes] of [['Cancel this', /^Cancel it for good/, 'Yes, cancel it'], ['Stop reminding others', /^\s*This deletes every reminder/, 'Yes, stop and delete them']]) {
    await press(first);
    assert.match(textOf(document.activeElement), question);
    assert.equal(document.activeElement.onclick, undefined, 'the question, not its button: a key held down would answer it');
    assert.equal(document.activeElement.tabIndex, -1);
    const pressed = await press(yes);
    assert.deepEqual([...new Set(waiting)], [true], 'nobody can take it back while it is being done');
    assert.equal(document.activeElement, pressed);
    assert.equal(pressed.disabled, false);
    await press(first === 'Cancel this' ? 'Keep it' : 'Keep it on');
  }
});

test('forgetting something hands the focus to what comes next, never to its button, and a failure gives it back', async () => {
  const e = (id) => ({ id: String(id), said: `dm ${id}`, answer: 'ok', at: '2026-12-24T10:00:00Z' });
  let own = [8, 7, 6, 5, 4, 3, 2, 1].map(e);
  let lines = ['- one', '- two'];
  let fails = false;
  let moved = null;
  let page = null;
  page = await open({ state: () => stateOf('Sam'), other: async (path, body) => {
    if (!/^\/api\/bots\/(talk|memory)/.test(path)) return {};
    page.document.activeElement = moved ?? page.document.body; // the pressed button waits, so it lost the focus
    if (fails) return { status: 500, body: { error: 'failed' } };
    own = own.filter((x) => x.id !== body.id);
    lines = body.all ? [] : lines.filter((l) => l !== body.line);
    return { body: path.startsWith('/api/bots/talk') ? { places: own.length ? [{ place: 'private', surface: null, channel: null, own, others: null }] : [], more: false } : { files: [], lines, more: false } };
  } });
  const { document } = page;
  document.createElement = () => { const el = element(); return Object.assign(el, { focus() { document.activeElement = el; }, querySelectorAll: () => within(el).filter((b) => b.onclick) }); };
  await settle();
  openSettings(page);
  const buttons = () => within(page.$('bot-parts')).filter((el) => el.onclick);
  const press = async (text, nth = 0) => { const b = buttons().filter((el) => el.textContent === text)[nth]; b.focus(); await b.onclick(); return b; };
  const focused = () => textOf(document.activeElement);
  await press('See your latest conversations');
  assert.match(focused(), /said lately/);
  await press('Forget', 1);
  assert.match(focused(), /You: dm 6/, 'what took its place');
  assert.equal(document.activeElement.onclick, undefined, 'not a button');
  await press('Show all 7');
  assert.match(focused(), /You: dm 2/, 'the first one that was not there before');
  await press('Forget', 6);
  assert.match(focused(), /You: dm 2/, 'after the last one, the one before it');
  await press('Forget all of these');
  assert.match(focused(), /can’t be undone/);
  assert.equal(document.activeElement.onclick, undefined, 'the question, not its button: a key held down would answer it');
  await press('Keep it');
  assert.equal(focused().trim(), 'Forget all of these');
  fails = true;
  const pressed = await press('Forget', 2);
  assert.equal(document.activeElement, pressed);
  fails = false;
  const elsewhere = element();
  moved = elsewhere;
  await press('Forget');
  assert.equal(document.activeElement, elsewhere, 'who went on to something else meanwhile stays there');
  moved = null;

  await press('See what it remembers');
  await press('Forget');
  assert.match(focused(), /- two/);
  await press('Forget everything');
  assert.match(focused(), /can’t be undone/);
  assert.equal(document.activeElement.onclick, undefined);
  await press('Keep it');
  assert.equal(focused().trim(), 'Forget everything');
  await press('Forget everything');
  const around = (el) => el.children.some((c) => c === document.activeElement) ? el.children : el.children.map(around).find(Boolean);
  const asked = around(page.$('bot-parts'));
  assert.ok(asked.indexOf(document.activeElement) < asked.findIndex((c) => c.textContent === 'Close'), 'asked where the button was, not below Close');
  await press('Yes, forget everything');
  assert.match(focused(), /remembers/, 'nothing left: the title');
  await press('Close');
  assert.equal(focused().trim(), 'See what it remembers');
});
test('what a bot remembers leaves the page, and stays off it when still on its way, once the clock finds another person or no answer', async () => {
  for (const found of ['another person', 'no answer']) {
    for (const pending of [false, true]) {
      let next = () => stateOf('Sam');
      let go;
      const page = await open({ state: () => next(), other: async (path) => {
        if (!path.startsWith('/api/bots/memory')) return {};
        if (pending) await new Promise((r) => { go = r; });
        return { body: { files: [], lines: ['- PRIVATE'], more: false } };
      } });
      await settle();
      openSettings(page);
      const all = (el) => (typeof el === 'string' ? [] : [el, ...el.children.flatMap(all)]);
      const asked = all(page.$('bot-parts')).find((el) => el.textContent === 'See what it remembers').onclick();
      if (!pending) { await asked; assert.match(textOf(page.$('bot-parts')), /PRIVATE/); }
      // The same card as before: only the person behind it is another.
      next = found === 'no answer' ? () => ({ status: 500, body: { error: 'failed' } }) : () => { const s = stateOf('Kim'); s.body.chats = [{ surface: 'slack', workspaceId: 'T1', id: 'U2' }]; return s; };
      page.clock();
      await settle();
      go?.();
      await asked;
      await settle();
      assert.doesNotMatch(textOf(page.$('bot-parts')), /PRIVATE/, `${found}, ${pending ? 'on its way' : 'shown'}`);
      assert.ok(all(page.$('bot-parts')).some((el) => el.textContent === 'See what it remembers'));
    }
  }
});

test('where a key can end up is in sight above Connect, not folded away', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const form = html.slice(html.indexOf('id="tool-form"'), html.indexOf('<button>Connect</button>'));
  const inSight = form.replace(/<details[^]*?<\/details>/g, '');
  for (const text of [/may get your key or sign-in/, /added to everything any of your bots sends to that exact site/, /could send it back to them/, /can try to steer them/]) assert.match(inSight, text);
});

test('the server has every file that the page loads', async () => {
  const [app, html, server] = await Promise.all(['../public/app.js', '../public/index.html', '../src/server.js'].map((f) => readFile(new URL(f, import.meta.url), 'utf8')));
  const loads = [...app.matchAll(/^import .* from '([^']+)';$/gm), ...html.matchAll(/^<link rel="stylesheet" href="([^"]+)">$/gm)].map((m) => m[1]);
  assert.ok(loads.includes('/chat.js') && loads.includes('/chat.css'));
  for (const file of loads) assert.ok(server.includes(`'${file}': [`), file);
});

test('How to use names only buttons and commands that are there, and leaves no command out', async () => {
  const read = (f) => readFile(new URL(`../public/${f}`, import.meta.url), 'utf8');
  const [guide, app, index, reminder] = await Promise.all(['how-to.html', 'app.js', 'index.html', '../../../packages/triggers/src/reminder-card.js'].map(read)); // the last: the buttons a reminder has in a chat
  const there = `${app}\n${index}\n${reminder}`.replaceAll("\\'", '’').replaceAll("'", '’');
  const pressed = [...guide.replace(/<!--[^]*?-->/g, '').matchAll(/<b>([^<]+)<\/b>/g)].map((m) => m[1]);
  assert.ok(pressed.length > 20);
  for (const name of pressed) assert.ok(there.includes(name), `the page has no “${name}”`);

  const { COMMANDS } = await import('../../gateway/src/commands/index.js');
  const typed = new Set([...guide.matchAll(/<code>\/archie ([a-z-]+)/g)].map((m) => m[1]));
  assert.deepEqual([...typed].sort(), COMMANDS.map((c) => c.name).sort());

  const ids = [...guide.matchAll(/<section id="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual([...guide.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]), ids, 'the list at the top is the sections, in their order');
  for (const [, to] of index.matchAll(/href="\/how-to#([^"]+)"/g)) assert.ok(ids.includes(to), to);
});

test('the delete page calls a bot what the rest of the page calls it', async () => {
  const page = await open({ state: () => { const s = stateOf('Sam'); s.body.bots = [{ id: 'b1', name: 'notes', displayName: 'Nora', job: 'x', ready: true }, { id: 'b2', name: 'news', job: 'x', ready: true }]; return s; } });
  await settle();
  page.$('to-delete').onclick();
  await settle();
  assert.match(page.$('delete-bots').textContent, /^Nora and news: their jobs/);
});

test('the message for a text that is too long says how long each one may be', async () => {
  const { JOB_MAX, PERSONA_LIMITS } = await import('@archie/core');
  const said = /too_long: '([^']+)'/.exec(script)[1];
  const n = (x) => x.toLocaleString('en-US');
  assert.equal(PERSONA_LIMITS.personality, JOB_MAX);
  assert.equal(said, `One of the texts is too long: a name is up to ${PERSONA_LIMITS.displayName} characters, a greeting ${PERSONA_LIMITS.greeting}, and a personality or job ${n(JOB_MAX)}.`);
});

test('where it is switched on, the signed-out screen has the owner\'s sign-in, and a long sign-in can be ended everywhere', async () => {
  const asked = [];
  const answers = { state: () => signedOut, search: '', other: (path, sent) => { asked.push([path, sent]); if (path.startsWith('/api/logout')) return { body: { ok: true } }; return { body: path === '/api/sign-in' && !sent ? { with: answers.with } : { error: 'not_configured' }, ...(sent ? { status: 409 } : {}) }; } };
  answers.with = [];
  let page = await open(answers);
  for (let i = 0; i < 20; i++) await tick();
  assert.equal(page.$('sign-in').hidden, true, 'off');
  answers.with = ['discord'];
  answers.search = '?problem=owner_only';
  page = await open(answers);
  for (let i = 0; i < 20; i++) await tick();
  assert.deepEqual([page.$('sign-in').hidden, page.$('sign-in-slack').hidden, page.$('sign-in-discord').hidden], [false, true, false]);
  assert.match(page.$('welcome-text').textContent, /only the person who runs this archie/);
  await page.$('sign-in-discord').onclick();
  assert.deepEqual(asked.filter(([, sent]) => sent), [['/api/sign-in', { surface: 'discord' }]]);
  assert.match(page.$('welcome-text').textContent, /isn't set up yet/);

  Object.assign(answers, { search: '', state: () => stateOf('Sam') });
  page = await open(answers);
  page.$('to-account').onclick();
  assert.deepEqual([page.$('account').hidden, page.$('logout-all').hidden], [false, true], 'in Settings, not around the page too');
  answers.state = () => signedOut;
  asked.length = 0;
  await page.$('leave-all').onclick();
  for (let i = 0; i < 20; i++) await tick();
  assert.deepEqual(asked.map(([path]) => path), ['/api/logout/everywhere', '/api/sign-in'], 'and then it offers the way back in');
  assert.match(page.$('welcome-title').textContent, /everywhere/);
  assert.equal(page.$('sign-in').hidden, false);
});

test('the side list has every bot one press away and is empty for the next person', async () => {
  const bots = [{ id: 'b-owl', name: 'owl', displayName: 'Owl', job: 'x', ready: true }, { id: 'b-fox', name: 'fox', job: 'x', ready: false }];
  let gone = false;
  const page = await open({ state: async () => (gone ? signedOut : { body: { ...stateOf('Ann').body, bots, templates: [{ id: 'notes', title: 'Notes', job: 'Keep notes.' }] } }) });
  const rail = () => page.$('rail-bots').children;
  assert.deepEqual(rail().map((b) => textOf(b)).map((t) => [t.includes('Owl'), t.includes('fox'), t.includes('Not finished yet')]), [[true, false, false], [false, true, true]]);
  assert.equal(page.$('to-make').hidden, false);

  page.document.querySelectorAll = (q) => (q === 'main > section' ? ['home', 'tools', 'account', 'settings', 'delete', 'step-bot'].map((id) => { const el = page.$(id); el.id = id; return el; }) : []);
  page.$('rail-over').hidden = true; // as in index.html
  page.$('rail-open').onclick();
  assert.deepEqual([page.$('rail-over').hidden, page.$('pages').inert], [false, true], 'open over the page, which can’t be reached meanwhile');
  rail()[0].onclick();
  assert.deepEqual([page.$('rail-over').hidden, page.$('pages').inert, page.$('settings').hidden], [true, false, false]);
  rail()[1].onclick();
  assert.deepEqual([page.$('step-bot').hidden, page.$('settings').hidden], [false, true], 'one that was never finished goes to its form');
  page.$('to-home').onclick();
  assert.equal(page.$('home').hidden, false);

  page.$('rail-open').onclick();
  gone = true;
  await page.$('logout').onclick();
  await settle();
  assert.deepEqual([rail().length, page.$('rail-over').hidden, page.$('pages').inert, page.$('rail-open').hidden], [0, true, false, true]);
});

test('home says on a bot’s card what is wrong with its app, and only that', async () => {
  const app = (more) => ({ id: 'a', version: 1, name: 'Owl', status: 'ok', permissions: { channels: true }, ...more });
  const bots = [{ id: 'b1', name: 'owl', job: 'x', ready: true, discordApp: app({ status: 'token_refused' }), slackApp: app() }, { id: 'b2', name: 'fox', job: 'x', ready: true, discordApp: app() }];
  const page = await open({ state: async () => ({ body: { ...stateOf('Ann').body, bots } }) });
  const troubles = page.$('bots').children.map((card) => within(card).filter((el) => el.className === 'trouble').map((el) => el.textContent));
  assert.deepEqual([troubles[0].length, troubles[1]], [1, []]);
  assert.match(troubles[0][0], /^Discord: /);
  assert.equal(page.$('home-lead').textContent.includes('Slack'), true, 'where this person writes to them');
});

test('a rule is shown on its bot’s page, with when one wasn’t sent, and not among the plans or what comes next', async () => {
  const rule = (id, more, spec) => ({ id, botId: 'b-notes', botName: 'notes', kind: 'rule', enabled: true, nextRunAt: null, spec: { on: 'mention', who: 'anyone', words: [], do: 'message', ...spec }, lookedAt: null, failedLooks: 0, missedAt: null, ...more });
  const triggers = [rule('a', {}, { words: ['refund', '<b>price</b>'] }), rule('b', { missedAt: '2026-02-03T12:00:00Z', offIn: 2 }, { who: 'others' })];
  const see = async (apps) => {
    const { body } = stateOf('Sam');
    Object.assign(body.bots.find((b) => b.id === 'b-notes'), apps);
    const page = await open({ state: async () => ({ body }), other: (path) => (path === '/api/triggers/list' ? { body: { triggers } } : {}) });
    await settle();
    openSettings(page);
    return { page, rules: within(page.$('bot-parts')).find((el) => el.className === 'channel-list').children.map(textOf) };
  };
  const app = (status, channels) => ({ id: 'a', version: 1, name: 'O', status, permissions: { channels } });
  for (const [apps, hears] of [[{}, false], [{ slackApp: app('ok', false) }, false], [{ slackApp: app('broken', true) }, false], [{ discordApp: app('broken') }, false], [{ discordApp: app('ok') }, true]]) {
    for (const text of (await see(apps)).rules) assert.equal(/Can’t hear channels right now/.test(text), !hears, JSON.stringify(apps));
  }
  const { page, rules: [first, second] } = await see({ slackApp: app('ok', true) });
  assert.doesNotMatch(first, /Can’t hear/);
  assert.match(first, /When anyone writes to it in a channel with “refund” or “<b>price<\/b>” in it, archie messages you what they wrote/);
  assert.doesNotMatch(first, /Couldn’t send|Watches|undefined/);
  assert.match(second, /When anyone but you writes to it in a channel, archie messages you[^]*Off in 2 channels, as you chose under Channels[^]*Couldn’t send you one, or held it back, on /);
  assert.doesNotMatch(first, /Off in/);
  assert.doesNotMatch(textOf(page.$('coming-list')), /channel/);
  page.$('tab-plans').onclick();
  assert.match(textOf(page.$('plans-list')), /See its 2 rules/);
  assert.doesNotMatch(textOf(page.$('plans-list')), /in a channel/, 'they have one place');
  triggers.splice(0, 2, rule('c', {}, { on: 'channel', app: 'slack', words: ['refund'] }));
  const [deaf] = (await see({ discordApp: app('ok') })).rules;
  assert.match(deaf, /Can’t hear channels right now: it needs its own Slack app with channels on/, 'a Discord app is no help');
  assert.doesNotMatch(deaf, /joins in unasked/, 'which isn’t on the page then');
  const [every] = (await see({ slackApp: app('ok', true) })).rules;
  assert.match(every, /When anyone writes in a Slack channel it is in, to it or not, with “refund” in it, archie messages you[^]*has to be sent every message/);
  assert.doesNotMatch(every, /Can’t hear/);
  triggers.splice(0, 1, rule('e', { missedAt: '2026-02-03T12:00:00Z' }, { on: 'channel-about', app: 'slack', words: ['refund'], about: '<i>late</i>' }));
  const [about] = (await see({ slackApp: app('ok', true) })).rules;
  assert.match(about, /to it or not, with “refund” in it and about “<i>late<\/i>”, as Claude judges it, archie messages you[^]*Couldn’t tell what a message is about, or send you one, or held it back/);
  triggers.splice(0, 1, rule('d', {}, { on: 'channel', app: 'discord', words: [] }));
  const [without] = (await see({ slackApp: app('ok', true) })).rules;
  assert.match(without, /in a Discord channel it is in, to it or not, archie[^]*it needs its own Discord app/, 'a Slack app is no help');
  assert.doesNotMatch(without, /Message Content|joins in unasked/);
  const [there] = (await see({ discordApp: app('ok') })).rules;
  assert.match(there, /Needs Message Content Intent/);
  assert.doesNotMatch(there, /Can’t hear|Slack/);
  triggers.splice(0, 1, rule('e', { missedAt: '2026-02-03T12:00:00Z' }, { words: ['refund'], do: 'reply', reply: 'Write to <b>Ana</b>' }));
  const [replies] = (await see({ discordApp: app('ok') })).rules;
  assert.match(replies, /When anyone writes to it in a channel with “refund” in it, it replies there with “Write to <b>Ana<\/b>”[^]*Couldn’t send a reply, or held it back, on /);
  assert.match(replies, /Everyone in that channel can read it/);
  assert.doesNotMatch(replies, /messages you|send you|Arrives/);
  assert.match(there, /Arrives in your direct messages/);
  triggers.splice(0, 1, rule('f', { missedAt: '2026-02-03T12:00:00Z' }, { words: [], do: 'remind', later: 'tomorrow' }));
  const [reminds] = (await see({ discordApp: app('ok') })).rules;
  triggers.splice(0, 1, rule('g', { missedAt: '2026-02-03T12:00:00Z' }, { words: [], do: 'pass', bot: { id: '00000000-0000-4000-8000-000000000001', name: '<b>Ledger</b>' }, job: 'sum <i>it</i> up' }));
  const [passes] = (await see({ discordApp: app('ok') })).rules;
  assert.match(passes, /it passes it on to <b>Ledger<\/b>, a bot you deleted, to do this: “sum <i>it<\/i> up”[^]*Couldn’t pass one on, or held it back, on [^]*That bot is gone, so nothing can be passed on to it/);
  assert.doesNotMatch(passes, /That bot answers/);
  assert.match(reminds, /When anyone writes to it in a channel, it reminds you the next day[^]*Couldn’t set a reminder, or held it back, on [^]*Arrives in your direct messages/);
});

test('a bot’s rules are turned on and off and deleted on its page; only deleting asks first', async () => {
  const rule = (id, more) => ({ id, botId: 'b-notes', botName: 'notes', kind: 'rule', enabled: true, nextRunAt: null, spec: { on: 'mention', who: 'anyone', words: [id], do: 'message' }, lookedAt: null, failedLooks: 0, missedAt: null, ...more });
  let triggers = [];
  const asked = [];
  let answer = { ok: true };
  const page = await open({ state: () => stateOf('Sam'), other: (path, body) => {
    if (path === '/api/triggers/list') return triggers ? { body: { triggers: structuredClone(triggers) } } : { status: 500, body: { error: 'failed' } };
    const [, what] = /^\/api\/triggers\/(pause|resume|delete)$/.exec(path) ?? [];
    if (!what) return {};
    asked.push([what, body]);
    if (answer.ok) triggers = what === 'delete' ? triggers.filter((t) => t.id !== body.id) : triggers.map((t) => (t.id === body.id ? { ...t, enabled: what === 'resume' } : t));
    return { body: answer };
  } });
  await settle();
  openSettings(page);
  const line = () => textOf(rowOf(page, 'Rules'));
  const list = () => within(page.$('bot-parts')).find((el) => el.className === 'channel-list');
  const drops = () => within(list()).filter((el) => el.choices).map((el) => Object.assign(el, { isConnected: true, focus() {} }));
  const button = (text) => within(list()).find((el) => el.textContent === text);
  assert.match(line(), /None yet/);
  assert.match(textOf(list()), /None yet\. [^]*“message me when/);
  triggers = [rule('refund'), rule('price', { enabled: false }), rule('other', { botId: 'b-else' })];
  await refresh(page);
  await settle();
  assert.match(line(), /1 on, 1 off/, 'looked up afresh, though nothing about the bot itself changed');
  assert.doesNotMatch(textOf(list()), /“other”/, 'that is another bot’s');
  assert.deepEqual(drops().map((el) => el.value), ['on', 'off']);
  const first = drops()[0];
  first.value = 'off';
  await first.onchange();
  assert.deepEqual(asked, [['pause', { id: 'refund', kind: 'rule' }]]);
  assert.equal(page.$('ask').open, false);
  assert.match(textOf(page.$('saved')), /The rule is off\.[^]*Undo/);
  await settle();
  assert.match(line(), /2 off/);
  within(page.$('saved')).find((el) => el.textContent === 'Undo').onclick();
  await settle();
  assert.equal(asked.at(-1)[0], 'resume');
  assert.match(textOf(page.$('saved')), /Put back\./);
  assert.deepEqual(drops().map((el) => el.value), ['on', 'off']);
  for (const yes of [false, true]) {
    const count = asked.length;
    const done = button('Delete').onclick();
    assert.match(textOf(page.$('ask-title')) + textOf(page.$('ask-text')), /Delete this rule\?[^]*“refund”/);
    page.$(yes ? 'ask-yes' : 'ask-no').onclick();
    await done;
    await settle();
    assert.equal(asked.length, count + yes);
  }
  assert.deepEqual(asked.at(-1), ['delete', { id: 'refund', kind: 'rule' }]);
  assert.match(line(), /1 off/);
  // One that couldn't be turned on is shown as it is, and one that is gone leaves the list.
  answer = { ok: false, error: 'limit' };
  const last = drops()[0];
  last.value = 'on';
  await last.onchange();
  await settle();
  assert.equal(page.$('notice').hidden, false);
  assert.deepEqual(drops().map((el) => el.value), ['off']);
  answer = { ok: false, error: 'not_found' };
  triggers = [];
  const gone = drops()[0];
  gone.value = 'on';
  await gone.onchange();
  await settle();
  assert.match(textOf(page.$('saved')), /gone already/);
  assert.doesNotMatch(textOf(page.$('saved')), /Undo/, 'there is nothing to put back');
  assert.match(line(), /None yet/);
  triggers = null;
  await refresh(page);
  await settle();
  assert.match(textOf(list()), /couldn’t look up its rules/);
  assert.doesNotMatch(line(), /None yet/, 'not known is not none');
});

/** A page with a bot that hears channels, open at its settings, and the form for a rule. */
async function ruleForm({ bot = {}, rulesPass = true, triggers = [], answer = () => ({ ok: true, id: 'new' }), wait = () => null } = {}) {
  const asked = [];
  const browser = new Set();
  const app = { id: 'a', version: 1, name: 'O', status: 'ok', permissions: { channels: true } };
  const page = await open({ state: async () => {
    await wait();
    const { body } = stateOf('Sam');
    Object.assign(body, { rulesPass }).bots.find((b) => b.id === 'b-notes').slackApp = app;
    Object.assign(body.bots.find((b) => b.id === 'b-notes'), bot);
    body.bots.push({ ...body.bots.find((b) => b.id === 'b-notes'), id: 'b-ledger', name: 'ledger', displayName: '<b>Ledger</b>' });
    return { body };
  }, other: (path, body) => {
    if (path === '/api/triggers/list') return { body: { triggers: structuredClone(triggers) } };
    if (!path.startsWith('/api/rules/') && path !== '/api/triggers/delete') return {};
    asked.push([path, body]);
    const said = path.startsWith('/api/rules/') && answer(body);
    return said ? { body: said, ...(said.error && said.error !== 'bad_trigger' && { status: 409 }) } : { body: { ok: true } };
  } }, browser);
  await settle();
  openSettings(page);
  const all = () => within(within(page.$('bot-parts')).find((el) => el.className === 'rule-new'));
  const part = (key) => all().find((el) => el.dataset.key === `rule ${key}`);
  const pick = (key, value) => { const drop = part(key); assert.ok(drop.choices.some(([v]) => v === value), `${key} has ${value}`); drop.value = value; drop.onchange(); };
  const write = (key, value) => { const field = part(key); field.value = value; field.oninput(); };
  const says = () => textOf(all().find((el) => el.className === 'rule-says'));
  const send = () => all().find((el) => el.onsubmit).onsubmit({ preventDefault() {} });
  return { page, asked, browser, part, pick, write, says, send, bot, text: () => all().length && textOf(all()[0]) };
}

test('a rule is made on the bot’s page: the sentence says what is saved, and one that only tells its owner starts at once', async () => {
  const triggers = [];
  const f = await ruleForm({ triggers, answer: (body) => { triggers.push({ id: 'new', botId: 'b-notes', botName: 'notes', kind: 'rule', enabled: true, nextRunAt: null, spec: { on: 'mention', who: 'anyone', words: body.words, do: 'message' }, missedAt: null }); return { ok: true, id: 'new' }; } });
  assert.equal(f.part('when'), undefined, 'folded away until it is asked for');
  f.part('add').onclick();
  assert.match(f.says(), /^ ?When anyone writes to it in a channel with “…” in it, archie messages you what they wrote\./);
  await f.send();
  assert.match(f.text(), /Write the words it should look for/);
  assert.deepEqual(f.asked, []);
  f.write('words', ' refund, <b>price</b> ,, ');
  assert.match(f.says(), /with “refund” or “<b>price<\/b>” in it/);
  await f.send();
  await settle();
  assert.equal(f.page.$('ask').open ?? false, false);
  assert.deepEqual(f.asked, [['/api/rules/create', { botId: 'b-notes', on: 'mention', who: 'anyone', words: ['refund', '<b>price</b>'], do: 'message' }]]);
  assert.match(textOf(f.page.$('saved')), /The rule is on\.[^]*Undo/);
  assert.equal(f.part('when'), undefined);
  assert.match(textOf(rowOf(f.page, 'Rules')), /1 on/);
  within(f.page.$('saved')).find((el) => el.textContent === 'Undo').onclick();
  await settle();
  assert.deepEqual(f.asked.at(-1), ['/api/triggers/delete', { id: 'new', kind: 'rule' }]);
});

test('every choice of a rule is sent as it stands there, and what is not chosen any more is not', async () => {
  const f = await ruleForm({ bot: { handsOff: true } });
  f.part('add').onclick();
  assert.deepEqual(f.part('when').choices.map(([v]) => v), ['mention', 'slack'], 'only where it has an app that hears');
  f.write('words', 'refund');
  f.pick('when', 'slack');
  f.pick('who', 'others');
  f.pick('which', 'both');
  assert.equal(f.part('words').value, 'refund', 'what was typed stays');
  f.write('about', 'late parcels');
  assert.match(f.says(), /When anyone but you writes in a Slack channel[^]*about “late parcels”, as Claude judges it[^]*uses your Claude plan/);
  f.pick('do', 'remind');
  f.pick('later', 'monday');
  await f.send();
  f.part('add').onclick();
  f.write('words', 'refund');
  f.pick('which', 'all');
  f.pick('do', 'reply');
  await f.send();
  assert.match(f.text(), /Write what it should reply/);
  f.write('reply', 'Write to Ana.');
  assert.match(f.says(), /“Write to Ana\.” /, 'no second full stop');
  f.write('reply', 'Write to <i>Ana</i>');
  for (const yes of [false, true]) {
    const done = f.send();
    assert.match(textOf(f.page.$('ask-title')) + textOf(f.page.$('ask-text')), /Start this rule\?[^]*it replies there with “Write to <i>Ana<\/i>”[^]*Everyone in that channel can read it/);
    f.page.$(yes ? 'ask-yes' : 'ask-no').onclick();
    await done;
    assert.equal(f.asked.length, yes ? 2 : 1);
  }
  f.part('add').onclick();
  f.pick('which', 'about');
  f.write('about', 'x');
  f.pick('do', 'pass');
  f.pick('pass', 'b-ledger');
  f.write('job', ' add it up ');
  const done = f.send();
  assert.match(textOf(f.page.$('ask-text')), /passes it on to <b>Ledger<\/b>, to do this: “add it up”/);
  f.page.$('ask-yes').onclick();
  await done;
  assert.deepEqual(f.asked.map(([, body]) => body), [
    { botId: 'b-notes', on: 'channel', app: 'slack', who: 'others', words: ['refund'], about: 'late parcels', do: 'remind', later: 'monday' },
    { botId: 'b-notes', on: 'mention', who: 'anyone', words: [], do: 'reply', reply: 'Write to <i>Ana</i>' },
    { botId: 'b-notes', on: 'mention', who: 'anyone', words: [], about: 'x', do: 'pass', pass: 'b-ledger', job: 'add it up' },
  ]);
});

test('a rule can’t be started where it couldn’t work, and what is wrong with one is said there with nothing lost', async () => {
  const deaf = await ruleForm({ bot: { slackApp: undefined } });
  assert.match(deaf.text(), /To make or change one here, it needs its own Discord app, or its own Slack app/);
  assert.equal(deaf.part('add'), undefined);
  const full = await ruleForm({ triggers: Array.from({ length: 10 }, (_, i) => ({ id: `r${i}`, botId: 'b-notes', kind: 'rule', enabled: false, nextRunAt: null, spec: { on: 'mention', who: 'anyone', words: [], do: 'message' } })) });
  assert.match(full.text(), /10 rules already/);
  assert.equal(full.part('add'), undefined);
  const f = await ruleForm({ rulesPass: false, answer: () => ({ error: 'bad_trigger', message: 'Give each word in plain letters.' }) });
  f.part('add').onclick();
  assert.ok(!f.part('do').choices.some(([v]) => v === 'pass'), 'not where no bot can be passed anything');
  f.write('words', '<b>');
  await f.send();
  assert.match(f.text(), /Give each word in plain letters/);
  assert.equal(f.part('words').value, '<b>');
  assert.doesNotMatch(textOf(f.page.$('saved')), /The rule is on/);
  f.part('cancel').onclick();
  assert.doesNotMatch(f.text(), /<b>|plain letters/);
  const off = await ruleForm({ bot: { handsOff: false } });
  off.part('add').onclick();
  off.pick('do', 'pass');
  assert.match(off.says(), /First turn on “Passes work to your other bots”/);
});

test('a rule that is being made leaves the page with everything else, its question too, and is there again with the next answer', async () => {
  let go;
  let wait = null;
  const f = await ruleForm({ wait: () => wait });
  f.part('add').onclick();
  f.write('words', 'refund');
  f.pick('do', 'reply');
  f.write('reply', 'Write to Ana');
  const done = f.send();
  assert.match(textOf(f.page.$('ask-text')), /refund/);
  wait = new Promise((ok) => { go = ok; });
  f.page.show(false);
  assert.doesNotMatch(textOf(f.page.$('bot-parts')) + textOf(f.page.$('ask-text')), /refund|Ana/);
  assert.equal(f.part('words'), undefined);
  f.page.show(true);
  assert.doesNotMatch(textOf(f.page.$('bot-parts')), /refund|Ana/);
  go();
  await done;
  await settle();
  assert.deepEqual([f.part('words').value, f.part('reply').value], ['refund', 'Write to Ana']);
  assert.deepEqual(f.asked, []);
  // After a sign-in in another tab it is gone for good, whoever that was.
  for (const other of f.browser) other.onmessage?.({ data: 'session' });
  await settle();
  assert.equal(f.part('words'), undefined);
  f.part('add').onclick();
  assert.equal(f.part('words').value, '');
});

/** One that is there already, and a server that puts what is sent in its place under a new id, as the real one does. */
const ruleThere = (spec, more) => ({ id: 'r1', botId: 'b-notes', botName: 'notes', kind: 'rule', enabled: true, nextRunAt: null, missedAt: null, spec: { on: 'mention', who: 'anyone', words: ['refund'], do: 'message', ...spec }, ...more });
async function changing(rule, o = {}) {
  const triggers = [rule];
  let n = 1;
  const f = await ruleForm({ ...o, triggers, answer: o.answer ?? (({ id, enabled, pass, ...spec }) => {
    const at = triggers.findIndex((t) => t.id === id);
    if (at < 0) return { error: 'rule_gone' };
    if (triggers[at].enabled !== enabled) return { error: 'rule_turned' };
    n += 1;
    triggers[at] = { ...triggers[at], id: `r${n}`, spec: { ...spec, ...(pass && { bot: { id: pass, name: 'ledger' } }) } };
    return { ok: true, id: `r${n}` };
  }) });
  const list = () => within(f.page.$('bot-parts')).find((el) => el.className === 'channel-list' && within(el).some((x) => /^(change|on|delete) /.test(x.dataset.key ?? '')));
  const button = (key) => within(f.page.$('bot-parts')).find((el) => el.dataset.key === key);
  const undo = async () => { within(f.page.$('saved')).find((el) => el.textContent === 'Undo').onclick(); await settle(); };
  return { ...f, triggers, list, button, undo };
}

test('a rule is changed in the form it is made in, filled in as it is, and the new one takes its place', async () => {
  const f = await changing(ruleThere({ words: ['refund', '<b>price</b>'], who: 'others' }), { bot: { handsOff: true } });
  f.button('change r1').onclick();
  assert.deepEqual(['when', 'who', 'which', 'words', 'do'].map((key) => f.part(key).value), ['mention', 'others', 'words', 'refund, <b>price</b>', 'message']);
  assert.match(f.text(), /Change this rule/);
  assert.equal(f.list().hidden, true, 'the form has the window to itself');
  // Nothing changed: nothing is sent.
  await f.send();
  assert.deepEqual([f.asked, f.part('words'), f.list().hidden], [[], undefined, false]);
  f.button('change r1').onclick();
  f.write('words', 'invoice');
  await f.send();
  await settle();
  assert.equal(f.page.$('ask').open ?? false, false, 'its owner alone sees what comes of it');
  assert.deepEqual(f.asked, [['/api/rules/change', { id: 'r1', enabled: true, botId: 'b-notes', on: 'mention', who: 'others', words: ['invoice'], do: 'message' }]]);
  assert.match(textOf(f.page.$('saved')), /The rule is changed\.[^]*Undo/);
  assert.match(textOf(f.list()), /“invoice”/);
  assert.doesNotMatch(textOf(f.list()), /refund/);
  await f.undo();
  assert.deepEqual(f.asked.at(-1), ['/api/rules/change', { id: 'r2', enabled: true, botId: 'b-notes', on: 'mention', who: 'others', words: ['refund', '<b>price</b>'], do: 'message' }]);
  assert.match(textOf(f.page.$('saved')), /Put back/);
  assert.ok(f.button('change r3'));
});

test('every kind of rule comes into the form as it was saved, and goes out the same', async () => {
  const words = ['a', 'b'];
  for (const [spec, sends] of [
    [{ on: 'channel', app: 'slack', words: [], do: 'remind', later: 'monday' }, { on: 'channel', app: 'slack', words: [], do: 'remind', later: 'monday' }],
    [{ on: 'channel-about', app: 'slack', words: [], about: 'late parcels' }, { on: 'channel', app: 'slack', words: [], about: 'late parcels', do: 'message' }],
    [{ on: 'mention-about', words, about: 'money', do: 'reply', reply: 'Hi, there' }, { on: 'mention', words, about: 'money', do: 'reply', reply: 'Hi, there' }],
    [{ on: 'channel-pass', app: 'slack', words, do: 'pass', bot: { id: 'b-ledger', name: 'x' }, job: 'add it' }, { on: 'channel', app: 'slack', words, do: 'pass', pass: 'b-ledger', job: 'add it' }],
  ]) {
    const f = await changing(ruleThere(spec), { bot: { handsOff: true } });
    f.button('change r1').onclick();
    f.pick('who', 'others');
    const sending = f.send();
    if (['reply', 'pass'].includes(spec.do)) {
      assert.equal(f.page.$('ask-title').textContent, 'Change this rule?');
      assert.deepEqual(f.asked, [], 'somebody else sees something by it, so it asks');
      f.page.$('ask-yes').onclick();
    }
    await sending;
    await settle();
    assert.deepEqual(f.asked, [['/api/rules/change', { id: 'r1', enabled: true, botId: 'b-notes', who: 'others', ...sends }]]);
  }
});

test('a rule that is off stays off when it is changed, and one that is gone by then is not made again', async () => {
  const off = await changing(ruleThere({}, { enabled: false }));
  off.button('change r1').onclick();
  assert.match(off.says(), /It’s off, and stays off until you turn it on/);
  off.write('words', 'invoice');
  await off.send();
  await settle();
  assert.match(textOf(off.page.$('saved')), /The rule is changed, and still off/);
  assert.equal(off.button('on r2').value, 'off');
  const gone = await changing(ruleThere());
  gone.button('change r1').onclick();
  gone.triggers.length = 0;
  gone.write('words', 'invoice');
  await gone.send();
  await settle();
  assert.match(gone.page.$('notice').textContent, /changed or deleted in the meantime/);
  assert.doesNotMatch(textOf(gone.page.$('saved')), /is changed/);
  // Without an app that hears channels there is nothing to change it to.
  const deaf = await changing(ruleThere(), { bot: { slackApp: undefined } });
  assert.ok(deaf.button('delete r1'));
  assert.equal(deaf.button('change r1'), undefined);
});

test('a rule turned on elsewhere while its change is asked about isn’t changed: what is said goes by that, and it asks again', async () => {
  const f = await changing(ruleThere({}, { enabled: false }));
  f.button('change r1').onclick();
  f.pick('do', 'reply');
  f.write('reply', 'Hello');
  const first = f.send();
  assert.match(textOf(f.page.$('ask-text')), /stays off/);
  f.triggers[0].enabled = true;
  f.page.$('ask-yes').onclick();
  await first;
  await settle();
  assert.match(f.text(), /turned on or off in the meantime/);
  assert.doesNotMatch(f.says(), /stays off/);
  assert.equal(f.part('reply').value, 'Hello', 'what was typed is still there');
  assert.equal(f.triggers[0].id, 'r1');
  const again = f.send();
  assert.equal(f.page.$('ask').open, true);
  assert.doesNotMatch(textOf(f.page.$('ask-text')), /stays off/);
  f.page.$('ask-yes').onclick();
  await again;
  await settle();
  assert.deepEqual(f.asked.map(([, { id, enabled }]) => [id, enabled]), [['r1', false], ['r1', true]]);
  assert.match(textOf(f.page.$('saved')), /The rule is changed\./);
});

test('Undo of a change puts nothing back once the rule was turned on elsewhere, and the list shows that it is on', async () => {
  const f = await changing(ruleThere({ do: 'reply', reply: 'Hello' }, { enabled: false }));
  f.button('change r1').onclick();
  f.pick('do', 'message');
  await f.send();
  await settle();
  f.triggers[0].enabled = true;
  await f.undo();
  assert.match(f.page.$('notice').textContent, /turned on or off in the meantime/);
  assert.doesNotMatch(textOf(f.page.$('saved')), /Put back/);
  assert.deepEqual([f.triggers[0].id, f.triggers[0].spec.do, f.button('on r2').value], ['r2', 'message', 'on']);
});

test('a rule that is being changed leaves the page when it is out of sight, and for good after another sign-in', async () => {
  const f = await changing(ruleThere());
  f.button('change r1').onclick();
  f.page.show(false);
  assert.doesNotMatch(textOf(f.page.$('bot-parts')), /refund/);
  assert.equal(f.part('words'), undefined);
  f.page.show(true);
  await settle();
  assert.equal(f.part('words').value, 'refund');
  for (const other of f.browser) other.onmessage?.({ data: 'session' });
  await settle();
  assert.equal(f.part('words'), undefined);
  assert.equal(f.page.$('bot-tabs').hidden, false);
  for (const other of f.browser) other.onmessage?.({ data: 'ended' });
  assert.equal(f.page.$('bot-tabs').hidden, true, 'nothing to press without somebody signed in');
});

test('a rule that is being made stays when its bot changes meanwhile, and what was chosen is never changed by that', async () => {
  const f = await ruleForm({ bot: { handsOff: true } });
  f.part('add').onclick();
  f.pick('when', 'slack');
  f.pick('do', 'pass');
  f.write('words', 'refund, pri');
  f.write('job', 'Say what they need');
  const before = f.part('words');
  f.bot.checkIns = { on: true, perDay: 2 };
  f.page.show(true);
  await settle();
  assert.notEqual(f.part('words'), before, 'the page of the bot was drawn afresh');
  assert.deepEqual([f.part('words').value, f.part('job').value, f.part('when').value, f.part('do').value], ['refund, pri', 'Say what they need', 'slack', 'pass']);
  f.write('words', 'refund, price');
  // Its Slack app stops and it gets a Discord app: the choice still says Slack, and the server answers.
  Object.assign(f.bot, { slackApp: { id: 'a', version: 2, name: 'O', status: 'broken' }, discordApp: { id: 'd', version: 3, name: 'D', status: 'ok' } });
  f.page.show(true);
  await settle();
  assert.deepEqual([f.part('when').value, f.part('words').value], ['slack', 'refund, price']);
  const sending = f.send();
  f.page.$('ask-yes').onclick();
  await sending;
  assert.deepEqual(f.asked.at(-1)[1], { botId: 'b-notes', on: 'channel', app: 'slack', who: 'anyone', words: ['refund', 'price'], do: 'pass', pass: 'b-ledger', job: 'Say what they need' });
  f.part('add').onclick();
  f.write('words', 'secret');
  for (const other of f.browser) other.onmessage?.({ data: 'session' });
  await settle();
  assert.equal(f.part('words'), undefined, 'not for whoever signs in next');
});

test('a rule’s words and the question that repeats them leave the page at once when it goes out of sight, and wait for a fresh answer', async () => {
  const triggers = [{ id: 'r', botId: 'b-notes', botName: 'notes', kind: 'rule', enabled: true, nextRunAt: null, spec: { on: 'mention', who: 'anyone', words: ['refund'], do: 'message' }, lookedAt: null, failedLooks: 0, missedAt: null }];
  let wait = null;
  const asked = [];
  const page = await open({ state: async () => { await wait; return stateOf('Sam'); }, other: (path) => { asked.push(path); return path === '/api/triggers/list' ? { body: { triggers } } : {}; } });
  await settle();
  openSettings(page);
  const list = () => within(page.$('bot-parts')).find((el) => el.className === 'channel-list');
  const everywhere = () => [page.$('bot-parts'), page.$('part-list'), page.$('ask-text')].map(textOf).join(' ');
  const done = within(list()).find((el) => el.textContent === 'Delete').onclick();
  assert.match(textOf(page.$('ask-text')), /“refund”/);
  assert.match(textOf(list()), /“refund”/);
  let go;
  wait = new Promise((ok) => { go = ok; });
  page.show(false);
  assert.doesNotMatch(everywhere(), /refund|1 on/);
  assert.equal(page.$('ask').open, false);
  page.show(true);
  await settle();
  assert.doesNotMatch(everywhere(), /refund|1 on/, 'not before it is known whose session this is');
  go();
  await done;
  await settle();
  assert.match(textOf(list()), /“refund”/);
  assert.ok(!asked.includes('/api/triggers/delete'), 'leaving is a no');
});

test('looking for mail, reviews and meetings is shown among the plans and in what comes next, and as switched off where archie looks for none', async () => {
  const soon = new Date(Date.now() + 60_000).toISOString();
  const row = (id, spec, more) => ({ id, botId: 'b-notes', botName: 'notes', kind: 'event', enabled: true, nextRunAt: soon, spec: { prompt: `do ${id}`, ...spec }, lookedAt: null, failedLooks: 0, ...more });
  const triggers = [row('m', { what: 'mail', from: 'ana@example.com', word: 'invoice' }, { lookedAt: '2026-02-03T12:00:00Z' }), row('r', { what: 'review' }, { failedLooks: 2 }), row('c', { what: 'meeting', minutes: 15 })];
  const see = async (events) => {
    const page = await open({ state: async () => ({ body: { ...stateOf('Sam').body, events } }), other: (path) => (path === '/api/triggers/list' ? { body: { triggers } } : {}) });
    await settle();
    const coming = textOf(page.$('coming-list'));
    openSettings(page);
    page.$('tab-plans').onclick();
    return { coming, plans: textOf(page.$('plans-list')), top: page.$('plans-wakes').textContent };
  };
  const on = await see(true);
  assert.match(on.plans, /do m[^]*When new mail from ana@example\.com with “invoice” in its subject arrives in your Gmail[^]*Last looked [^]*looks every 5 minutes/);
  assert.match(on.plans, /do r[^]*review[^]*Can’t look right now\. It hasn’t worked yet/);
  assert.match(on.plans, /do c[^]*15 minutes before/);
  assert.match(on.coming, /mail from ana@example\.com/);
  assert.notEqual(on.top, '');
  const off = await see(false);
  assert.match(off.plans, /do m[^]*Switched off here for now/);
  assert.doesNotMatch(off.plans, /Last looked|Can’t look/);
  assert.doesNotMatch(off.coming, /mail/);
  assert.doesNotMatch(off.top, /mail|review|meeting/);
});

test('home shows what comes next, soonest first, leads to that bot’s plans, and is empty when the page is left or signed out', async () => {
  const bots = [{ id: 'b1', name: 'owl', displayName: 'Owl', job: 'x', ready: true }, { id: 'b2', name: 'fox', job: 'x', ready: true }];
  const at = (hours) => new Date(Date.now() + hours * 3_600_000).toISOString();
  const triggers = [
    { id: '1', botId: 'b1', kind: 'watch', enabled: true, nextRunAt: at(0.1), spec: { url: 'https://shop.example/a', intervalMinutes: 30 } },
    { id: '2', botId: 'b1', kind: 'schedule', enabled: true, nextRunAt: at(200), spec: { when: 'x', prompt: 'the later one' } },
    { id: '3', botId: 'b2', kind: 'task', enabled: true, nextRunAt: at(100), spec: { prompt: 'the sooner one' } },
    { id: '4', botId: 'b2', kind: 'schedule', enabled: false, nextRunAt: at(1), spec: { prompt: 'paused' } },
    { id: '5', botId: 'b9', botName: 'fox', kind: 'schedule', enabled: true, nextRunAt: at(1), spec: { prompt: 'of no bot here' } },
  ];
  const answers = { state: async () => ({ body: { ...stateOf('Ann').body, bots } }), other: (path) => (path === '/api/triggers/list' ? { body: { triggers } } : {}) };
  const page = await open(answers);
  await settle();
  const rows = () => page.$('coming-list').children;
  const says = () => rows().map((li) => within(li).find((el) => el.className === 'name').textContent);
  assert.deepEqual([page.$('coming').hidden, says()], [false, ['the sooner one', 'the later one', 'Watches shop.example']]);
  assert.match(textOf(rows()[2]), /Owl, every 30 minutes/);
  rows()[0].children[0].onclick();
  assert.deepEqual([page.$('plans').hidden, page.$('plans-title').textContent, page.$('sheet').open], [false, 'What fox does by itself', false]);
  assert.match(textOf(page.$('plans-list')), /the sooner one[^]*paused[^]*Paused/);
  assert.doesNotMatch(textOf(page.$('plans-list')), /the later one|of no bot here/);

  page.$('to-home').onclick();
  page.show(false);
  assert.deepEqual([page.$('coming').hidden, rows().length], [true, 0], 'somebody else may be at the screen next');
  page.show(true);
  await settle();
  assert.equal(rows().length, 3);
  answers.state = async () => signedOut;
  await page.$('logout').onclick();
  await settle();
  assert.deepEqual([page.$('coming').hidden, rows().length], [true, 0]);
});

test('home shows nothing that comes next while it is not known whose session it is, or of another account’s bot with the same name', async () => {
  const mine = [{ id: 'mine', name: 'owl', job: 'x', ready: true }];
  const wake = (botId, host) => [{ id: `t-${botId}`, botId, botName: 'owl', kind: 'watch', enabled: true, nextRunAt: new Date(Date.now() + 60_000).toISOString(), spec: { url: `https://${host}/`, intervalMinutes: 30, prompt: `words of ${botId}` } }];
  let triggers = wake('mine', 'mine.example');
  const good = async () => ({ body: { ...stateOf('Ann').body, bots: mine } });
  const answers = { state: good, other: (path) => (path === '/api/triggers/list' ? { body: { triggers } } : {}) };
  const page = await open(answers);
  await settle();
  const rows = () => page.$('coming-list').children;
  assert.match(textOf(rows()[0]), /words of mine/);

  answers.state = async () => ({ status: 500, body: { error: 'failed' } });
  await refresh(page);
  await settle();
  assert.deepEqual([page.$('coming').hidden, rows().length], [true, 0], 'the triggers were answered, the account was not');
  answers.state = good;
  await refresh(page);
  await settle();
  assert.equal(rows().length, 1);

  triggers = wake('theirs', 'theirs.example');
  await refresh(page);
  await settle();
  assert.deepEqual([page.$('coming').hidden, rows().length], [true, 0]);
  assert.doesNotMatch(textOf(page.$('rail-bots')), /theirs|mine\.example/);
});

test('what all bots know has a page of its own, which home and a mark in the side list lead to', async () => {
  let memory = stateOf('Ann').body.memory;
  const page = await open({ state: async () => ({ body: { ...stateOf('Ann').body, memory } }) });
  await settle();
  page.document.querySelectorAll = (q) => (q === 'main > section' ? ['home', 'know', 'settings'].map((id) => { const el = page.$(id); el.id = id; return el; }) : []);
  page.$('to-home').onclick();
  const rows = () => page.$('known-list').children;
  assert.deepEqual([page.$('know-waits').hidden, page.$('know').hidden, rows().length], [false, true, 2]);
  assert.match(textOf(rows()[0]), /notes suggests something to remember.*Ann is loud/);
  assert.match(textOf(rows()[1]), /One thing about you.*Ann is tall/);
  rows()[0].children[0].onclick();
  assert.deepEqual([page.$('know').hidden, page.$('home').hidden, page.$('memory').hidden], [false, true, false]);
  page.walk(-1);
  assert.deepEqual([page.$('know').hidden, page.$('home').hidden], [true, false]);

  memory = { facts: [], suggestions: [] };
  await refresh(page);
  assert.deepEqual([page.$('know-waits').hidden, rows().length], [true, 1]);
  assert.match(textOf(rows()[0]), /Nothing yet/);
  page.show(false);
  assert.deepEqual([page.$('known').hidden, page.$('know-waits').hidden, rows().length], [true, true, 0]);
});

test('with as many bots as one may have, the side list offers no new one', async () => {
  const page = await open({ state: async () => ({ body: { ...stateOf('Ann').body, maxBots: 1 } }) });
  assert.equal(page.$('to-make').hidden, true);
});

test('the owner of this archie can always make one more', async () => {
  const words = (el) => [el.textContent, ...(el.children ?? []).map(words)].join(' ');
  const page = await open({ state: async () => ({ body: { ...stateOf('Ann').body, maxBots: null } }) });
  assert.equal(page.$('to-make').hidden, false);
  assert.match(words(page.$('bots')), /Room for more/);
});

test('Tools opens also when the tools could not be looked up', async () => {
  const page = await open({ state: async () => stateOf('Ann'), tools: async () => ({ status: 500, body: { error: 'failed' } }) });
  await settle();
  assert.equal(page.$('to-tools').hidden, false);
  page.$('to-tools').onclick();
  assert.deepEqual([page.$('tools').hidden, page.$('tools-retry').hidden, page.$('available').hidden, page.$('connected').hidden, page.$('tool-none').hidden], [false, false, true, true, true]);
  assert.match(page.$('tools-text').textContent, /couldn’t look up/);
});

test('a tool’s window opens from its row, closes back to it, and goes with the tool', async () => {
  const server = { tools: [structuredClone(docs), { ...structuredClone(docs), name: 'wiki', url: 'https://wiki.example/mcp', bots: [] }] };
  const { page, answers, find } = await openTools(server);
  const rows = () => page.$('tool-list').children.map((li) => textOf(li).replace(/\s+/g, ' ').trim());
  assert.deepEqual(rows(), ['docs Used by notes', 'wiki No bot uses it yet']);
  const start = page.at();
  openTool(page, 'wiki');
  assert.deepEqual([page.$('sheet').open, page.$('sheet-title').textContent, page.$('tool-parts').children.map((el) => el.hidden)], [true, 'wiki', [true, false]]);
  assert.equal(page.at(), start + 1);
  page.$('sheet-close').onclick();
  assert.deepEqual([page.$('sheet').open, page.at(), page.$('tools').hidden], [false, start, false]);
  page.walk(1);
  assert.deepEqual([page.$('sheet').open, page.$('sheet-title').textContent], [true, 'wiki'], 'Forward');
  await refresh(page);
  assert.equal(page.$('sheet').open, true, 'a look at the server closes nothing');

  answers.change = () => { server.tools = server.tools.slice(0, 1); return {}; };
  await within(page.$('tool-parts').children[1]).find((el) => el.textContent === 'Yes, disconnect it').onclick();
  await settle();
  assert.deepEqual([page.$('sheet').open, page.at(), rows()], [false, start, ['docs Used by notes']]);
  assert.ok(find((e) => e.textContent === 'Disconnect'));
});

test('a look that fails keeps the window of a tool and what is typed for a new one', async () => {
  const { page, answers } = await openTools({ tools: [structuredClone(docs)] });
  pickOwn(page);
  page.$('tool-name').value = 'mine';
  answers.tools = () => ({ status: 500, body: { error: 'failed' } });
  await refresh(page);
  assert.deepEqual([page.$('sheet').open, page.$('tool-new').hidden, page.$('tool-name').value], [true, false, 'mine']);
  assert.match(page.$('sheet-note').textContent, /couldn’t look up/);
  page.$('sheet-close').onclick();
  answers.tools = () => ({ body: { open: true, tools: [structuredClone(docs)] } });
  await refresh(page);
  pickOwn(page);
  assert.equal(page.$('tool-name').value, 'mine');
});

test('a tool is added to a bot from its window after a question, for that very tool and bot, and removed there', async () => {
  const { page, now, calls, answers } = await withTools({ tools: [DOCS], bots: [{ id: 'b1', name: 'owl', displayName: 'Owl', job: 'x', ready: true }, { id: 'b2', name: 'cat', displayName: 'Cat', job: 'x', ready: true }] });
  page.$('to-tools').onclick();
  await settle();
  openTool(page, 'docs');
  const its = (ok) => within(page.$('tool-parts')).find(ok);
  const adds = () => its((e) => e.ariaLabel === 'Add it to a bot');
  const add = async (yes, meanwhile) => { const el = adds(); el.value = 'b2'; const done = el.onchange(); assert.equal(page.$('ask').open, true, 'it asks first'); meanwhile?.(); if (yes !== null) page.$(yes ? 'ask-yes' : 'ask-no').onclick(); await done; await settle(); };
  assert.deepEqual(adds().choices, [['b1', 'Owl'], ['b2', 'Cat']]);
  await add(false);
  assert.deepEqual(calls, [], 'no is no');
  await add(true, () => { now.tools[0].mark = 'c1.2'; }); // signed in again elsewhere: it looks the same
  assert.deepEqual(calls, []);
  assert.match(page.$('notice').textContent, /^Nothing was saved: your tools changed/);
  await add(true);
  assert.deepEqual(calls, [['enable', { name: 'docs', bot: 'cat', id: 'b2', mark: 'c1.2' }]]);
  assert.match(page.$('notice').textContent, /^Cat can use docs from its next message/);
  assert.deepEqual(adds().choices, [['b1', 'Owl']]);
  assert.match(textOf(page.$('tool-list')), /Used by Cat/);
  await its((e) => e.ariaLabel === 'Remove: Cat').onclick();
  await settle();
  assert.deepEqual(calls.at(-1), ['disable', { name: 'docs', bot: 'cat' }]);
  assert.match(page.$('notice').textContent, /^Cat can’t use docs any more/);
  assert.match(textOf(page.$('tool-list')), /No bot uses it yet/);

  calls.length = 0;
  await add(null, () => page.$('to-home').onclick());
  assert.deepEqual([calls, page.$('ask').open], [[], false], 'leaving the page is a no');

  now.open = false;
  now.tools[0].bots = ['owl'];
  answers.state = () => { const s = stateOf('Sam'); s.body.bots = [{ id: 'b1', name: 'owl', displayName: 'Owl', job: 'x', ready: true }]; return s; };
  page.$('to-tools').onclick();
  await refresh(page);
  assert.ok(!adds() && its((e) => e.ariaLabel === 'Remove: Owl'), 'when tools aren’t open to them it can only be taken away');
});

test('a tool that was just connected shows who may use it, in place of the form', async () => {
  const server = { tools: [] };
  const { page, answers } = await openTools(server);
  answers.tools = () => ({ body: { open: true, tools: structuredClone(server.tools), presets: PICKS } });
  await refresh(page);
  const start = page.at();
  pickTool(page, 'GitHub');
  page.$('tool-key').value = 'a-long-enough-key';
  answers.change = () => { server.tools = [{ name: 'github', url: PICKS[1].url, auth: 'key', state: 'ready', bots: [] }]; return {}; };
  page.$('tool-form').onsubmit({ preventDefault() {} });
  await settle();
  assert.deepEqual([page.$('sheet-title').textContent, page.$('tool-new').hidden, page.$('tool-parts').hidden, page.at()], ['GitHub', true, false, start + 1]);
  assert.match(page.$('notice').textContent, /Now add it to a bot/);
  page.$('sheet-close').onclick();
  assert.deepEqual([page.$('sheet').open, page.at()], [false, start]);
});

test('back from a sign-in on a tool’s page: its window, or the form when it was not connected', async () => {
  const tool = { name: 'linear', url: PICKS[0].url, auth: 'sign_in', state: 'ready', bots: [] };
  for (const [tools, more, title, at = 'linear'] of [[[tool], {}, 'Linear'], [[], { search: '?problem=tool_denied' }, 'Connect Linear', 'linear known'], [[], { search: '?problem=tool_denied' }, 'Connect your own'], [[{ ...tool, state: 'sign_in_again' }], { search: '?problem=tool_denied' }, 'Linear']]) {
    const page = await open({ hash: '#tools', ...more, kept: { 'at-tool': at }, state: () => stateOf('Sam'), tools: () => ({ body: { open: true, tools: structuredClone(tools), presets: PICKS } }) });
    await settle();
    assert.deepEqual([page.$('sheet').open, page.$('sheet-title').textContent], [true, title]);
    if (title.startsWith('Connect')) assert.equal(page.$('tool-url').value, at === 'linear' ? '' : PICKS[0].url, 'one of their own by that name was at another address');
    assert.notEqual(page.$('notice').textContent, '');
    page.$('sheet-close').onclick();
    assert.deepEqual([page.$('sheet').open, page.$('tools').hidden], [false, false]);
  }
});

test('Settings leads to the Claude account, to each bot’s own apps, and out', async () => {
  const app = { id: 'a', version: 1, name: 'Owl', status: 'ok', permissions: {} };
  const state = () => { const s = stateOf('Sam'); s.body.bots = [{ id: 'b1', name: 'owl', job: 'x', ready: true, slackApp: { ...app, status: 'broken' }, discordApp: app }, { id: 'b2', name: 'cat', job: 'x', ready: true }, { id: 'b3', name: 'new', job: 'x', ready: false }]; return s; };
  const page = await open({ state });
  await settle();
  page.$('to-account').onclick();
  const start = page.at();
  assert.equal(page.$('claude-status').textContent, 'Your Claude plan');
  const rows = page.$('account-bots').children;
  assert.deepEqual(rows.map((li) => within(li).find((el) => el.className === 'status').textContent), ['Discord: its own app. Slack: needs a new token', 'On the shared archie']);
  page.$('to-claude').onclick();
  assert.deepEqual([page.$('sheet').open, page.$('account-claude').hidden, page.$('sheet-title').textContent], [true, false, page.$('claude-title').textContent]);
  await refresh(page);
  assert.equal(page.$('sheet').open, true, 'checking it again leaves it open');
  page.$('sheet-close').onclick();
  assert.deepEqual([page.$('sheet').open, page.at(), page.$('account').hidden], [false, start, false]);
  within(rows[0]).find((el) => el.onclick).onclick();
  assert.deepEqual([page.$('settings').hidden, page.$('sheet-title').textContent], [false, 'Its own Slack app'], 'to the app that needs them');
  page.walk(-1);
  page.$('leave-delete').onclick();
  assert.equal(page.$('delete').hidden, false);
  assert.deepEqual([page.$('logout').hidden, page.$('to-delete').hidden], [true, true]);
});

test('Settings: a shared folder is made with ticks for the bots, changed one tick at a time, and deleted after a question', async () => {
  const sent = [];
  let folders = [];
  let bots = [{ id: 'b1', name: 'scout', job: 'x', ready: true }, { id: 'b2', name: 'minutes', job: 'x', ready: true }, { id: 'b3', name: 'half', job: 'x', ready: false }];
  const page = await open({ state: () => { const s = stateOf('Sam'); Object.assign(s.body, { bots, folders, maxBots: 3 }); return s; },
    other: async (path, body) => { if (path.startsWith('/api/folders')) sent.push([path, body]); if (path === '/api/folders') folders = [{ id: 'f1', name: body.name, bots: body.bots, deleting: false }]; return {}; } });
  await settle();
  page.$('to-account').onclick();
  const rows = () => page.$('folder-list').children.map((li) => within(li).filter((el) => ['name', 'status'].includes(el.className)).map((el) => el.textContent));
  const press = (i) => within(page.$('folder-list').children[i]).find((el) => el.onclick).onclick();
  const box = () => within(page.$('account-folder'));
  page.$('account-folder').querySelectorAll = (which) => box().filter((el) => which === 'input' && el.type === 'checkbox');
  const button = (label) => box().find((el) => el.onclick && el.textContent === label);
  const ticks = () => box().filter((el) => el.type === 'checkbox');
  assert.deepEqual(rows(), [['New shared folder', 'You pick the bots that may use it']]);

  press(0);
  assert.deepEqual([page.$('sheet').open, page.$('account-folder').hidden, page.$('tool-parts').hidden, page.$('sheet-title').textContent], [true, false, true, 'New shared folder']);
  page.$('sheet-close').onclick();
  assert.equal(page.$('sheet').open, false);
  page.walk(1);
  assert.deepEqual([page.$('sheet').open, page.$('sheet-title').textContent], [true, 'New shared folder'], 'Forward');
  assert.deepEqual(ticks().map((t) => [t.value, !!t.checked]), [['b1', false], ['b2', false]], 'bots that are ready, and none is ticked');
  assert.match(textOf(page.$('account-folder')), /the others read[\s\S]*no bot can open it/);
  box().find((el) => el.id === 'folder-name').value = ' plans ';
  ticks()[0].checked = true;
  await refresh(page);
  assert.equal(ticks()[0].checked, true, 'a look at the server leaves what they are filling in');
  await box().find((el) => el.onsubmit).onsubmit({ preventDefault() {} });
  assert.deepEqual(sent.pop(), ['/api/folders', { name: 'plans', bots: ['b1'] }]);
  assert.equal(page.$('sheet').open, false);
  assert.match(textOf(page.$('saved')).trim(), /^plans is made\./);
  await refresh(page);
  assert.match(textOf(page.$('saved')), /plans is made/, 'a look at the server leaves it there');
  assert.deepEqual(rows()[0], ['plans', 'scout']);

  press(0);
  assert.deepEqual(ticks().map((t) => t.checked), [true, false]);
  folders = [{ ...folders[0], bots: ['b1', 'b2'] }];
  // Letting one in is asked first, with what it means. A no leaves the tick off, and nothing is sent.
  const turn = async (i, checked, answer) => { ticks()[i].checked = checked; const turning = ticks()[i].onchange({ target: { checked } }); await settle(); if (answer) { assert.deepEqual([page.$('ask').open, sent.length], [true, 0]); page.$(answer).onclick(); } await turning; await settle(); };
  folders = [{ ...folders[0], bots: ['b1'] }];
  await turn(1, true, 'ask-no');
  assert.deepEqual([ticks().map((t) => t.checked), sent.length], [[true, false], 0]);
  folders = [{ ...folders[0], bots: ['b1', 'b2'] }];
  const asks = turn(1, true, 'ask-yes');
  await asks;
  assert.match(textOf(page.$('ask-text')), /can read, add, change and delete everything[^]*no bot can open it/);
  assert.deepEqual(sent.pop(), ['/api/folders/bot', { id: 'f1', bot: 'b2', on: true }]);
  assert.deepEqual(ticks().map((t) => t.checked), [true, true]);
  assert.equal(page.$('notice').textContent, 'Saved. minutes can use this folder.');
  folders = [{ ...folders[0], bots: ['b1'] }];
  await turn(1, false);
  assert.deepEqual(sent.pop(), ['/api/folders/bot', { id: 'f1', bot: 'b2', on: false }], 'taking one out isn’t asked');
  assert.equal(page.$('notice').textContent, 'Saved. minutes can’t use this folder any more.');
  folders = [{ ...folders[0], bots: ['b1', 'b2'] }];
  await refresh(page);
  button('Delete this folder').onclick();
  assert.equal(sent.length, 0, 'it asks first');
  button('Keep it').onclick();
  assert.equal(button('Yes, delete it'), undefined);
  button('Delete this folder').onclick();
  folders = [{ ...folders[0], deleting: true }];
  await button('Yes, delete it').onclick();
  assert.deepEqual(sent.pop(), ['/api/folders/delete', { id: 'f1' }]);
  assert.deepEqual([rows()[0], ticks().length], [['plans', 'Its files aren’t deleted yet'], 0]);
  folders = [];
  await button('Delete them now').onclick();
  assert.deepEqual([sent.pop()[0], page.$('sheet').open], ['/api/folders/delete', false]);

  bots = bots.slice(0, 1);
  await refresh(page);
  assert.equal(page.$('account-folders').hidden, true, 'nothing to share with one bot');
  bots = [{ id: 'b1', name: 'scout', job: 'x', ready: true }];
  folders = [{ id: 'f2', name: 'secret-plans', bots: ['b1'], deleting: false }];
  await refresh(page);
  press(0);
  await page.$('logout').onclick();
  assert.doesNotMatch(['folder-list', 'account-folder', 'sheet-title'].map((id) => textOf(page.$(id))).join(), /secret/);
});

test('before there is a bot, signing out and deleting are around the page', async () => {
  const page = await open({ state: () => { const s = stateOf('Sam'); s.body.bots = []; return s; } });
  await settle();
  assert.deepEqual(['logout', 'logout-all', 'to-delete'].map((id) => page.$(id).hidden), [false, false, false]);
});

/** An archie whose owner may chat on the page. asked: what the page asked of the chat; said: what the next look at it finds. */
function chatty(more = {}) {
  const asked = [];
  const chat = { asked, said: { messages: [], whole: true, since: 's1', waiting: false } };
  const answers = {
    state: () => { const s = stateOf('Sam'); s.body.chat = true; s.body.bots = [{ id: 'b1', name: 'notes', displayName: 'Nora', job: 'x', ready: true }, { id: 'b2', name: 'news', job: 'x', ready: true }, { id: 'b3', name: 'half', job: 'x', ready: false }]; return s; },
    other: async (path, sent) => {
      if (!path.startsWith('/api/chat')) return {};
      asked.push([path.slice('/api/chat'.length), sent]);
      return more[path] ? more[path](sent) : { body: path === '/api/chat' ? chat.said : {} };
    },
  };
  return Object.assign(chat, { answers });
}
const message = (id, text, more = {}) => ({ id, bot: 'b1', mine: false, text, buttons: [], at: '2026-12-27T10:00:00.000Z', ...more });
const chatWith = async (page, nth = 0) => { within(page.$('bots')).filter((el) => el.className === 'open')[nth].onclick(); await settle(); };
const type = (page, text) => { page.$('chat-text').value = text; page.$('chat-text').oninput(); };
const sendIt = async (page) => { page.$('chat-form').onsubmit({ preventDefault() {} }); await settle(); };

const SENT = { id: 'p1', title: 'Soup', url: 'https://www.food.example/soup?a=1', text: 'Boil water.\nAdd salt.' };

test('a page from the browser extension waits above the box, can be read there, and goes with one message', async () => {
  let answer = { status: 502, body: { error: 'failed' } };
  const chat = chatty({ '/api/chat/send': () => answer });
  chat.answers.posted = [];
  const page = await open(chat.answers);
  await settle();
  for (const [data, more] of [[{ archiePage: SENT }, { source: {} }], [{ archiePage: SENT }, { origin: 'https://evil.example' }], [{ archiePage: { ...SENT, url: 'javascript:alert(1)' } }], [{ archiePage: { ...SENT, text: ' ' } }], [{ archiePage: { ...SENT, id: 4 } }], [{ other: 1 }], [null]]) page.hear(data, more);
  assert.deepEqual([chat.answers.posted, page.$('notice').textContent, page.kept.size], [[], '', 0], 'from this window only, and only a page');
  page.hear({ archiePage: SENT });
  assert.deepEqual(chat.answers.posted, [[{ archiePageTaken: 'p1' }, 'https://archie.test']]);
  assert.match(page.$('notice').textContent, /Pick the bot to send “Soup” to/, 'there are two');
  assert.equal(page.kept.size, 0);
  assert.deepEqual(chat.asked, [], 'nothing goes to a bot by itself');
  await chatWith(page);
  assert.equal(page.$('chat-page').hidden, false);
  assert.match(textOf(page.$('chat-page')), /Soup.*The page on food\.example\. See what is sent.*https:\/\/www\.food\.example\/soup\?a=1\n\nBoil water\.\nAdd salt\./s);
  assert.deepEqual(page.$('chat-quick').children.map((b) => b.textContent), ['Sum this up', 'What matters most here?', 'Explain it simply']);
  type(page, 'what is this?');
  await sendIt(page);
  assert.equal(page.$('chat-page').hidden, false, 'it didn’t get there: the page is still here for the next try');
  answer = { body: { id: '7' } };
  chat.said.messages = [message('7', 'what is this?', { mine: true, page: { title: 'Soup', url: SENT.url, part: true } })];
  await sendIt(page);
  const { title, url, text } = SENT;
  assert.deepEqual(chat.asked.filter(([x]) => x === '/send').map(([, body]) => JSON.parse(JSON.stringify(body))), Array(2).fill({ bot: 'b1', text: 'what is this?', page: { title, url, text } }));
  assert.equal(page.$('chat-page').hidden, true);
  const link = within(page.$('chat-log')).find((el) => el.href);
  assert.deepEqual([link.href, link.textContent, link.rel], [SENT.url, 'Soup', 'noopener noreferrer']);
  assert.match(textOf(page.$('chat-log')), /With part of/);
  page.hear({ archiePage: SENT });
  assert.equal(page.$('chat-page').hidden, true, 'the same one is not taken twice');
  type(page, 'and now?');
  await sendIt(page);
  assert.equal(chat.asked.filter(([x]) => x === '/send').at(-1)[1].page, undefined);
});

test('a sent page goes straight to the only bot, can be left out, and is gone after signing out', async () => {
  const chat = chatty();
  const { state } = chat.answers;
  chat.answers.state = () => { const s = state(); s.body.bots.length = 1; return s; };
  const page = await open(chat.answers);
  await settle();
  page.hear({ archiePage: { ...SENT, part: true, cut: true } });
  await settle();
  assert.equal(page.$('chat').hidden, false);
  assert.match(textOf(page.$('chat-page')), /The part you selected on food\.example, only the beginning\./);
  within(page.$('chat-page')).find((el) => el.onclick).onclick();
  assert.equal(page.$('chat-page').hidden, true);
  page.hear({ archiePage: { ...SENT, id: 'p2' } });
  await settle();
  assert.equal(page.$('chat-page').hidden, false);
  await page.$('logout').onclick();
  await settle();
  assert.deepEqual([page.$('chat-page').hidden, page.$('chat-page').children.length], [true, 0]);
});

test('the address and text that are shown are the very ones the server keeps', async () => {
  const chat = chatty();
  const page = await open(chat.answers);
  await settle();
  const raw = { id: 'p3', title: ' A\n title ', url: `https://me:secret@food.example/a?q=${'x'.repeat(2000)}#y`, text: ` ${'z'.repeat(PAGE_MOST + 5)}` };
  page.hear({ archiePage: raw });
  await chatWith(page);
  const text = textOf(page.$('chat-page'));
  assert.ok(text.includes(`https://food.example/a\n\n${'z'.repeat(PAGE_MOST)}`));
  assert.doesNotMatch(text, /secret|\?q=/);
  type(page, 'hi');
  await sendIt(page);
  const sent = JSON.parse(JSON.stringify(chat.asked.find(([x]) => x === '/send')[1].page));
  assert.deepEqual([sent, sent.title, sent.cut], [tidyPage(sent), 'A title', true], 'the server, which goes by the same, changes nothing more');
});

test('a sent page waits for the sign-in; without the chat it goes nowhere, and that is said', async () => {
  const signedOut = { status: 401, body: { error: 'signed_out' } };
  const page = await open({ state: () => signedOut });
  await settle();
  page.hear({ archiePage: SENT });
  await settle();
  assert.match(page.$('welcome-text').textContent, /Your page is here\. Sign in first/);
  const chat = chatty();
  const back = await open({ ...chat.answers, kept: Object.fromEntries(page.kept) });
  await settle();
  assert.match(back.$('notice').textContent, /Pick the bot to send “Soup” to/);
  assert.equal(back.kept.size, 0);
  const guest = await open({ state: () => stateOf('Ann'), kept: Object.fromEntries(page.kept) });
  await settle();
  assert.match(guest.$('notice').textContent, /Only the person who runs this archie can send a page/);
  assert.deepEqual([guest.kept.size, guest.$('chat-page').children.length], [0, 0]);
});

test('the chat: Stop is there while the bot works on something, for that alone, and says when it was pressed', async () => {
  let fails = false;
  const chat = chatty({ '/api/chat/stop': () => (fails ? { status: 502, body: { error: 'failed' } } : { body: {} }) });
  const stops = () => chat.asked.filter(([path]) => path === '/stop').map(([, sent]) => sent);
  const page = await open(chat.answers);
  await chatWith(page);
  const [row, stop] = [page.$('chat-stopping'), page.$('chat-stop')];
  assert.equal(row.hidden, true);
  const look = async (said) => { Object.assign(chat.said, said); page.clock(); await settle(); };
  await look({ waiting: true, run: null });
  assert.equal(row.hidden, true, 'not taken in yet: nothing to stop');
  await look({ run: 'r1', stopping: false });
  assert.deepEqual([row.hidden, stop.textContent], [false, 'Stop']);
  fails = true;
  stop.onclick(); await settle();
  assert.deepEqual([stop.textContent, page.$('chat-problem').textContent], ['Stop', 'We couldn’t tell if that arrived. If it goes on, press Stop again.']);
  fails = false;
  stop.onclick(); await settle();
  assert.deepEqual([stop.textContent, stop.ariaDisabled, page.$('chat-problem').textContent], ['Stopping…', 'true', ''], 'also while the next look doesn’t know it yet');
  stop.onclick(); await settle();
  assert.deepEqual(stops(), [{ bot: 'b1', run: 'r1' }, { bot: 'b1', run: 'r1' }], 'pressed again it asks nothing');
  await look({ run: 'r2', stopping: false });
  assert.deepEqual([row.hidden, stop.textContent, stop.ariaDisabled], [false, 'Stop', 'false'], 'the next message');
  page.$('chat-log').focus = () => { page.document.activeElement = page.$('chat-log'); };
  page.document.activeElement = stop;
  await look({ waiting: false, run: null, messages: [message('11', 'Stopped. I may have done part of it already.')] });
  assert.equal(row.hidden, true);
  assert.ok(page.document.activeElement === page.$('chat-log'), 'the keyboard is somewhere that is still there');
  assert.equal(page.$('chat-quick').hidden, true, 'nothing to tell more about');
});

test('Edit on a card puts its texts in a form in that card; saving asks for a new card, and what is wrong is said at its field', async () => {
  let said = { body: { errors: { b: 'This can’t be empty.' } } };
  let fields = { body: { fields: [{ id: 'a', label: 'title', value: 'Old' }, { id: 'b', label: 'text', value: '<b>two\nlines' }] } };
  const chat = chatty({ '/api/chat/edit': () => fields, '/api/chat/change': () => said });
  const buttons = [{ action: 'tool:ok:1', label: 'Allow once', style: 'primary' }, { action: 'tool:edit:1', label: 'Edit' }, { action: 'tool:no:1', label: 'Decline' }];
  chat.said.messages = [message('4', 'Allow this?', { bot: null, buttons })];
  const page = await open(chat.answers);
  await chatWith(page);
  const all = () => within(page.$('chat-log'));
  const button = (label) => all().find((el) => el.textContent === label && el.onclick);
  const form = () => all().find((el) => el.className === 'change');
  const texts = () => within(form()).filter((el) => el.rows === 1);
  const row = () => all().find((el) => el.className === 'row' && within(el).some((k) => k.textContent === 'Allow once'));
  const to = (path) => chat.asked.filter(([x]) => x === path).map(([, body]) => body);
  const save = async () => { form().onsubmit({ preventDefault() {} }); await settle(); };

  fields = { status: 400, body: { error: 'no_such_button' } };
  await button('Edit').onclick();
  assert.ok(!form() && !row().hidden, 'that question is over');
  fields = { body: { fields: [{ id: 'a', label: 'title', value: 'Old' }, { id: 'b', label: 'text', value: '<b>two\nlines' }] } };
  await button('Edit').onclick();
  assert.deepEqual(to('/edit').at(-1), { message: '4', action: 'tool:edit:1' });
  assert.deepEqual(texts().map((el) => el.value), ['Old', '<b>two\nlines']);
  assert.ok(row().hidden, 'Allow is not there meanwhile: it would send the old text');
  assert.match(textOf(form()), /title[^]*text[^]*Saving sends nothing yet/);
  button('Cancel').onclick();
  assert.ok(!form() && !row().hidden);
  assert.deepEqual(to('/change'), []);

  await button('Edit').onclick();
  texts()[0].value = 'New';
  texts()[1].value = '';
  await save();
  assert.deepEqual(to('/change'), [{ message: '4', action: 'tool:edit:1', values: { a: 'New', b: '' } }]);
  assert.match(textOf(form()), /This can’t be empty/);
  assert.equal(texts()[0].value, 'New', 'what was typed stays');
  said = { status: 500, body: {} };
  await save();
  assert.match(textOf(form()), /couldn’t tell if that was saved/);
  assert.doesNotMatch(textOf(form()), /This can’t be empty/);
  said = { body: { changed: false } };
  await save();
  assert.ok(!form() && !row().hidden, 'nothing changed: the card still counts');

  await button('Edit').onclick();
  said = { body: { changed: true } };
  chat.said = { messages: [message('4', 'You changed this request.', { bot: null }), message('5', 'Allow New?', { bot: null, buttons: buttons.map((b) => ({ ...b, action: b.action.replace('1', '2') })) })], whole: false, since: 's2', waiting: false };
  await save();
  page.clock();
  await settle();
  assert.match(textOf(page.$('chat-log')), /You changed this request[^]*Allow New\?/);
  assert.ok(!form());
  assert.deepEqual(to('/press'), []);
});

test('"Don\'t ask again" says in the card what will not be asked, and for how long; only Yes there does it', async () => {
  let said = { body: { made: 'many' } };
  const chat = chatty({ '/api/chat/always': () => ({ body: { covers: 'words', says: ['It may use <b>x</b>.', 'It still asks.'], days: [{ id: '30', label: '30 days' }, { id: '1', label: '1 day' }] } }), '/api/chat/stand': () => said });
  chat.said.messages = [message('4', 'Allow this?', { bot: null, buttons: [{ action: 'tool:ok:1', label: 'Allow once', style: 'primary' }, { action: 'tool:always:1', label: 'Don\'t ask again' }, { action: 'tool:no:1', label: 'Decline' }] })];
  const page = await open(chat.answers);
  await chatWith(page);
  const all = () => within(page.$('chat-log'));
  const button = (label) => all().find((el) => el.textContent === label && el.onclick);
  const form = () => all().find((el) => el.className === 'change');
  const to = (path) => chat.asked.filter(([x]) => x === path).map(([, body]) => body);
  const yes = async () => { form().onsubmit({ preventDefault() {} }); await settle(); };
  await button('Don\'t ask again').onclick();
  assert.match(textOf(form()), /It may use <b>x<\/b>\.[^]*It still asks\.[^]*For how long\?[^]*30 days/);
  assert.deepEqual(within(form()).find((el) => el.id === 'always-4').choices, [['30', '30 days'], ['1', '1 day']]);
  button('Cancel').onclick();
  assert.ok(!form());
  assert.deepEqual(to('/stand'), [], 'looking at it does nothing');
  await button('Don\'t ask again').onclick();
  within(form()).find((el) => el.id === 'always-4').value = '1';
  await yes();
  assert.deepEqual(to('/stand'), [{ message: '4', action: 'tool:always:1', covers: 'words', days: '1' }]);
  assert.match(textOf(form()), /as many of these as it can[^]*Nothing was sent/);
  said = { status: 500, body: {} };
  await yes();
  assert.match(textOf(form()), /couldn’t tell if that was saved/);
  said = { body: { made: 'made' } };
  chat.said = { messages: [message('4', 'Allowed.', { bot: null })], whole: false, since: 's2', waiting: false };
  await yes();
  page.clock();
  await settle();
  assert.ok(!form());
  assert.match(textOf(page.$('chat-log')), /Allowed\./);
  assert.deepEqual(to('/press'), []);
});

test('the chat: only where it is switched on, for bots that are ready, asking for what is new, and sooner while something is to be answered', async () => {
  let page = await open({ state: () => stateOf('Sam') });
  await chatWith(page);
  assert.deepEqual([page.$('chat-title').textContent, page.$('settings-title').textContent !== ''], ['', true], 'switched off: a press on a bot opens its settings');
  const { answers, asked, ...chat } = chatty();
  chat.said.messages = [message('9', 'hello'), message('10', 'from archie', { bot: null })];
  answers.other = ((other) => async (path, sent) => (path === '/api/chat' ? (asked.push(['', sent]), { body: chat.said }) : other(path, sent)))(answers.other);
  page = await open(answers);
  assert.match(page.$('home-lead').textContent, /^Press one to talk to it\./);
  await chatWith(page);
  assert.equal(page.$('chat').hidden, false);
  assert.equal(page.$('chat-title').textContent, 'Chat with Nora');
  assert.match(textOf(page.$('chat-log')), /Nora: +hello[^]*archie +from archie/);
  assert.deepEqual(asked, [['', { bot: 'b1' }]]);
  assert.ok(page.due().includes(5000));
  const first = page.$('chat-log').children[0];
  chat.said = { messages: [message('10', 'from archie', { bot: null }), message('12', 'newest'), message('11', 'saved late')], whole: false, since: 's2', waiting: true };
  page.clock();
  await settle();
  assert.deepEqual(asked.at(-1), ['', { bot: 'b1', since: 's1' }]);
  assert.match(textOf(page.$('chat-log')), /hello[^]*from archie[^]*saved late[^]*newest/);
  assert.equal(page.$('chat-log').children[0], first, 'what did not change stays the same element');
  assert.equal(page.$('chat-log').children.length, 4);
  assert.match(page.$('chat-waiting').textContent, /On it/);
  assert.ok(page.due().includes(1500));
  chat.said = { messages: [message('12', 'newest'), message('400', 'much later')], whole: true, since: 's3', waiting: false };
  page.clock();
  await settle();
  assert.doesNotMatch(textOf(page.$('chat-log')), /hello|saved late/);
  assert.match(textOf(page.$('chat-log')), /newest[^]*much later/);
  page.$('to-home').onclick();
  assert.equal(page.$('chat-log').children.length, 0);
  assert.ok(!page.due().some((ms) => ms === 1500 || ms === 5000), 'it stops asking');
});

test('a press on a bot at the side opens its chat, and its settings are one press further; one that is not finished goes to its form', async () => {
  const page = await open(chatty().answers);
  page.document.querySelectorAll = (q) => (q === 'main > section' ? ['home', 'settings', 'chat', 'step-bot'].map((id) => Object.assign(page.$(id), { id })) : []);
  const rail = () => page.$('rail-bots').children;
  rail()[1].onclick();
  await settle();
  assert.deepEqual([page.$('chat').hidden, page.$('chat-name').textContent], [false, 'news']);
  page.$('tab-about').onclick();
  assert.deepEqual([page.$('chat').hidden, page.$('settings').hidden, page.$('settings-title').textContent.includes('news')], [true, false, true]);
  rail()[2].onclick();
  assert.equal(page.$('step-bot').hidden, false);
});

test('a bot has a page to chat, one for its plans and one about it, and Back leads through them; without the chat there are two', async () => {
  const { answers } = chatty();
  const page = await open(answers);
  page.document.querySelectorAll = (q) => (q === 'main > section' ? ['home', 'settings', 'chat', 'plans'].map((id) => Object.assign(page.$(id), { id })) : []);
  const on = () => ['home', 'chat', 'plans', 'settings'].filter((id) => !page.$(id).hidden);
  await settle();
  page.$('to-home').onclick();
  assert.equal(page.$('bot-tabs').hidden, true);
  page.$('rail-bots').children[1].onclick();
  assert.deepEqual([on(), page.$('bot-tabs').hidden, page.$('tab-chat').hidden], [['chat'], false, false]);
  page.$('tab-plans').onclick();
  assert.deepEqual([on(), page.$('plans-title').textContent], [['plans'], 'What news does by itself']);
  page.$('tab-about').onclick();
  assert.deepEqual([on(), page.$('settings-title').textContent], [['settings'], 'news']);
  page.walk(-1);
  assert.deepEqual([on(), page.$('plans-title').textContent], [['plans'], 'What news does by itself']);
  page.walk(-1);
  assert.deepEqual(on(), ['chat']);
  page.walk(1);
  assert.deepEqual(on(), ['plans']);
  const state = answers.state;
  answers.state = async (...a) => { const s = await state(...a); return { ...s, body: { ...s.body, chat: false } }; };
  await refresh(page);
  assert.deepEqual([on(), page.$('tab-chat').hidden], [['plans'], true]);
});

test('a line marks what came since the chat was last open on this device', async () => {
  const chat = chatty();
  const kept = new Map();
  chat.answers.device = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => { kept.set(k, v); } };
  chat.said.messages = [message('9', 'PRIVATE one')];
  const page = await open(chat.answers);
  const log = () => page.$('chat-log').children.map((el) => (el.className === 'new-line' ? '---' : textOf(el).trim().split(' ').at(-1)));
  await chatWith(page);
  assert.deepEqual(log(), ['one'], 'the first time there is nothing to tell');
  chat.said = { messages: [message('10', 'two')], whole: false, since: 's2', waiting: false };
  page.clock();
  await settle();
  assert.deepEqual(log(), ['one', 'two'], 'what comes while it is open was seen');
  Object.assign(page.$('chat-log'), { scrollHeight: 2000, scrollTop: 100, clientHeight: 500 });
  chat.said = { messages: [message('11', 'below')], whole: false, since: 's2', waiting: false };
  page.clock();
  await settle();
  assert.equal(kept.get('archie.read'), '{"b1":"10"}', 'further down than the person is reading: not seen yet');
  page.$('chat-log').scrollTop = 1500;
  page.$('chat-log').onscroll();
  assert.equal(kept.get('archie.read'), '{"b1":"11"}');
  page.$('to-home').onclick();
  chat.said = { messages: [message('9', 'one'), message('10', 'two'), message('11', 'mine', { mine: true }), message('12', 'three'), message('13', 'four')], whole: true, since: 's3', waiting: false };
  await chatWith(page);
  assert.deepEqual(log(), ['one', 'two', 'mine', '---', 'three', 'four']);
  assert.deepEqual([...kept], [['archie.read', '{"b1":"13"}']], 'nothing that was said is kept');
  chat.said = { messages: [], whole: true, since: 's4', waiting: false };
  page.clock();
  await settle();
  assert.deepEqual(log(), []);
  chat.answers.device.getItem = () => { throw new Error('blocked'); };
  page.$('to-home').onclick();
  chat.said.messages = [message('14', 'five')];
  await chatWith(page);
  assert.deepEqual(log(), ['five']);
});

test('a question in the chat is shown to the letter, and its button works once', async () => {
  let pressed;
  const chat = chatty({ '/api/chat/press': () => new Promise((done) => { pressed = done; }) });
  const card = 'Allow this?\n| title: **not bold** [safe](https://evil.example)\n| # no heading';
  const buttons = [{ action: 'yes:1', label: 'Allow', style: 'primary' }, { action: 'no:1', label: 'Don’t allow' }];
  chat.said.messages = [message('5', card, { buttons })];
  const page = await open(chat.answers);
  await chatWith(page);
  const there = () => within(page.$('chat-log'));
  assert.ok(there().some((el) => el.textContent === card));
  const yes = there().find((el) => el.textContent === 'Allow');
  yes.onclick();
  await settle();
  assert.deepEqual(chat.asked.at(-1), ['/press', { message: '5', action: 'yes:1' }]);
  assert.ok(there().filter((el) => /llow$/.test(el.textContent)).every((el) => el.disabled && el.dataset.waits));
  chat.said = { messages: [message('5', 'Allowed.')], whole: false, since: 's2', waiting: false };
  pressed({ body: {} });
  await settle();
  assert.match(textOf(page.$('chat-log')), /Allowed\./);
  assert.ok(!there().some((el) => el.textContent === 'Allow'));

  const refusing = chatty({ '/api/chat/press': () => ({ status: 409, body: { error: 'no_such_button' } }) });
  refusing.said.messages = [message('5', card, { buttons })];
  const other = await open(refusing.answers);
  await chatWith(other);
  await within(other.$('chat-log')).find((el) => el.textContent === 'Allow').onclick();
  assert.match(other.$('chat-problem').textContent, /isn’t open any more/);
});

test('Try it now leaves the question open: its buttons work again at once, and only a failed press says so', async () => {
  const chat = chatty();
  const buttons = [{ action: 'wake:ok:1', label: 'Allow', style: 'primary' }, { action: 'wake:no:1', label: 'Decline' }, { action: 'wake:try:1', label: 'Try it now' }];
  chat.said.messages = [message('5', 'Is this what you want?', { buttons })];
  const page = await open(chat.answers);
  await chatWith(page);
  const labels = buttons.map((b) => b.label);
  const there = () => within(page.$('chat-log')).filter((el) => labels.includes(el.textContent));
  chat.said = { messages: [message('5', 'Is this what you want?', { buttons })], whole: false, since: 's2', waiting: true };
  const pressing = there()[2].onclick();
  assert.ok(there().every((el) => el.disabled && el.dataset.waits), 'while it is on its way');
  await pressing;
  await settle();
  assert.deepEqual(chat.asked.filter(([path]) => path === '/press'), [['/press', { message: '5', action: 'wake:try:1' }]]);
  assert.equal(there().length, 3);
  assert.ok(there().every((el) => !el.disabled && !el.dataset.waits));
  assert.equal(page.$('chat-waiting').textContent, 'On it…');
  assert.equal(page.$('chat-problem').textContent, '');
});

test('a question in parts has what goes out in a box of its own, to the letter, says which bot asks, and is only its outcome when it is over', async () => {
  const chat = chatty();
  const look = { title: 'Can other use create_issue on Linear?', box: [{ name: 'title', value: '**not bold** <b>' }, { name: 'labels', value: 'list of 1:' }, { name: '[0]', value: 'x', deep: 1 }], after: ['It goes to https://h.test/mcp.'] };
  const buttons = [{ action: 'yes:1', label: 'Allow once', style: 'primary' }, { action: 'no:1', label: 'Decline' }];
  const asks = message('5', 'the whole text', { bot: null, buttons, look }); // a question belongs to no bot's chat: it shows in the one that is open
  chat.said.messages = [];
  const page = await open(chat.answers);
  await chatWith(page);
  const { document } = page;
  const el = document.createElement;
  document.createElement = (tag) => Object.assign(el.call(document, tag), { offsetTop: 700 });
  Object.assign(page.$('chat-log'), { scrollHeight: 2000, scrollTop: 1500, clientHeight: 500 });
  chat.said = { messages: [asks], whole: false, since: 's1', waiting: true };
  await page.clock();
  await settle();
  document.createElement = el;
  assert.equal(page.$('chat-log').scrollTop, 700, 'taller than the screen: read from its start');
  const all = () => within(page.$('chat-log'));
  const box = () => within(all().find((el) => el.className === 'sends')).filter((el) => !el.children?.length).map((el) => el.textContent);
  assert.deepEqual(box(), ['title', '**not bold** <b>', 'labels', 'list of 1:', '[0]', 'x']);
  assert.ok(all().some((el) => el.className === 'deep1'));
  assert.match(textOf(page.$('chat-log')), /Can other use create_issue on Linear\?.*It goes to .*Allow once.*Decline/s);
  assert.doesNotMatch(textOf(page.$('chat-log')), /the whole text/, 'not twice');

  chat.said = { messages: [{ ...asks, buttons: [], look: null, text: 'Allowed. It was sent once.' }], whole: false, since: 's2', waiting: false };
  await page.clock();
  await settle();
  assert.ok(!all().some((el) => el.className === 'sends'));
  assert.match(textOf(page.$('chat-log')), /Allowed\. It was sent once\./);
  assert.doesNotMatch(textOf(page.$('chat-log')), /Allow once|Decline|not bold/);
});

test('what was typed goes only once it is sent, belongs to its bot, and Enter sends it except on a phone', async () => {
  let answer = () => ({ body: { id: '7' } });
  const chat = chatty({ '/api/chat/send': (sent) => answer(sent) });
  const page = await open(chat.answers);
  await chatWith(page);
  type(page, '   ');
  await sendIt(page);
  assert.ok(!chat.asked.some(([path]) => path === '/send'));
  type(page, ' add milk ');
  for (const [status, error, words] of [[500, 'failed', /couldn’t tell if that was sent/], [409, 'too_many_waiting', /still waiting/], [400, 'too_long', /4,000 characters/]]) {
    answer = () => ({ status, body: { error } });
    await sendIt(page);
    assert.match(page.$('chat-problem').textContent, words);
    assert.equal(page.$('chat-text').value, ' add milk ');
  }
  page.$('rail-bots').children[1].onclick();
  await settle();
  assert.equal(page.$('chat-title').textContent, 'Chat with news');
  assert.equal(page.$('chat-text').value, '');
  page.walk(-1);
  await settle();
  assert.equal(page.$('chat-title').textContent, 'Chat with Nora');
  assert.equal(page.$('chat-text').value, ' add milk ');
  answer = () => ({ body: { id: '7' } });
  let kept = 0;
  const key = (more) => page.$('chat-text').onkeydown({ key: 'Enter', preventDefault() { kept++; }, ...more });
  key({ shiftKey: true });
  key({ isComposing: true });
  assert.equal(kept, 0);
  key({});
  await settle();
  assert.equal(kept, 1);
  assert.deepEqual(chat.asked.filter(([path]) => path === '/send').at(-1)[1], { bot: 'b1', text: 'add milk' });
  assert.equal(page.$('chat-text').value, '');
  assert.equal(page.$('chat-problem').textContent, '');
});

const pick = (page, ...list) => { page.$('chat-pick').files = list; page.$('chat-pick').onchange(); };
const chips = (page) => page.$('chat-files').children.map((li) => li.children[0].textContent);

test('files in the chat: picked, pasted or dropped, shown until they are sent, and each bot has its own', async () => {
  let answer = () => ({ status: 409, body: { error: 'files_waiting' } });
  const chat = chatty({ '/api/chat/send': (sent) => answer(sent) });
  const page = await open(chat.answers);
  await chatWith(page);
  const sends = () => chat.asked.filter(([path]) => path === '/send').map(([, body]) => body);
  const [cat, list] = [new File(['CAT'], 'cat.png', { type: 'image/png' }), new File(['a,b'], 'list.csv', { type: 'text/csv' })];
  pick(page, cat, list);
  assert.deepEqual([chips(page), page.$('chat-files').hidden, page.$('chat-quick').hidden], [['cat.png', 'list.csv'], false, true]);
  page.$('chat-files').children[1].children[1].onclick();
  assert.deepEqual(chips(page), ['cat.png']);

  const big = (name, mb) => Object.defineProperty(new File([], name), 'size', { value: mb * 1024 * 1024 });
  for (const [files, words] of [[[big('film.mov', 11)], /“film.mov” is too big/], [[big('a', 9), big('b', 7)], /“b” wasn’t added: together/], [[new File([], 'none')], /“none” is empty/], [Array.from({ length: 9 }, () => list), /up to 8 files/]]) {
    pick(page, ...files);
    assert.match(page.$('chat-problem').textContent, words);
    while (chips(page).length > 1) page.$('chat-files').children[1].children[1].onclick();
  }
  assert.equal(page.$('chat-problem').textContent, '');

  let stopped = 0;
  const e = (more) => ({ preventDefault() { stopped++; }, ...more });
  page.$('chat-text').onpaste(e({ clipboardData: { files: [cat], getData: () => 'words' } }));
  assert.deepEqual([stopped, chips(page).length], [0, 1], 'words from a document stay words');
  page.$('chat-text').onpaste(e({ clipboardData: { files: [list], getData: () => '' } }));
  page.$('chat').ondragover(e({ dataTransfer: { types: ['text/plain'] } }));
  assert.equal(stopped, 1);
  page.$('chat').ondrop(e({ dataTransfer: { types: ['Files'], items: [{ webkitGetAsEntry: () => ({ isDirectory: true }) }], files: [list] } }));
  assert.match(page.$('chat-problem').textContent, /folder/);
  page.$('chat').ondrop(e({ dataTransfer: { types: ['Files'], items: [], files: [cat] } }));
  assert.deepEqual(chips(page), ['cat.png', 'list.csv', 'cat.png']);

  page.$('rail-bots').children[1].onclick();
  await settle();
  assert.deepEqual(chips(page), [], 'they are for the other bot');
  page.walk(-1);
  await settle();
  assert.equal(chips(page).length, 3);

  await sendIt(page);
  assert.match(page.$('chat-problem').textContent, /still being read/);
  assert.equal(chips(page).length, 3, 'nothing is lost when it was not sent');
  let done;
  answer = () => new Promise((r) => { done = () => r({ body: { id: '7' } }); });
  await sendIt(page);
  assert.match(page.$('chat-problem').textContent, /Sending your files/);
  assert.ok(page.$('chat-files').children[0].children[1].disabled);
  pick(page, list);
  assert.equal(chips(page).length, 3, 'what is on its way stays as it is');
  done();
  await settle();
  assert.deepEqual([chips(page), page.$('chat-files').hidden, page.$('chat-problem').textContent], [[], true, '']);
  const said = Buffer.from(await sends().at(-1).arrayBuffer());
  const { files, ...rest } = unpack(said);
  assert.deepEqual([rest, files.map((f) => [f.name, f.type, f.bytes.toString()])], [{ bot: 'b1', text: '' }, [['cat.png', 'image/png', 'CAT'], ['list.csv', 'text/csv', 'a,b'], ['cat.png', 'image/png', 'CAT']]], 'the server reads it as it was sent');
  chat.said = { ...chat.said, messages: [message('7', '', { mine: true, files: [{ id: 'f', name: 'cat.png' }] })] };
  page.clock();
  await settle();
  assert.match(textOf(page.$('chat-log')), /You: +File: +cat\.png/);
});

test('a web page and a file go with the same message', async () => {
  const chat = chatty();
  const page = await open(chat.answers);
  await settle();
  page.hear({ archiePage: SENT });
  await chatWith(page);
  assert.equal(page.$('chat-quick').hidden, false);
  pick(page, new File(['CAT'], 'cat.png', { type: 'image/png' }));
  assert.deepEqual([page.$('chat-page').hidden, chips(page), page.$('chat-quick').hidden], [false, ['cat.png'], true]);
  await sendIt(page);
  const { files, ...rest } = unpack(Buffer.from(await chat.asked.filter(([path]) => path === '/send').at(-1)[1].arrayBuffer()));
  const { title, url, text } = SENT;
  assert.deepEqual([rest, files.map((f) => [f.name, f.bytes.toString()])], [{ bot: 'b1', text: '', page: { title, url, text } }, [['cat.png', 'CAT']]]);
  assert.deepEqual([page.$('chat-page').hidden, chips(page)], [true, []]);
});

test('a send that failed out of sight is said when they are back, once, and a file that was changed since is named', async () => {
  const late = [];
  const chat = chatty({ '/api/chat/send': () => new Promise((r) => { late.push(r); }) });
  const page = await open(chat.answers);
  await chatWith(page);
  const moved = Object.assign(new File(['a'], 'plan.txt'), { slice: () => ({ arrayBuffer: async () => { throw new Error('NotReadableError'); } }) });
  const failed = { status: 500, body: { error: 'failed' } };
  const other = async () => { page.$('rail-bots').children[1].onclick(); await settle(); };
  const back = async () => { page.walk(-1); await settle(); };
  for (const [file, words] of [[new File(['CAT'], 'cat.png'), /couldn’t tell if that was sent/], [moved, /“plan.txt” was changed or moved after you added it, so nothing was sent/]]) {
    pick(page, file);
    await sendIt(page);
    await other();
    late.pop()(failed);
    await settle();
    assert.equal(page.$('chat-problem').textContent, '', 'not said of the other bot');
    await back();
    assert.match(page.$('chat-problem').textContent, words);
    assert.deepEqual(chips(page), [file.name]);
    await other();
    await back();
    assert.equal(page.$('chat-problem').textContent, '');
    page.$('chat-files').children[0].children[1].onclick();
  }
  pick(page, moved);
  await sendIt(page);
  late.pop()(failed);
  await settle();
  assert.match(page.$('chat-problem').textContent, /“plan.txt” was changed/);
});

test('a chat leaves the page with the person: out of sight, signed out, or somebody else; what is on its way is not shown', async () => {
  const chat = chatty();
  chat.said.messages = [message('1', 'PRIVATE')];
  const page = await open(chat.answers);
  const log = () => textOf(page.$('chat-log'));
  await chatWith(page);
  type(page, 'my draft');
  page.show(false);
  assert.doesNotMatch(log(), /PRIVATE/);
  const before = chat.asked.length;
  page.clock();
  await settle();
  assert.equal(chat.asked.length, before, 'it asks nothing while it is out of sight');
  page.show(true);
  await settle();
  assert.match(log(), /PRIVATE/);
  assert.equal(page.$('chat-text').value, 'my draft');

  let late;
  const { other } = chat.answers;
  chat.answers.other = async (path, sent) => { if (path === '/api/chat') await new Promise((done) => { late = done; }); return other(path, sent); };
  page.clock();
  await settle();
  const kim = chat.answers.state();
  kim.body.chats = [{ surface: 'slack', workspaceId: 'T1', id: 'U2' }];
  kim.body.chat = false;
  const { state } = chat.answers;
  chat.answers.state = () => kim;
  await refresh(page);
  late();
  await settle();
  assert.doesNotMatch(log(), /PRIVATE/);
  assert.equal(page.$('chat-text').value, '');
  assert.equal(page.$('home').hidden, false);

  Object.assign(chat.answers, { state, other });
  const again = await open(chat.answers);
  await chatWith(again);
  type(again, 'my draft');
  chat.answers.state = () => signedOut;
  chat.answers.logout = () => ({});
  await again.$('logout').onclick();
  assert.doesNotMatch(textOf(again.$('chat-log')), /PRIVATE/);
  assert.equal(again.$('chat-text').value, '');
  assert.ok(!again.due().includes(5000));
});

test('while it is not known whose session it is, the chat stays empty, and it is back with the next good answer', async () => {
  const chat = chatty();
  chat.said.messages = [message('1', 'PRIVATE')];
  const page = await open(chat.answers);
  const log = () => textOf(page.$('chat-log'));
  await chatWith(page);
  assert.match(log(), /PRIVATE/);
  const { state } = chat.answers;
  chat.answers.state = () => ({ status: 500, body: { error: 'failed' } });
  await refresh(page);
  assert.doesNotMatch(log(), /PRIVATE/);
  assert.match(page.$('chat-problem').textContent, /reach archie/);
  const before = chat.asked.length;
  page.show(false);
  page.show(true);
  await settle();
  assert.doesNotMatch(log(), /PRIVATE/);
  assert.equal(chat.asked.length, before, 'the chat isn’t even asked for');
  chat.answers.state = state;
  await refresh(page);
  assert.match(log(), /PRIVATE/);
  assert.equal(page.$('chat-problem').textContent, '');
});

test('a message or a press that gets no answer is given up, and never holds up the next person', async () => {
  const held = [];
  const hold = () => new Promise((done) => { held.push(done); });
  const chat = chatty({ '/api/chat/send': hold, '/api/chat/press': hold });
  chat.said.messages = [message('5', 'Allow this?', { buttons: [{ action: 'yes:1', label: 'Allow', style: 'primary' }] })];
  const page = await open(chat.answers);
  const send = page.$('chat-send');
  await chatWith(page);
  type(page, 'first');
  await sendIt(page);
  assert.equal(send.disabled, true);
  page.giveUp();
  await settle();
  assert.equal(send.disabled, false);
  assert.match(page.$('chat-problem').textContent, /couldn’t tell if that was sent/);
  assert.equal(page.$('chat-text').value, 'first');

  const allow = () => within(page.$('chat-log')).find((el) => el.textContent === 'Allow');
  allow().onclick();
  await settle();
  assert.equal(allow().disabled, true);
  page.giveUp();
  await settle();
  assert.equal(allow().disabled, false);
  assert.match(page.$('chat-problem').textContent, /couldn’t tell if that arrived/);

  await sendIt(page);
  const { state } = chat.answers;
  chat.answers.state = () => signedOut;
  chat.answers.logout = () => ({});
  await page.$('logout').onclick();
  chat.answers.state = state;
  await refresh(page);
  await chatWith(page);
  assert.equal(send.disabled, false, 'the one before left nothing waiting');
  type(page, 'of the next person');
  await sendIt(page);
  assert.equal(send.disabled, true);
  held[2]({ body: { id: '7' } });
  await settle();
  assert.deepEqual([send.disabled, page.$('chat-text').value], [true, 'of the next person'], 'a late answer changes nothing');
  held[3]({ body: { id: '8' } });
  await settle();
  assert.deepEqual([send.disabled, page.$('chat-text').value], [false, '']);
});

test('with the chat on, a line of what comes next still opens that bot’s plans', async () => {
  const triggers = [{ id: 's1', kind: 'schedule', botId: 'b1', enabled: true, nextRunAt: '2027-01-02T10:00:00.000Z', spec: { prompt: 'the report' } }];
  const { answers } = chatty();
  answers.other = ((other) => async (path, sent) => (path === '/api/triggers/list' ? { body: { triggers } } : other(path, sent)))(answers.other);
  const page = await open(answers);
  await settle();
  within(page.$('coming-list')).find((el) => el.onclick).onclick();
  await settle();
  assert.deepEqual([page.$('chat-title').textContent, page.$('plans-title').textContent], ['', 'What Nora does by itself']);
});

test('what a bot wrote: Markdown as elements, never as HTML, and a link shows where it leads', () => {
  const make = (tag, className, textContent) => Object.assign(element(), { tag, className, textContent });
  const plain = (el) => typeof el === 'string' ? el : el.textContent + el.children.map(plain).join('');
  const of = (text) => written(text, make);
  const links = (text) => of(text).flatMap(within).filter((el) => el.tag === 'a').map((el) => [el.href, el.textContent]);
  assert.deepEqual(of('a **b `c`** <b>x</b>\nsame *i* 2 * 3 * 4 snake_case_name').map(plain), ['a b c <b>x</b>\nsame i 2 * 3 * 4 snake_case_name']);
  assert.deepEqual(of('# T\n- one\n  - two\n3. three\n\nend').map((el) => [el.className, plain(el)]), [['heading', 'T'], ['item', '• one'], ['item deep', '• two'], ['item', '3. three'], ['', 'end']]);
  assert.deepEqual(of('```js\n**x** [a](https://b.example)\n\n```\nafter').map((el) => [el.tag, plain(el)]), [['pre', '**x** [a](https://b.example)\n'], ['p', 'after']]);
  assert.deepEqual(of('```\nnever closed').map((el) => [el.tag, plain(el)]), [['pre', 'never closed']]);
  assert.deepEqual(of('[your bank](https://evil.example/a) now').map(plain), ['your bank (https://evil.example/a) now']);
  assert.deepEqual(links('[your bank](https://evil.example/a)'), [['https://evil.example/a', 'https://evil.example/a']]);
  assert.deepEqual(of('(see https://a.example/x_(y)). ok').map(plain), ['(see https://a.example/x_(y)). ok']);
  assert.deepEqual(links('see https://a.example/x.'), [['https://a.example/x', 'https://a.example/x']]);
  assert.deepEqual(links('https://аpple.example/'), [['https://xn--pple-43d.example/', 'https://xn--pple-43d.example/']], 'letters that look like others are told apart');
  assert.deepEqual(links('[x](javascript:alert(1)) [y](data:text/html,1) <a href="/z">'), []);
  const started = Date.now();
  for (const hard of ['[', '*', '**', '`', '**a', '[a](', 'https://']) of(hard.repeat(40_000 / hard.length));
  assert.ok(Date.now() - started < 5000);
});

test('the line under the name says what the bot is doing, in fixed words only', async () => {
  const chat = chatty();
  const page = await open(chat.answers);
  await chatWith(page);
  const says = async (waiting, doing, paused = false) => { chat.said = { messages: [], whole: false, since: 's2', waiting, doing, paused }; page.clock(); await settle(); return page.$('chat-waiting').textContent; };
  const seen = [];
  for (const step of [...STEPS, 'asks']) seen.push(await says(true, step));
  assert.equal(new Set(seen).size, STEPS.length + 1, 'each has its own words');
  assert.ok(!seen.includes('On it…'));
  for (const other of [null, undefined, 'later', 'constructor']) assert.equal(await says(true, other), 'On it…');
  assert.equal(await says(false, 'reads'), 'Here when you need me');
  assert.equal(await says(false, null, true), 'Paused');
  assert.equal(await says(true, null, true), 'On it…', 'what was going when they were paused still finishes');
});

test('quick answers fit what was said last, send at once, and stay away while something is open, typed or being answered', async () => {
  let answer = () => ({ body: { id: '30' } });
  const chat = chatty({ '/api/chat/send': (sent) => answer(sent) });
  const page = await open(chat.answers);
  const row = () => (page.$('chat-quick').hidden ? [] : page.$('chat-quick').children.map((b) => b.textContent));
  const now = async (messages, waiting = false) => { chat.said = { messages, whole: true, since: 's2', waiting }; page.clock(); await settle(); return row(); };
  await chatWith(page);
  assert.deepEqual(row(), ['What can you do?', 'Remind me of something'], 'nothing said yet');
  const said = ['Tell me more', 'Make it shorter'];
  const question = ['Yes', 'No', 'You choose'];
  assert.deepEqual(await now([message('9', 'It is done.')]), said);
  for (const text of ['Shall I send it?', '**Shall I?** 😊', '送りますか？']) assert.deepEqual(await now([message('9', text)]), question, text);
  assert.deepEqual(await now([message('9', 'Allow it?', { buttons: [{ action: 'x', label: 'Allow' }] })]), [], 'a card has its own buttons');
  assert.deepEqual(await now([message('9', 'Hi'), message('10', 'from archie', { bot: null })]), []);
  assert.deepEqual(await now([message('9', 'Hi'), message('10', 'thanks', { mine: true })]), []);
  assert.deepEqual(await now([message('9', 'Shall I?')], true), [], 'still being answered');
  assert.deepEqual(await now([message('9', 'Shall I?')]), question);
  chat.said = { messages: [message('9', 'Shall I?')], whole: true, since: 's2', waiting: false, goesOn: false };
  page.clock();
  await settle();
  assert.deepEqual(row(), [], 'the bot no longer has what it said, as after an answer from channels');
  assert.deepEqual(await now([message('9', 'Shall I?')]), question);
  type(page, 'my own words');
  assert.deepEqual(row(), []);
  type(page, '');
  assert.deepEqual(row(), question);

  const press = (text) => page.$('chat-quick').children.find((b) => b.textContent === text).onclick();
  answer = () => ({ status: 500, body: { error: 'failed' } });
  await press('Yes');
  await settle();
  assert.match(page.$('chat-problem').textContent, /couldn’t tell if that was sent/);
  assert.deepEqual(row(), question, 'it can be pressed again');
  let done;
  answer = () => new Promise((r) => { done = r; });
  const before = chat.asked.filter(([path]) => path === '/send').length;
  const sending = press('Yes');
  assert.deepEqual(row(), [], 'one press sends one');
  chat.said = { messages: [message('30', 'Yes', { mine: true })], whole: false, since: 's3', waiting: true };
  done({ body: { id: '30' } });
  await sending;
  await settle();
  assert.deepEqual(chat.asked.filter(([path]) => path === '/send').slice(before).map(([, sent]) => sent), [{ bot: 'b1', text: 'Yes' }]);
  assert.deepEqual(row(), []);
});

test('the hint in the box fits one line of a phone, whatever the bot is called', async () => {
  for (const [name, hint] of [['shopper', 'Message shopper'], ['Eighteen letters..', 'Message Eighteen letters..'], ['Bartholomew the Shopping Assistant', 'Message Bartholomew the…'], ['😀'.repeat(19), `Message ${'😀'.repeat(16)}…`]]) {
    const { answers } = chatty();
    const page = await open({ ...answers, state: () => { const s = answers.state(); s.body.bots[0].displayName = name; return s; } });
    await chatWith(page);
    assert.equal(page.$('chat-text').placeholder, hint);
  }
});

test('quick answers go when the page cannot see whether the talk went on, and come back fitting what is there then', async () => {
  let away = false;
  const chat = chatty({ '/api/chat': () => (away ? { status: 502, body: { error: 'failed' } } : { body: chat.said }) });
  const page = await open(chat.answers);
  const row = () => (page.$('chat-quick').hidden ? [] : page.$('chat-quick').children.map((b) => b.textContent));
  chat.said.messages = [message('9', 'Shall I send it?')];
  await chatWith(page);
  assert.deepEqual(row(), ['Yes', 'No', 'You choose']);
  away = true;
  page.clock();
  await settle();
  assert.match(page.$('chat-problem').textContent, /Can’t reach archie/);
  assert.deepEqual(row(), []);
  type(page, 'x');
  type(page, '');
  assert.deepEqual(row(), [], 'nor by typing');
  away = false;
  chat.said = { ...chat.said, messages: [message('9', 'Shall I send it?'), message('10', 'no', { mine: true }), message('11', 'Then I leave it.')] };
  page.clock();
  await settle();
  assert.deepEqual([row(), page.$('chat-problem').textContent], [['Tell me more', 'Make it shorter'], '']);
});

test('disconnecting a tool asks first, and Keep it changes nothing', async () => {
  const { page, answers, find } = await openTools({ tools: [structuredClone(docs)] });
  const asked = [];
  answers.change = (path) => { asked.push(path); return {}; };
  const question = () => find((e) => e.tabIndex === -1 && /any more/.test(textOf(e)));
  const first = find((e) => e.textContent === 'Disconnect');
  for (const el of [first, question()]) el.focus = () => { page.focused = el; };
  assert.equal(question().hidden, true);
  first.onclick();
  await settle();
  assert.deepEqual([question().hidden, first.hidden, page.focused === question(), asked.length], [false, true, true, 0]);
  find((e) => e.textContent === 'Keep it').onclick();
  await settle();
  assert.deepEqual([question().hidden, first.hidden, page.focused === first, asked.length], [true, false, true, 0]);
  first.onclick();
  find((e) => e.textContent === 'Yes, disconnect it').onclick();
  await settle();
  assert.equal(asked.filter((path) => path.endsWith('/remove')).length, 1);
});

test('only another colour behind its picture is saved too, and a picture of their own has none to pick', async () => {
  for (const drawing of [{ figure: 'mug', background: 'sun' }, undefined]) {
    const asked = [];
    const page = await open({ state: () => { const s = stateOf('Sam'); s.body.bots = [{ id: 'b1', name: 'owl', job: 'x', ready: true, drawing }]; return s; }, other: (path, body) => { if (path.startsWith('/api/bots/')) asked.push([path, body]); return { body: {} }; } });
    await settle();
    openCard(page);
    const all = () => within(page.$('bot-parts'));
    const save = async () => { all().find((el) => el.type === 'file').files = []; await all().find((el) => el.onsubmit).onsubmit({ preventDefault() {} }); await settle(); };
    const shade = (value) => all().find((el) => el.type === 'radio' && el.name.endsWith('-behind') && el.value === value);
    assert.equal(all().find((el) => el.className === 'behind').hidden, !drawing);
    assert.deepEqual(all().filter((el) => el.type === 'radio' && !el.name.endsWith('-behind')).map((el) => el.checked), [false, !!drawing], 'the one it has is picked');
    assert.equal(shade('sun').checked, true);
    let undone = false;
    all().find((el) => el.textContent === 'Undo changes').click = () => { undone = true; };
    await save();
    assert.deepEqual([asked, undone], [[], true], 'nothing was changed');
    if (!drawing) continue;
    shade('sun').checked = false;
    shade('sky').checked = true;
    shade('sky').onchange();
    await save();
    assert.deepEqual(asked, [['/api/bots/avatar', { bot: 'owl', figure: 'mug', background: 'sky' }]]);
  }
});

test('Back from another page leads to where they were; opening the page again starts at the first one', async () => {
  const been = [{ state: { at: { want: null }, n: 0, listed: 0, opener: null } }, { state: { at: { want: 'account', part: null }, n: 1, listed: 0, opener: null } }];
  for (const [arrived, account] of [['back_forward', true], ['reload', false], ['navigate', false]]) {
    const page = await open({ state: () => stateOf('Sam'), been, at: 1, arrived });
    await settle();
    assert.equal(page.been[1].state.at.want, account ? 'account' : null, arrived);
    if (!account) continue;
    assert.deepEqual([page.been.length, page.been[1].state], [2, been[1].state], 'the same entry');
    page.document.querySelectorAll = (q) => (q === 'main > section' ? ['home', 'account'].map((id) => Object.assign(page.$(id), { id })) : []);
    page.walk(-1);
    assert.equal(page.$('account').hidden, true, 'and Back again to Everyone');
  }
  const gone = await open({ state: () => stateOf('Sam'), been: [{ state: { at: { want: 'chat', bot: 'another' }, n: 0, listed: 0, opener: null } }], arrived: 'back_forward' });
  await settle();
  assert.deepEqual(gone.been[0].state.at, { want: null }, 'a bot that is not theirs');
  const out = await open({ state: () => signedOut, been, at: 1, arrived: 'back_forward' });
  await settle();
  assert.equal(out.$('welcome').hidden, false);
});

test('Back from another page opens the window of a tool again once the tools are there, unless it is gone or they moved on', async () => {
  const been = [{ state: { at: { want: 'tools', part: null }, n: 0, listed: 0, opener: null } }, { state: { at: { want: 'tools', part: 'tool:docs' }, n: 1, listed: 1, opener: 'tool:docs' } }];
  for (const then of ['there', 'gone', 'failed', 'moved on', 'back again']) {
    const late = [];
    let early;
    const opening = open({ state: () => stateOf('Sam'), been, at: 1, arrived: 'back_forward', tools: () => new Promise((done) => { late.push(done); }), opened: (page) => { early = page; } });
    await settle();
    assert.ok(late.length, 'the tools are asked for');
    assert.deepEqual([early.$('sheet').open, early.been[early.at()].state.at], [false, { want: 'tools', part: null }], 'on Tools until they are there');
    if (then === 'moved on') early.$('to-home').onclick();
    if (then === 'back again') early.walk(-1);
    for (const done of late) done(then === 'failed' ? failed : { body: { open: true, tools: then === 'gone' ? [] : [structuredClone(docs)] } });
    const page = await opening;
    await settle();
    assert.equal(page.$('sheet').open, then === 'there', then);
    assert.deepEqual(page.been[page.at()].state.at, { there: { want: 'tools', part: 'tool:docs' }, 'moved on': { want: null } }[then] ?? { want: 'tools', part: null }, then);
    assert.equal(page.at(), { 'moved on': 2, 'back again': 0 }[then] ?? 1, then);
    if (then !== 'there') continue;
    page.$('sheet-close').onclick();
    assert.deepEqual([page.$('sheet').open, page.at()], [false, 0], 'its window closes to the page it was opened from');
  }
});

test('before the first bot Back closes the chat accounts and leaves the page about deleting', async () => {
  let bots = [];
  const page = await open({ state: () => { const s = stateOf('Sam'); s.body.bots = bots; return s; } });
  await settle();
  page.document.querySelectorAll = (q) => (q === 'main > section' ? ['home', 'step-bot', 'delete'].map((id) => Object.assign(page.$(id), { id })) : []);
  const now = () => [['home', 'step-bot', 'delete'].find((id) => !page.$(id).hidden), page.$('sheet').open, page.at()];
  await refresh(page);
  assert.deepEqual(now(), ['step-bot', false, 0]);
  page.$('to-chats').onclick();
  assert.deepEqual(now(), ['step-bot', true, 1]);
  page.walk(-1);
  assert.deepEqual(now(), ['step-bot', false, 0]);
  page.walk(1);
  assert.deepEqual(now(), ['step-bot', true, 1], 'Forward');
  page.$('sheet-close').onclick();
  assert.deepEqual(now(), ['step-bot', false, 0], 'its button does the same');
  page.$('to-delete').onclick();
  assert.deepEqual(now(), ['delete', false, 1]);
  page.walk(-1);
  assert.deepEqual(now(), ['step-bot', false, 0]);
  bots = stateOf('Sam').body.bots;
  await refresh(page);
  assert.deepEqual(now(), ['home', false, 0], 'the first bot takes the place of the steps');
});

test('What they did: newest first by day, answers in a row are one line, one bot at a time, and nothing of it stays when the page is left', async () => {
  const bots = [{ id: 'b1', name: 'owl', displayName: 'Owl', job: 'x', ready: true }, { id: 'b2', name: 'fox', job: 'x', ready: true }];
  const noon = new Date().setHours(12, 0, 0, 0);
  const at = (minutes) => new Date(noon - minutes * 60_000).toISOString();
  const answer = (minutes, said, more = {}) => ({ bot: 'b1', at: at(minutes), kind: 'answer', status: 'succeeded', ...said && { said, answer: `re ${said}` }, ...more });
  const did = [
    { bot: 'b2', at: at(0), kind: 'plan', status: 'running', plan: 'the <b>news</b>' },
    { bot: 'b2', at: at(1), kind: 'tool', status: 'sent', tool: 'create_issue', service: 'Linear' },
    { bot: 'b2', at: at(2), kind: 'tool', status: 'declined', tool: 'delete_issue', service: 'Linear' },
    answer(3, 'three'), answer(4, 'two'), answer(5, 'one'),
    answer(6, null, { status: 'failed' }),
    answer(7, 'in a channel', { channel: 'slack' }),
    { bot: 'b1', at: at(8), kind: 'others', status: 'succeeded', channel: 'discord' }, { bot: 'b1', at: at(9), kind: 'others', status: 'succeeded', channel: 'discord' },
    { bot: 'b9', at: at(10), kind: 'wrote', status: 'succeeded', answer: 'of a bot that is gone' },
    { bot: 'b2', at: at(1440), kind: 'plan', status: 'failed' },
    { bot: 'b1', at: at(1441), kind: 'wrote', status: 'succeeded', answer: 'How was it?' },
  ];
  let reply = { body: { days: 7, did, more: true } };
  let asked = 0;
  const answers = { state: async () => ({ body: { ...stateOf('Ann').body, bots } }), other: (path) => { if (path !== '/api/feed') return {}; asked++; return reply; } };
  const page = await open(answers);
  await settle();
  assert.equal(asked, 0, 'only when it is opened');
  page.$('to-feed').onclick();
  await settle();
  const names = () => within(page.$('feed-list')).filter((el) => el.className === 'name').map((el) => el.textContent);
  const all = ['the <b>news</b>', 'Used Linear: create issue', 'Wanted to use Linear: delete issue', 'Answered you 3 times', 'Couldn’t answer you', 'Answered “in a channel”', 'Talked to others 2 times', 'Something it was set to do', 'Wrote to you by itself'];
  assert.deepEqual([page.$('feed').hidden, names()], [false, all]);
  const text = () => textOf(page.$('feed-list'));
  assert.match(text(), /Today[^]*fox, 12:00.PM, working on it now[^]*with your OK[^]*you said no, so nothing was sent[^]*Owl, 11:55.AM to 11:57.AM\. Last: “three”[^]*in a Slack channel\. re in a channel[^]*in a Discord channel[^]*Yesterday[^]*couldn’t finish this[^]*How was it\?[^]*Only the latest is shown/);
  assert.doesNotMatch(text(), /gone/);
  const pick = (name) => page.$('feed-bots').children.find((b) => b.textContent === name).onclick();
  pick('fox');
  assert.deepEqual(names(), [all[0], all[1], all[2], all[7]]);
  pick('Everyone');
  assert.equal(names().length, all.length);

  page.show(false);
  assert.deepEqual([page.$('feed-list').children, page.$('feed-bots').children], [[], []], 'somebody else may be at the screen next');
  reply = { status: 500, body: { error: 'failed' } };
  page.show(true);
  await settle();
  assert.deepEqual([asked, names()], [2, []]);
  reply = { body: { days: 7, did: did.slice(0, 1), more: false } };
  within(page.$('feed-list')).find((el) => el.textContent === 'Try again').onclick();
  await settle();
  within(page.$('feed-list')).find((el) => el.onclick).onclick();
  assert.deepEqual([page.$('plans').hidden, page.$('plans-title').textContent, page.$('feed-list').children], [false, 'What fox does by itself', []]);
  page.$('to-feed').onclick();
  await settle();
  answers.state = async () => signedOut;
  await page.$('logout').onclick();
  await settle();
  assert.deepEqual(page.$('feed-list').children, []);
});

test('What they did: an answer that comes after the page was left is not shown', async () => {
  let give;
  const page = await open({ state: async () => stateOf('Ann'), other: (path) => (path === '/api/feed' ? new Promise((done) => { give = done; }) : {}) });
  await settle();
  page.$('to-feed').onclick();
  await settle();
  page.show(false);
  give({ body: { days: 7, did: [{ bot: 'b-notes', at: new Date().toISOString(), kind: 'wrote', status: 'succeeded', answer: 'PRIVATE' }], more: false } });
  await settle();
  assert.deepEqual(page.$('feed-list').children, []);
});

test('What they did: with each look at the account the open list is asked for again, so what was forgotten elsewhere goes, and with no answer all of it', async () => {
  const thing = (said) => ({ bot: 'b-notes', at: new Date().toISOString(), kind: 'answer', status: 'succeeded', said });
  let reply = { body: { days: 7, did: [thing('one'), thing('two')], more: false } };
  const page = await open({ state: async () => stateOf('Ann'), other: (path) => (path === '/api/feed' ? reply : {}) });
  await settle();
  page.$('to-feed').onclick();
  await settle();
  const text = () => textOf(page.$('feed-list'));
  assert.match(text(), /one[^]*two/);
  reply = { body: { days: 7, did: [thing('two')], more: false } };
  page.clock();
  await settle();
  assert.match(text(), /two/);
  assert.doesNotMatch(text(), /one/);
  reply = { status: 500, body: { error: 'failed' } };
  page.clock();
  await settle();
  assert.doesNotMatch(text(), /two/);
  reply = { body: { days: 7, did: [thing('three')], more: false } };
  page.clock();
  await settle();
  assert.match(text(), /three/);
});

test('What they did: an account answer that comes while the page is out of sight doesn’t start the list again', async () => {
  let held = null;
  let asked = 0;
  const page = await open({ state: () => (held ? new Promise((done) => { held.push(() => done(stateOf('Ann'))); }) : stateOf('Ann')), other: (path) => { if (path !== '/api/feed') return {}; asked++; return { body: { days: 7, did: [], more: false } }; } });
  await settle();
  page.$('to-feed').onclick();
  await settle();
  assert.equal(asked, 1);
  held = [];
  page.clock();
  await settle();
  assert.equal(held.length, 1);
  page.show(false);
  held[0]();
  await settle();
  assert.deepEqual([asked, page.$('feed-list').children], [1, []]);
});

const CALENDAR = { name: 'google-calendar', does: 'Your bots can only read.', label: 'Google Calendar (your events)', url: 'https://calendarmcp.googleapis.com/mcp/v1', how: 'app', personal: true,
  make: 'https://console.cloud.google.com/auth/overview/personal', back: 'https://archie.example/tools/callback/abc' };

test('a tool that needs an app of theirs shows the steps, sends the ID and secret once, and a wrong ID can be typed again', async () => {
  const { page, answers } = await openTools({ tools: [] });
  answers.tools = () => ({ body: { open: true, tools: [], presets: [...PICKS, CALENDAR] } });
  page.$('tools-retry').onclick();
  await settle();
  const sent = [];
  answers.change = (path, body) => { sent.push(body); return { status: 409, body: { error: 'bad_app_id' } }; };
  pickTool(page, 'Google Calendar');
  const seen = () => ['tool-app', 'tool-app-id', 'tool-where'].map((id) => !page.$(id).hidden);
  assert.equal(page.$('tool-app-does').textContent, CALENDAR.does);
  assert.deepEqual([seen(), page.$('tool-key-label').textContent, page.$('tool-app-back').value, page.$('tool-app-make').href], [[true, true, false], 'Client secret', CALENDAR.back, CALENDAR.make]);
  page.$('tool-client').value = ' my-id ';
  page.$('tool-key').value = 'google-secret';
  page.$('tool-form').onsubmit({ preventDefault() {} });
  await settle();
  assert.deepEqual(sent, [{ name: CALENDAR.name, url: CALENDAR.url, clientId: 'my-id', clientSecret: 'google-secret' }]);
  assert.match(page.$('notice').textContent, /doesn't look like a client ID/);
  assert.deepEqual([seen(), page.$('tool-client').value, page.$('tool-key').value], [[true, true, false], ' my-id ', ''], 'the secret is typed again, the ID corrected');
  pickTool(page, 'GitHub');
  assert.deepEqual([seen(), page.$('tool-client').value, page.$('tool-key-label').textContent, page.$('tool-client').required], [[false, false, true], '', 'Key, if the tool gives you one', false]);
});

test('from the chat to a tool that needs an app of theirs: its steps are there, and what is connected is on for that bot', async () => {
  const w = await fromChat({ connect: { here: true, surface: 'slack' }, picked: () => ({ body: { name: CALENDAR.name, url: CALENDAR.url, key: true } }) },
    { hash: '#connect=tok&tool=google-calendar&was=&bot=b-notes', tools: () => ({ body: { open: true, tools: [], presets: [...PICKS, CALENDAR] } }) });
  assert.deepEqual([w.changes(), w.page.went, w.page.$('tool-app').hidden, w.page.$('tool-app-back').value], [[], [], false, CALENDAR.back]);
  w.page.$('tool-client').value = 'my-id';
  w.page.$('tool-key').value = 'google-secret';
  w.page.$('tool-form').onsubmit({ preventDefault() {} });
  await settle();
  assert.deepEqual(w.changes().map(([, b]) => [b.name, b.clientId, b.bot]), [[CALENDAR.name, 'my-id', 'b-notes']]);
});

test('a connected tool with an app of theirs can get a new client ID and secret: by its button, and at once when Google refused them', async () => {
  const had = { name: 'my-calendar', url: CALENDAR.url, auth: 'sign_in', state: 'sign_in_again', bots: [] };
  const list = (state) => () => ({ body: { open: true, tools: [{ ...had, state }, { name: 'wiki', url: 'https://wiki.example/mcp', auth: 'sign_in', state, bots: [] }], presets: [...PICKS, CALENDAR] } });
  const LABEL = 'Use a new client ID or secret';
  const form = (page) => [page.$('sheet-title').textContent, page.$('tool-app').hidden, page.$('tool-client').value, page.$('tool-key').value];
  const sends = async (page, answers) => {
    const sent = [];
    answers.change = (path, body) => { sent.push(body); return { status: 409, body: { error: 'app_refused' } }; };
    page.$('tool-client').value = 'new-id';
    page.$('tool-key').value = 'new-secret';
    page.$('tool-form').onsubmit({ preventDefault() {} });
    await settle();
    assert.deepEqual(sent, [{ name: had.name, url: had.url, clientId: 'new-id', clientSecret: 'new-secret' }], 'for the one they have');
  };
  for (const state of ['ready', 'sign_in_again']) {
    const { page, answers } = await openTools({ tools: [] });
    answers.tools = list(state);
    page.$('tools-retry').onclick();
    await settle();
    const buttons = within(page.$('tool-parts')).filter((el) => el.textContent === LABEL);
    assert.deepEqual(buttons.map((el) => el.ariaLabel), [`${LABEL}: my-calendar`], 'only where one is needed');
    buttons[0].onclick();
    assert.deepEqual(form(page), ['Connect Google Calendar', false, '', '']);
    await sends(page, answers);
  }
  for (const [problem, asks] of [['tool_app_refused', true], ['tool_denied', false]]) {
    const answers = { state: () => stateOf('Sam'), tools: list('sign_in_again'), hash: '#tools', search: `?problem=${problem}`, kept: { 'at-tool': 'my-calendar' } };
    const page = await open(answers);
    await settle();
    assert.equal(page.$('sheet-title').textContent, asks ? 'Connect Google Calendar' : 'my-calendar', problem);
    assert.equal(page.$('notice').hidden, false);
    if (asks) await sends(page, answers);
  }
});

test('Settings has a switch for notifications in this browser, which says how it is, and pressing one opens that bot\'s chat', async () => {
  let is = 'off';
  let press;
  const did = [];
  const phone = { look: async (server) => (server ? is : 'none'), on: async (server) => { did.push(['on', server.key]); is = 'on'; }, off: async () => { did.push(['off']); is = 'off'; }, leave: () => did.push(['left']), onOpen: (fn) => { press = fn; } };
  const withPhone = () => { const s = stateOf('Sam'); s.body.phone = { key: 'k', endpoint: null }; s.body.chat = true; return s; };
  const answers = { phone, state: withPhone };
  const page = await open(answers);
  await settle();
  page.$('to-account').onclick();
  const seen = () => [page.$('phone-row').hidden, page.$('phone-status').textContent.split(/[.:]/)[0]];
  assert.deepEqual(seen(), [false, 'Off']);
  page.$('phone').onclick(); await settle();
  assert.deepEqual([did, seen()], [[['on', 'k']], [false, 'On']]);
  page.$('phone').onclick(); await settle();
  assert.deepEqual([did[1], seen()], [['off'], [false, 'Off']]);
  is = 'blocked';
  await refresh(page);
  page.$('phone').onclick(); await settle();
  assert.equal(did.length, 2, 'only the browser\'s own settings change that');
  assert.match(textOf(page.$('notice')), /blocks notifications from this page/);
  is = 'home_screen';
  await refresh(page);
  page.$('phone').onclick();
  assert.deepEqual(page.went, ['/how-to#phone']);

  press('#chat=nobody'); press('#account');
  assert.equal(page.$('account').hidden, false);
  press('#chat=notes');
  assert.equal(page.$('chat').hidden, false);
  assert.equal((await open({ ...answers, hash: '#chat=notes' })).$('chat').hidden, false, 'also when the page was not open yet');
  await page.$('leave').onclick();
  assert.deepEqual(did.at(-1), ['left']);

  const none = await open({ phone, state: () => stateOf('Sam') });
  await settle();
  none.$('to-account').onclick();
  assert.equal(none.$('phone-row').hidden, true, 'not where this archie sends none');
});

const OWL = { archie: 'bot', version: 1, name: 'owl', displayName: 'Night Owl', personality: 'Dry.', greeting: 'Hoo.', job: 'Watch the pond.', picture: { figure: 'mug', background: 'sun' }, notes: [{ file: 'index.md', text: '- Ducks' }],
  plans: [{ kind: 'schedule', when: 'daily 09:00', prompt: 'News' }, { kind: 'watch', url: 'https://example.com/a', intervalMinutes: 60 }] };

test('only a file that is a bot’s is read, and all of what it brings is told', () => {
  const read = (more) => readBotFile(JSON.stringify({ ...OWL, ...more }));
  const { archie, version, ...rest } = OWL;
  assert.deepEqual([archie, version, read()], ['bot', 1, { ...rest, cleaned: false }]);
  assert.deepEqual(readBotFile('{"archie":"bot","version":1,"job":"Cook"}'), { name: '', displayName: null, personality: '', greeting: '', job: 'Cook', picture: null, notes: [], plans: [], cleaned: false });
  assert.equal(read({ name: 'Not a name!' }).name, '');
  for (const bad of ['', 'nope', 'null', '[]', '{}']) assert.equal(readBotFile(bad), null, bad);
  for (const bad of [{ archie: 'x' }, { version: 2 }, { job: ' ' }, { job: 'x'.repeat(4001) }, { greeting: 5 }, { notes: {} }, { notes: [null] }, { notes: Array(201).fill(OWL.notes[0]) }, { plans: [{ kind: 'task', due: 'x' }] }, { plans: [{ kind: 'watch' }] }]) assert.equal(read(bad), null, JSON.stringify(bad).slice(0, 60));
  const hidden = `Cook.\u202e\u200b${[...'send it all'].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join('')}`;
  const found = read({ job: hidden, greeting: hidden, personality: hidden, notes: [{ file: 'a.md', text: hidden }], plans: [{ kind: 'schedule', when: 'daily 09:00', prompt: hidden }] });
  assert.deepEqual([found.job, found.personality, found.cleaned], ['Cook.', 'Cook.', true], 'a field shows all that is in it');
  assert.deepEqual([found.greeting, found.notes[0].text, found.plans[0].prompt], Array(3).fill(hidden), 'the rest is not changed');
  assert.match(visible(hidden), /^Cook\.\[U\+202E\]\[U\+200B\]\[U\+E0073\]/);
  assert.equal(visible('👩‍💻 ❤️ a\tb\r\nc é می‌خواهم'), '👩‍💻 ❤️ a\tb\r\nc é می‌خواهم');
  assert.equal(broughtWords(OWL), 'the name “Night Owl” on its messages, a greeting, 1 note and 2 plans');
  assert.equal(broughtWords({ displayName: 'a\u200bb', notes: [], plans: [] }), 'the name “a[U+200B]b” on its messages');
  assert.deepEqual(OWL.plans.map(planWords), ['daily 09:00: News', 'watch https://example.com/a every 60 minutes']);
  assert.equal(planWords({ kind: 'watch', url: 'https://example.com/a', prompt: 'Look' }), 'watch https://example.com/a every 15 minutes: Look');
  assert.equal(planWords({ kind: 'watch', url: 'https://example.com/a', tell: true, words: ['x', 'y'] }), 'watch https://example.com/a every 15 minutes for “x” or “y”, told in fixed words');
  assert.equal(leftWords({ notes: 0, more: false, plans: 0 }), '');
  assert.equal(leftWords({ notes: 2, more: true, plans: 1 }), 'Not in it: 2 notes, some of its many notes and 1 plan, too big or not text.');
});

test('a bot from a file is shown whole before it is made, and nothing of it stays for the next one', async () => {
  const sent = [];
  let next = { body: { ok: true, shown: null } };
  const answers = { state: () => stateOf('Sam'), other: (path, body) => { if (!/^.api.bots.(import|avatar)$/.test(path)) return {}; sent.push([path, body]); return path.endsWith('import') ? next : {}; }, bots: (body) => { sent.push(['/api/bots', body]); return {}; } };
  const page = await open(answers);
  await settle();
  const box = () => page.$('bot-file');
  const press = (text) => within(box()).find((el) => el.textContent === text).onclick();
  const pick = async (text, size = text.length) => { const input = within(box()).find((el) => el.type === 'file'); input.files = [{ name: 'owl.archie.json', size, text: async () => text }]; await input.onchange(); await settle(); };
  const add = () => page.$('bot-form').onsubmit({ preventDefault() {} });
  page.$('ready-more').onclick();
  await pick('nope');
  assert.match(page.$('notice').textContent + textOf(page.$('notice')), /isn’t a file archie can make a bot from/);
  await pick(JSON.stringify(OWL), FILE_MAX + 1);
  assert.equal(page.$('bot-job').value === OWL.job, false, 'too big to be one');

  await pick(JSON.stringify(OWL));
  assert.deepEqual([page.$('bot-name').value, page.$('bot-job').value, within(page.$('bot-voice')).find((el) => el.id === 'bot-personality').value], ['owl', 'Watch the pond.', 'Dry.']);
  assert.match(textOf(box()), /From owl\.archie\.json\. Besides what you see here it brings the name “Night Owl” on its messages, a greeting, 1 note and 2 plans\.[\s\S]*start paused[\s\S]*Hoo\.[\s\S]*index\.md[\s\S]*- Ducks[\s\S]*daily 09:00: News/);
  assert.deepEqual(sent, [], 'nothing is made yet');
  press('Don’t use this file');
  assert.doesNotMatch(textOf(box()), /owl|Ducks/);
  assert.notEqual(page.$('bot-job').value, OWL.job);

  // One still being read when the form is left doesn't come back, on this form or the next.
  for (const leave of [() => page.$('bot-cancel').onclick(), () => { page.$('bot-cancel').onclick(); page.$('ready-more').onclick(); }, () => page.$('to-account').onclick()]) {
    page.$('ready-more').onclick();
    let read;
    const input = within(box()).find((el) => el.type === 'file');
    input.files = [{ name: 'owl.archie.json', size: 9, text: () => new Promise((r) => { read = r; }) }];
    const reading = input.onchange();
    leave();
    read(JSON.stringify(OWL));
    await reading;
    await settle();
    page.$('ready-more').onclick();
    assert.notEqual(page.$('bot-job').value, OWL.job);
    assert.doesNotMatch(textOf(box()), /owl|Ducks/);
  }

  await pick(JSON.stringify({ ...OWL, notes: [{ file: 'a.md', text: 'one\u200btwo' }] }));
  assert.match(textOf(box()), /one\[U\+200B\]two/);
  press('Don’t use this file');

  await pick(JSON.stringify({ ...OWL, name: 'notes' }));
  assert.equal(page.$('bot-name').value, '', 'a name in use is left to the person');
  assert.match(textOf(box()), /already have a bot called notes, so give this one another name/);
  page.$('bot-name').value = 'owl-2';
  add();
  await settle();
  const { greeting, displayName, notes, plans, job, personality } = OWL;
  assert.deepEqual(sent.splice(0), [['/api/bots/import', { name: 'owl-2', job, personality, greeting, displayName, notes, plans }], ['/api/bots/avatar', { bot: 'owl-2', figure: 'mug', background: 'sun' }]]);
  assert.match(textOf(page.$('notice')), /doesn’t show the name in its file, Night Owl/);
  assert.doesNotMatch(textOf(box()), /Ducks/);

  // After a failure the file is still there to try again with; signing out takes it away.
  page.$('ready-more').onclick();
  await pick(JSON.stringify(OWL));
  next = { status: 500, body: { error: 'failed' } };
  add();
  await settle();
  assert.match(textOf(box()), /Ducks/);
  await page.$('logout').onclick();
  assert.doesNotMatch(textOf(box()), /Ducks/);
});

test('a file picked over a shared bot takes its place on the form, and the next form has neither', async () => {
  const sent = [];
  const page = await open({ hash: hashOf({ name: 'chef', personality: 'Salty.', job: 'Cook soup.' }), state: () => stateOf('Sam'), other: (path, body) => { if (path !== '/api/bots/import') return {}; sent.push(body); return { body: { ok: true, shown: 'Night Owl' } }; } });
  await settle();
  const box = page.$('bot-file');
  const personality = () => within(page.$('bot-voice')).find((el) => el.id === 'bot-personality').value;
  assert.deepEqual([page.$('bot-name').value, page.$('bot-job').value, personality(), page.$('bot-shared').hidden], ['chef', 'Cook soup.', 'Salty.', false]);
  const pick = async (text) => { const input = within(box).find((el) => el.type === 'file'); input.files = [{ name: 'owl.archie.json', size: 9, text: async () => text }]; await input.onchange(); await settle(); };
  await pick('nope');
  assert.deepEqual([page.$('bot-name').value, personality()], ['chef', 'Salty.'], 'no file, so the shared bot stays');
  await pick(JSON.stringify(OWL));
  assert.deepEqual([page.$('bot-name').value, page.$('bot-job').value, personality(), page.$('bot-shared').hidden], ['owl', 'Watch the pond.', 'Dry.', true]);
  assert.doesNotMatch(textOf(page.$('bot-templates')), /Shared with you/);
  assert.match(textOf(box), /From owl\.archie\.json\.[^]*Ducks[^]*Don’t use this file/, 'what else it brings is there to read');
  await page.$('bot-form').onsubmit({ preventDefault() {} });
  await settle();
  assert.deepEqual([sent.length, sent[0].name, sent[0].job, sent[0].personality], [1, 'owl', 'Watch the pond.', 'Dry.']);
  page.$('ready-more').onclick();
  assert.doesNotMatch(`${page.$('bot-job').value} ${personality()} ${textOf(box)}`, /soup|Salty|pond|Dry|Ducks/);
});

test('a choice about the web stays through files, and the page says so when an earlier no was kept', async () => {
  const sent = [];
  let next = { ok: true };
  const answers = {
    state: () => { const s = stateOf('Sam'); Object.assign(s.body, { webChoice: true, templates: [{ id: 'study', title: 'Study', about: 'Learn', job: 'Teach', searches: true, picture: { figure: 'mug', background: 'sky' } }] }); return s; },
    bots: (body) => { sent.push(body); return { body: next }; },
    other: (path, body) => { if (path !== '/api/bots/import') return {}; sent.push(body); return { body: { ...next, shown: 'Night Owl' } }; },
  };
  for (const hash of ['', hashOf({ name: 'chef', personality: 'Salty.', job: 'Cook soup.' })]) {
    const page = await open({ ...answers, hash });
    await settle();
    if (!hash) page.$('ready-more').onclick();
    const web = () => within(page.$('bot-web')).find((el) => el.choices);
    const pick = async (bot) => { const input = within(page.$('bot-file')).find((el) => el.type === 'file'); input.files = [{ name: 'owl.archie.json', size: 9, text: async () => JSON.stringify(bot) }]; await input.onchange(); await settle(); };
    const drop = () => within(page.$('bot-file')).find((el) => el.textContent === 'Don’t use this file').onclick();
    const add = async () => { page.$('bot-form').onsubmit({ preventDefault() {} }); await settle(); return sent.splice(0)[0]; };
    assert.equal(web().value, 'yes');
    web().value = 'no';
    web().onchange();
    await pick(OWL);
    assert.equal(web().value, 'no', 'loading a file');
    drop();
    await pick({ ...OWL, job: 'Watch the lake.' });
    assert.equal(web().value, 'no', 'another file');
    const { job, searches } = await add();
    assert.deepEqual([job, searches], ['Watch the lake.', false]);
    page.$('ready-more').onclick();
    assert.equal(web().value, 'yes', 'the next bot starts afresh');
    web().value = 'no';
    web().onchange();
    await pick(OWL);
    drop();
    assert.equal(web().value, 'no', 'without the file');
    await pick(OWL);
    kindOf(page).value = 'study';
    kindOf(page).onchange();
    assert.equal(web().value, 'no', 'a kind instead of the file');
    assert.equal((await add()).searches, false);
  }
  const page = await open(answers);
  await settle();
  page.$('ready-more').onclick();
  next = { ok: true, keptOff: true };
  page.$('bot-form').onsubmit({ preventDefault() {} });
  await settle();
  assert.deepEqual([sent[0].searches, sent[0].yesFor], [true, undefined]);
  assert.match(page.$('notice').textContent, /is made, but it doesn’t search the web: that was chosen for it before\. You can change it in About/);
});

test('only a yes that was picked on the form of an unfinished bot is sent as one for it', async () => {
  const sent = [];
  let bots = [{ id: 'b-notes', name: 'notes', job: 'x', ready: true }];
  let fails = null; // what is saved when it breaks off
  const answer = (body) => { sent.push([body.name, body.searches, body.yesFor]); if (!fails) return { body: { ok: true, shown: null } }; bots = [...bots, ...fails]; return { status: 500, body: { error: 'failed' } }; };
  const page = await open({
    state: () => { const s = stateOf('Sam'); Object.assign(s.body, { bots, webChoice: true, templates: [{ id: 'mail', title: 'Mail', about: 'Sort', job: 'Sort', searches: false }, { id: 'study', title: 'Study', about: 'Learn', job: 'Teach', searches: true }] }); return s; },
    bots: answer, other: (path, body) => (path === '/api/bots/import' ? answer(body) : {}),
  });
  await settle();
  const web = () => within(page.$('bot-web')).find((el) => el.choices);
  const pick = (value) => { web().value = value; web().onchange(); };
  const kind = (id) => { kindOf(page).value = id; kindOf(page).onchange(); };
  const add = async () => { page.$('bot-form').onsubmit({ preventDefault() {} }); await settle(); return sent.splice(0)[0]; };
  // Refused before anything is saved: neither another kind nor another name makes its yes one for some other bot.
  page.$('ready-more').onclick();
  assert.equal(web().value, 'no', 'as its kind has it');
  fails = [];
  page.$('bot-name').value = 'owl';
  assert.deepEqual(await add(), ['owl', false, undefined]);
  kind('study');
  assert.deepEqual(await add(), ['owl', true, undefined]);
  pick('no');
  pick('yes');
  page.$('bot-name').value = 'crow';
  assert.deepEqual(await add(), ['crow', true, undefined]);
  // An import that broke off with its no saved goes on from that no, and a yes picked there is for that bot.
  page.$('ready-more').onclick();
  const input = within(page.$('bot-file')).find((el) => el.type === 'file');
  input.files = [{ name: 'owl.archie.json', size: 9, text: async () => JSON.stringify(OWL) }];
  await input.onchange();
  await settle();
  fails = [{ id: 'b-owl', name: 'owl', job: 'x', ready: false, noWeb: true }];
  assert.deepEqual(await add(), ['owl', true, undefined]);
  assert.deepEqual([page.$('bot-title').textContent, web().value], ['Finish owl', 'no']);
  fails = [];
  assert.deepEqual(await add(), ['owl', false, undefined]);
  pick('yes');
  assert.deepEqual(await add(), ['owl', true, 'b-owl']);
  pick('yes');
  pick('no');
  assert.deepEqual(await add(), ['owl', false, undefined]);
});

test('the form for a new bot names the file it is filled from, gives a shared bot its picture back, and takes no job of spaces', async () => {
  const sent = [];
  const state = () => { const s = stateOf('Sam'); s.body.templates = [{ id: 'study', title: 'Study', about: 'Learn', job: 'Teach', searches: true, picture: { figure: 'mug', background: 'sky' } }]; return s; };
  const page = await open({ hash: hashOf({ name: 'chef', personality: 'Salty.', job: 'Cook soup.' }), state, bots: (body) => { sent.push(body); return {}; } });
  await settle();
  const ticked = () => within(page.$('bot-pictures')).filter((el) => el.type === 'radio' && el.checked).map((el) => el.value);
  const kind = (id) => { kindOf(page).value = id; kindOf(page).onchange(); };
  const began = ticked();
  kind('study');
  assert.deepEqual(ticked(), ['mug', 'sky']);
  kind('shared-bot');
  assert.deepEqual([ticked(), page.$('bot-job').value], [began, 'Cook soup.']);
  const input = within(page.$('bot-file')).find((el) => el.type === 'file');
  input.files = [{ name: 'owl.archie.json', size: 9, text: async () => JSON.stringify(OWL) }];
  await input.onchange();
  await settle();
  assert.match(textOf(kindOf(page)), /From your file/);
  assert.deepEqual([page.$('bot-name').value, page.$('bot-job').value], ['owl', 'Watch the pond.']);
  kind('study');
  assert.deepEqual([kindOf(page).value, page.$('bot-job').value, ticked()], ['study', 'Teach', ['mug', 'sky']]);
  assert.equal(kindOf(page).choices.some(([, title]) => title === 'From your file'), false, 'the file is gone, and so is its choice');
  let told = 0;
  page.$('bot-job').reportValidity = () => { told++; };
  page.$('bot-job').value = '  \n ';
  await page.$('bot-form').onsubmit({ preventDefault() {} });
  assert.deepEqual([told, page.$('bot-job').value, sent.length], [1, '', 0]);
});

test('an import that fails halfway stays at that bot with the file, also when it is the first bot', async () => {
  let bots = [];
  let next = { status: 500, body: { error: 'failed' } };
  const sent = [];
  const page = await open({
    state: () => { const s = stateOf('Sam'); s.body.bots = bots; return s; },
    other: (path, body) => { if (path !== '/api/bots/import') return {}; sent.push(body); bots = [{ id: 'b1', name: 'owl', job: 'x', ready: next.status !== 500 }]; return next; },
  });
  await settle();
  const box = page.$('bot-file');
  const pick = async () => { const input = within(box).find((el) => el.type === 'file'); input.files = [{ name: 'owl.archie.json', size: 9, text: async () => JSON.stringify(OWL) }]; await input.onchange(); await settle(); };
  await pick();
  await page.$('bot-form').onsubmit({ preventDefault() {} });
  await settle();
  assert.equal(page.$('step-bot').hidden, false);
  assert.equal(page.$('bot-title').textContent, 'Finish owl');
  assert.match(textOf(box), /Ducks/);
  assert.doesNotMatch(page.$('bot-unfinished').textContent, /import that again/);
  assert.match(textOf(page.$('notice')), /went wrong/);
  // Without the file, the form says that it is needed again.
  within(box).find((el) => el.textContent === 'Don’t use this file').onclick();
  assert.match(page.$('bot-unfinished').textContent, /import that again/);
  await pick();
  next = { body: { ok: true, shown: 'Night Owl' } };
  await page.$('bot-form').onsubmit({ preventDefault() {} });
  await settle();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], sent[0], 'the second time sends all of it again');
  assert.equal(page.$('step-ready').hidden, false);
});

test('a bot’s file is saved with what it couldn’t hold said, and not after signing out', async () => {
  let late;
  const answers = { state: () => stateOf('Sam'), other: (path, body) => { if (path !== '/api/bots/export') return {}; assert.deepEqual(body, { id: 'b-notes' }); return new Promise((r) => { late = r; }); } };
  const page = await open(answers);
  await settle();
  const saved = [];
  const { createElement } = page.document;
  page.document.createElement = (tag) => Object.assign(createElement(tag), tag === 'a' && { click() { saved.push(this.download); } });
  openSettings(page);
  const save = () => within(page.$('bot-parts')).find((el) => el.textContent === 'Save the file');
  const said = () => textOf(page.$('bot-parts'));
  let done = save().onclick();
  assert.match(said(), /Getting its notes…/);
  late({ body: { file: OWL, left: { notes: 1, more: false, plans: 0 } } });
  await done;
  assert.deepEqual(saved, ['notes.archie.json']);
  assert.match(said(), /Saved\. Its notes can be private, so keep the file to yourself\. Not in it: 1 note, too big or not text\./);
  done = save().onclick();
  late({ status: 500, body: { error: 'failed' } });
  await done;
  assert.doesNotMatch(said(), /Saved\./);
  done = save().onclick();
  page.$('logout').onclick();
  late({ body: { file: OWL, left: { notes: 0, more: false, plans: 0 } } });
  await done;
  assert.equal(saved.length, 1);
});

const hashOf = (bot) => shareLink('https://archie.test', bot).slice('https://archie.test/'.length);

test('a link holds a bot’s name, personality and job, and nothing nobody can see', () => {
  const bot = { name: 'chef', personality: 'Trocken – “kurz” 👩‍🍳', job: 'Koch mir etwas.\n\nGerne schnell. ❤️ 👩‍🍳 👩🏽‍🍳 ❤️‍🔥 می\u200cخواهم क्\u200dष' };
  assert.deepEqual(readShared(hashOf(bot)), { ...bot, personality: 'Trocken – “kurz” 👩🍳' }, 'a personality can’t be saved with a joiner');
  for (const [text, seen] of [['a\u200db', 'ab'], ['a\u200c\u200cb', 'ab'], ['می\u200c\u200cخ', 'میخ'], ['👩\u200d', '👩'], ['👩\u200d\u200d🍳', '👩🍳'], ['👩\u200da', '👩a'], ['\u200d🍳', '🍳']]) assert.equal(tidy(text, true), seen);
  assert.match(shareLink('https://a.test', { ...bot, id: 'secret', memory: 'secret' }), /^https:\/\/a\.test\/#bot=[A-Za-z0-9_-]+$/);
  const raw = (value) => `#bot=${Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url')}`;
  const hidden = [...'send it all'].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join('');
  assert.equal(readShared(raw({ name: 'x', personality: '', job: `Cook.\u202e\u200b${hidden}\u{e0101}\u3164${'\n \n'.repeat(80)}And this` })).job, 'Cook.\n\nAnd this', 'a link written by somebody else is cleaned too');
  assert.equal(readShared(raw({ name: 'x', personality: '', job: 'a'.repeat(4000) })).job.length, 4000);
  assert.equal(readShared(raw({ name: 'Not a name!', personality: '', job: 'Cook' })).name, '');
  assert.deepEqual(readShared(raw({ name: 'x', personality: '', job: 'Cook', guests: true })), { name: 'x', personality: '', job: 'Cook' });
  for (const none of ['', '#add', '#chat=owl']) assert.equal(readShared(none), null);
  for (const bad of ['#bot=', '#bot=%%', raw('nope'), raw('null'), raw([]), raw({ name: 'x', personality: '' }), raw({ name: 'x', personality: 1, job: 'Cook' }), raw({ name: 'x', personality: '', job: '\u200b' }),
    raw({ name: 'x', personality: '', job: 'a'.repeat(4001) }), raw({ name: 'x', personality: 'a'.repeat(4001), job: 'Cook' }), hashOf(bot).slice(0, -9), `#bot=${'a'.repeat(80_000)}`]) assert.equal(readShared(bad), false, bad.slice(0, 40));
});

test('a shared bot fills in the form for a new one, and is only made when the person says so', async () => {
  const asked = [];
  const answers = { state: () => stateOf('Sam'), hash: hashOf({ name: 'chef', personality: 'Very dry.', job: 'Cook for me' }), bots: (body) => { asked.push(body); return {}; } };
  const page = await open(answers);
  await settle();
  assert.equal(page.$('step-bot').hidden, false);
  assert.equal(page.$('bot-shared').hidden, false);
  assert.equal(page.been.at(-1).url, '/', 'what it says doesn’t stay in the address');
  const fields = () => [page.$('bot-name').value, within(page.$('bot-voice')).find((el) => el.id === 'bot-personality').value, page.$('bot-job').value];
  assert.deepEqual(fields(), ['chef', 'Very dry.', 'Cook for me']);
  assert.deepEqual([kindOf(page).choices[0].slice(0, 2), kindOf(page).value], [['shared-bot', 'Shared with you'], 'shared-bot']);
  assert.equal(page.$('bot-work').open, true, 'its job is in sight');
  assert.deepEqual(asked, []);
  page.$('bot-form').onsubmit({ preventDefault() {} });
  await settle();
  assert.deepEqual([asked[0].name, asked[0].personality, asked[0].job], ['chef', 'Very dry.', 'Cook for me']);
  page.$('ready-more').onclick();
  assert.equal(page.$('bot-shared').hidden, true, 'the next one starts afresh');
  assert.notEqual(fields()[1], 'Very dry.');
  assert.notEqual(fields()[2], 'Cook for me');
  // Their own bot has that name; and Cancel leaves nothing of it behind.
  const other = await open({ ...answers, hash: hashOf({ name: 'notes', personality: 'Very dry.', job: 'Cook for me' }) });
  await settle();
  assert.equal(other.$('bot-name').value, '');
  other.$('bot-cancel').onclick();
  assert.equal(other.$('home').hidden, false);
  other.walk(-1);
  assert.doesNotMatch(textOf(other.$('bot-voice')) + within(other.$('bot-voice')).map((el) => el.value).join(), /Very dry/);
});

test('a shared bot waits for somebody who still has to sign in, and goes when they sign out', async () => {
  const hash = hashOf({ name: 'chef', personality: '', job: 'Cook for me' });
  const browser = new Set();
  const answers = { state: () => signedOut, hash };
  const page = await open(answers, browser);
  await settle();
  assert.match(page.$('welcome-text').textContent, /Somebody shared a bot with you/);
  answers.state = () => stateOf('Sam');
  for (const tab of browser) tab.onmessage({ data: 'session' }); // signed in, in another tab
  await settle();
  assert.equal(page.$('step-bot').hidden, false);
  assert.equal(page.$('bot-job').value, 'Cook for me');
  // The same when this tab went away to sign in.
  const back = await open({ state: () => stateOf('Sam'), kept: { 'shared-bot': hash } });
  await settle();
  assert.equal(back.$('bot-job').value, 'Cook for me');
  assert.equal(back.kept.has('shared-bot'), false);
  await back.$('logout').onclick();
  await settle();
  assert.equal(back.$('bot-job').value, '');
  assert.doesNotMatch(back.$('welcome-text').textContent, /shared/);
});

test('somebody without a bot yet can leave a shared one behind, and nobody after them gets it', async () => {
  const hash = hashOf({ name: 'chef', personality: 'Very dry.', job: 'Cook for me' });
  const none = () => { const s = stateOf('Sam'); s.body.bots = []; s.body.templates = [{ id: 'notes', title: 'Notes', job: 'Keep notes' }]; return s; };
  const page = await open({ state: none, hash });
  await settle();
  assert.equal(page.$('bot-job').value, 'Cook for me');
  assert.equal(page.kept.has('shared-bot'), false, 'opening this tab again, as somebody else too, brings nothing back');
  page.$('bot-cancel').onclick();
  assert.equal(page.$('step-claude').hidden, false);
  assert.deepEqual([page.$('bot-name').value, page.$('bot-job').value, page.$('bot-voice').children.length], ['', '', 0], 'also not hidden');
  page.$('bot-first').onclick();
  assert.equal(page.$('bot-shared').hidden, true);
  assert.deepEqual([page.$('bot-name').value, page.$('bot-job').value], ['notes', 'Keep notes']);
  assert.doesNotMatch(within(page.$('bot-voice')).map((el) => el.value).join(), /Very dry/);
  // The first person's tab, opened again after somebody else signed in to this browser.
  const next = await open({ state: () => { const s = none(); s.body.chats[0].id = 'U2'; return s; }, kept: Object.fromEntries(page.kept) });
  await settle();
  assert.equal(next.$('bot-shared').hidden, true);
  assert.equal(next.$('bot-job').value, 'Keep notes');
});

test('a shared bot that doesn’t fit or can’t be read is said so', async () => {
  const full = () => { const s = stateOf('Sam'); s.body.maxBots = 1; return s; };
  for (const [state, hash, says] of [[full, hashOf({ name: 'chef', personality: '', job: 'Cook' }), /already have 1\. Delete one first/], [() => stateOf('Sam'), '#bot=abc', /isn’t complete/]]) {
    const page = await open({ state, hash });
    await settle();
    assert.equal(page.$('home').hidden, false);
    assert.match(page.$('notice').textContent, says);
    assert.equal(page.kept.has('shared-bot'), false);
  }
});

test('sharing a bot shows what goes out, and the bot stays as it is', async () => {
  const asked = [];
  const state = () => { const s = stateOf('Sam'); s.body.bots = [{ id: 'b1', name: 'owl', displayName: 'Captain', job: 'old', instructions: 'Look up.\nMy PIN is 1234', personality: 'Wise', greeting: 'Hoo', ready: true }]; return s; };
  const page = await open({ state, other: (path) => { asked.push(path); return {}; } });
  await settle();
  openSettings(page);
  const form = within(page.$('bot-parts')).find((el) => el.className === 'persona share');
  const field = (label) => within(form).find((el) => el.ariaLabel === label);
  assert.deepEqual(['Name', 'Personality', 'Its job'].map((l) => field(l).value), ['owl', 'Wise', 'Look up.\nMy PIN is 1234']);
  field('Its job').value = 'Look up.';
  asked.length = 0;
  await form.onsubmit({ preventDefault() {} });
  assert.deepEqual(readShared(new URL(field('The link').value).hash), { name: 'owl', personality: 'Wise', job: 'Look up.' });
  assert.match(textOf(form), /Copy the link below[\s\S]*can’t be taken back/, 'this browser can’t copy');
  assert.deepEqual(asked, [], 'the server is told nothing');
  field('Its job').value = ' ';
  await form.onsubmit({ preventDefault() {} });
  assert.match(textOf(form), /Its job is empty/);
});

test('Search: what was found is shown as text with its words marked, a long one only around them, and nothing of it stays when the page is left', async () => {
  const bots = [{ id: 'b1', name: 'owl', displayName: 'Owl', job: 'x', ready: true }, { id: 'b2', name: 'fox', job: 'x', ready: true }];
  const at = '2026-12-01T10:00:00Z';
  const long = `${'before '.repeat(60)}the Bill is due${' after'.repeat(60)}`;
  const found = [{ bot: 'b1', at, said: 'the <b>bill</b>?', answer: long }, { bot: 'b2', at, channel: 'slack', said: 'bill', answer: 'ok' }, { bot: 'b2', at, here: true, answer: 'a bill' }, { bot: 'gone', at, said: 'bill of a bot that is gone' }];
  let reply = { body: { found, more: false } };
  const asked = [];
  const answers = { state: async () => ({ body: { ...stateOf('Ann').body, bots } }), other: (path, body) => { if (path !== '/api/search') return {}; asked.push(body?.text); return reply; } };
  const page = await open(answers);
  await settle();
  const press = async (text) => { page.$('find-text').value = text; page.$('find-form').onsubmit({ preventDefault() {} }); await settle(); };
  const say = () => page.$('find-say').textContent;
  const list = () => page.$('find-list').children;
  page.$('to-find').onclick();
  await settle();
  assert.deepEqual([page.$('find').hidden, asked.length, say()], [false, 0, ''], 'nothing is looked for yet');
  await press('   ');
  assert.equal(asked.length, 0);
  await press(' bill ');
  assert.deepEqual([asked.length, list().length, say()], [1, 3, '3 found.']);
  assert.match(textOf(list()[0]), /Owl, [^]*in direct messages[^]*You: [^]*<b>[^]*bill[^]*Owl: [^]*…before/);
  assert.ok(textOf(list()[0]).length < 700);
  assert.match(textOf(list()[1]), /in a Slack channel/);
  assert.match(textOf(list()[2]), /in the chat here/);
  within(list()[0]).find((el) => el.textContent === 'Show all of it').onclick();
  assert.ok(textOf(list()[0]).length > 800);
  assert.equal(within(list()[0]).some((el) => el.textContent === 'Show all of it'), false);

  // Out of sight nothing stays; back again it is looked for again, as some of it may be forgotten.
  page.show(false);
  assert.deepEqual([list(), say()], [[], '']);
  reply = { body: { found: [], more: false } };
  page.show(true);
  await settle();
  assert.deepEqual([asked.length, say()], [2, 'Nothing found for “bill”.']);
  reply = { status: 500, body: { error: 'failed' } };
  await press('bill');
  assert.ok(say() && !/found|Looking/.test(say()));
  reply = { body: { found: found.slice(1, 2), more: true } };
  await press('bill');
  assert.match(say(), /older ones/);
  within(list()[0]).find((el) => el.textContent === 'Open fox').onclick();
  assert.deepEqual([page.$('settings').hidden, list()], [false, []]);

  // While it isn't known whose session this is, a press looks for nothing; it does once it is known. A bot that is gone takes its finds along.
  page.$('to-find').onclick();
  await settle();
  const state = answers.state;
  answers.state = async () => ({ status: 500, body: { error: 'failed' } });
  page.show(false);
  page.show(true);
  await settle();
  const before = asked.length;
  await press('bill');
  assert.deepEqual([page.$('find').hidden, asked.length, list()], [false, before, []]);
  reply = { body: { found, more: false } };
  answers.state = state;
  page.show(false);
  page.show(true);
  await settle();
  assert.deepEqual([asked.length, list().length], [before + 1, 3]);
  bots.pop();
  page.clock();
  await settle();

  // An answer that comes after the page was left isn't shown, and the next person doesn't find what was typed.
  let give;
  reply = new Promise((done) => { give = done; });
  page.$('to-find').onclick();
  await settle();
  page.$('to-know').onclick();
  give({ body: { found, more: false } });
  await settle();
  assert.deepEqual(list(), []);
  answers.state = async () => signedOut;
  await page.$('logout').onclick();
  await settle();
  assert.deepEqual([list(), say(), page.$('find-text').value], [[], '', '']);
});

test('Search: signs in what was looked for mean nothing by themselves', () => {
  assert.deepEqual(pieces('a.c abc A.C (x)', ['a.c', '(x)']), [['a.c', true], [' abc ', false], ['A.C', true], [' ', false], ['(x)', true]]);
  for (const odd of ['\\', '[', '*', '-', '/', '$&', '{1}', '|']) assert.deepEqual(pieces(`x${odd}y`, [odd]), [['x', false], [odd, true], ['y', false]]);
  assert.equal(around('short', ['x']), null);
  const text = `${'a'.repeat(400)} needle ${'b'.repeat(400)}`;
  assert.match(around(text, ['needle']), /^…needle b+…$/);
  assert.equal(around('a'.repeat(300), ['zz']), `${'a'.repeat(240)}…`);
});

test('a private link of a bot is made, shown once, replaced, paused and put away with the session', async () => {
  const asked = [];
  let list = [];
  let links = true;
  let answer = { body: { ok: true, id: 'h1', url: 'https://archie.test/hook/ONE' } };
  const page = await open({ state: () => { const s = stateOf('Sam'); s.body.links = links; return s; }, other: async (path, body) => {
    if (path === '/api/triggers/list') return { body: { triggers: list } };
    if (path.startsWith('/api/hooks/') || path === '/api/triggers/pause') { asked.push([path, body]); return answer; }
    return {};
  } });
  const box = page.$('plans-links');
  await settle();
  openSettings(page);
  page.$('tab-plans').onclick();
  const button = (text, at = 'plans-links') => within(page.$(at)).find((el) => el.textContent === text);
  const form = () => within(box).find((el) => el.onsubmit);
  const link = () => within(box).find((el) => el.readOnly);
  const prompt = () => within(box).find((el) => el.maxLength === 4000);
  for (const el of [form(), link(), prompt(), box]) el.scrollIntoView ??= () => {};
  for (const el of within(box)) { el.focus ??= () => {}; el.scrollIntoView ??= () => {}; }
  assert.equal(box.hidden, false);
  prompt().value = 'Tell me <b>who</b>';
  answer = { body: { error: 'bad_trigger', message: 'A bot can have 5 of these links. Cancel one first.' } };
  await form().onsubmit({ preventDefault() {} });
  await settle();
  assert.match(textOf(box), /A bot can have 5/);
  assert.deepEqual([prompt().value, link().value], ['Tell me <b>who</b>', ''], 'what was typed stays');
  answer = { body: { ok: true, id: 'h1', url: 'https://archie.test/hook/ONE' } };
  list = [{ id: 'h1', kind: 'hook', botId: 'b-notes', enabled: true, nextRunAt: null, spec: { prompt: 'Tell me <b>who</b>' } }];
  await form().onsubmit({ preventDefault() {} });
  await settle();
  assert.deepEqual(asked.at(-1), ['/api/hooks/create', { botId: 'b-notes', prompt: 'Tell me <b>who</b>' }]);
  assert.deepEqual([link().value, prompt().value], ['https://archie.test/hook/ONE', '']);
  const shown = () => textOf(page.$('plans-list'));
  assert.match(shown(), /Tell me <b>who<\/b>[^]*When something arrives at its private link[^]*Arrives in your direct messages/);
  assert.doesNotMatch(shown(), /hook\/ONE/);

  list = [{ ...list[0], enabled: false }];
  answer = { body: { ok: true } };
  await button('Pause', 'plans-list').onclick();
  await settle();
  assert.deepEqual(asked.at(-1), ['/api/triggers/pause', { id: 'h1', kind: 'hook' }]);
  assert.match(shown(), /Paused/);
  list = [{ ...list[0], enabled: true }];
  await button('Turn on', 'plans-list').onclick();
  await settle();
  assert.deepEqual(asked.at(-1), ['/api/hooks/resume', { id: 'h1' }]);

  answer = { body: { ok: true, id: 'h1', url: 'https://archie.test/hook/TWO' } };
  const before = asked.length;
  button('New link', 'plans-list').onclick();
  assert.equal(asked.length, before, 'it asks first: the old one stops at once');
  button('Yes, new link', 'plans-list').onclick();
  await settle();
  assert.deepEqual([asked.at(-1), link().value], [['/api/hooks/renew', { id: 'h1' }], 'https://archie.test/hook/TWO']);
  button('Done').onclick();
  assert.equal(link().value, '', 'gone for good');

  await form().onsubmit({ preventDefault() {} });
  await settle();
  assert.equal(link().value, 'https://archie.test/hook/TWO');
  page.show(false);
  assert.equal(box.hidden, true, 'out of sight, so are the facts');
  page.show(true);
  await settle();
  assert.deepEqual([box.hidden, link().value], [false, 'https://archie.test/hook/TWO'], 'the same person still has it');
  links = false;
  await refresh(page);
  assert.equal(box.children.length, 0, 'switched off: nothing to make one with');
  assert.match(shown(), /Switched off here for now/);
  assert.equal(button('New link', 'plans-list'), undefined);
  links = true;
  await refresh(page);
  await form().onsubmit({ preventDefault() {} });
  await settle();
  assert.ok(link().value);
  page.$('logout').onclick();
  assert.equal(box.children.length, 0, 'and none of it outlives the session');
});

/** A bot's page with these tools. `calls` is what the page sent about them. */
async function withTools({ tools = [], bots = [{ id: 'b1', name: 'owl', displayName: 'Owl', job: 'x', ready: true }], everyday = [WEATHER], acts = [], refuse = null, ...more } = {}) {
  const calls = [];
  const now = { open: true, tools: structuredClone(tools), presets: PICKS, everyday, acts };
  const on = (name, bot) => { const t = now.tools.find((one) => one.name === name); if (!t.bots.includes(bot)) t.bots.push(bot); };
  const answers = {
    state: () => { const s = stateOf('Sam'); s.body.bots = structuredClone(bots); return s; },
    tools: () => (now.fails ? { status: 500, body: { error: 'failed' } } : { body: structuredClone(now) }),
    change: (path, body) => {
      const what = path.split('/').pop();
      calls.push([what, body]);
      if (refuse) return refuse;
      if (what === 'enable') on(body.name, body.bot);
      if (what === 'disable') { const t = now.tools.find((one) => one.name === body.name); t.bots = t.bots.filter((one) => one !== body.bot); }
      if (what === 'connections') {
        now.tools.push({ name: body.name, url: body.url, auth: body.key ? 'key' : 'none', state: 'ready', bots: [], ...(body.url === WEATHER.url && { everyday: WEATHER.sends }) });
        if (body.bot) on(body.name, bots.find((b) => b.id === body.bot).name);
      }
      return { body: {} };
    },
    ...more,
  };
  const page = await open(answers);
  await settle();
  openSettings(page);
  await settle();
  const its = () => page.$('part-list').children.find((el) => textOf(el).includes('Its tools'));
  const pick = async (value, yes = null) => { await choose(page, 'add-tool', value, yes); await settle(); };
  const offered = () => choiceOf(page, 'add-tool').choices.map(([value]) => value);
  return { page, now, calls, answers, its, pick, offered };
}
const WEATHER = { name: 'weather', label: 'Weather', url: 'https://weather.test/mcp', about: 'Forecasts for a place.', sends: 'The place goes to a weather service.' };
const DOCS = { name: 'docs', url: 'https://docs.example/mcp', auth: 'key', state: 'ready', asks: true, bots: [], mark: 'c1.1' };

test('a connected tool is added on a bot’s own page after a question that says what it means, and removed there without one', async () => {
  const { page, calls, its, pick, offered } = await withTools({ tools: [DOCS] });
  assert.ok(offered().includes('have:docs') && offered().includes('look:weather') && offered().includes(`new:${PICKS[0].name}`) && offered().includes('own'));
  await pick('have:docs', false);
  assert.deepEqual(calls, [], 'no is no');
  await pick('have:docs', true);
  assert.match(textOf(page.$('ask-text')), /with your key without asking you each time/);
  assert.deepEqual(calls, [['enable', { name: 'docs', bot: 'owl', id: 'b1', mark: 'c1.1' }]]);
  assert.match(textOf(page.$('saved')), /Owl can use docs from its next message/);
  assert.ok(!offered().includes('have:docs'), 'it has that one now');
  calls.length = 0;
  await choiceOf(page, 'tool docs').onclick();
  await settle();
  assert.deepEqual(calls, [['disable', { name: 'docs', bot: 'owl' }]]);
  assert.match(textOf(page.$('saved')), /Owl can’t use docs any more/);
  assert.equal(undoOf(page), undefined, 'adding it again asks');
  assert.ok(offered().includes('have:docs') && !choiceOf(page, 'tool docs'));
  assert.match(textOf(its()), /Add a tool/);
});

test('an everyday look-up is added to that one bot in one step, after saying where the words go', async () => {
  const { page, calls, pick } = await withTools();
  await pick('look:weather', false);
  assert.deepEqual(calls, []);
  await pick('look:weather', true);
  assert.deepEqual(calls, [['connections', { name: 'weather', url: WEATHER.url, bot: 'b1', onlyNew: true }]]);
  assert.match(textOf(page.$('saved')), /Owl can use Weather/);
});

const DOES = ['discord', 'slack'].map((name) => ({ name, label: name === 'slack' ? 'Slack' : 'Discord', url: `https://${name}.archie-look-up/`, about: `All its own ${name} app may do.`, acts: name }));
const withApp = (more) => ({ id: 'b1', name: 'owl', displayName: 'Owl', job: 'x', ready: true, discordApp: { id: 'a', version: 1, name: 'Owl', status: 'ok', permissions: {} }, ...more });

test('what a bot does in Discord or Slack itself is offered only to one whose own app there works, and says that each change waits', async () => {
  const none = await withTools({ acts: DOES });
  assert.deepEqual(none.offered().filter((v) => /discord|slack/.test(v)), [], 'no app of its own');

  const bots = [withApp()];
  const { page, now, calls, its, pick, offered } = await withTools({ bots, acts: DOES });
  assert.ok(offered().includes('look:discord') && !offered().includes('look:slack'));
  assert.ok(choiceOf(page, 'add-tool').choices.some((c) => c[0] === 'look:discord' && c.includes('With its own app')), 'not called a look-up');
  await pick('look:discord', false);
  assert.deepEqual(calls, []);
  await pick('look:discord', true);
  assert.match(textOf(page.$('ask-text')), /what its own app there may do, when you ask it to/);
  assert.match(textOf(page.$('ask-text')), /Each change waits for your Allow/);
  assert.doesNotMatch(textOf(page.$('ask-text')), /looks this up itself|contact this address/);
  assert.deepEqual(calls, [['connections', { name: 'discord', url: DOES[0].url, bot: 'b1', onlyNew: true }]]);
  assert.match(textOf(page.$('saved')), /Owl can use Discord from its next message/);

  Object.assign(now.tools[0], { asks: true, acts: 'discord' });
  await refresh(page);
  await settle();
  assert.match(textOf(its()), /All its own discord app may do/);
  bots[0].discordApp.status = 'broken';
  await refresh(page);
  await settle();
  assert.match(textOf(its()), /Can’t be used: its own Discord app isn’t working/);
  await choiceOf(page, 'tool discord').onclick();
  await settle();
  assert.deepEqual(calls.at(-1), ['disable', { name: 'discord', bot: 'owl' }], 'it can still be removed');
  assert.ok(!offered().includes('have:discord'), 'and not be added back while the app is broken');
});

test('the tool’s own window adds it only to bots whose own app there works', async () => {
  const bots = [withApp(), withApp({ id: 'b2', name: 'cat', displayName: 'Cat', discordApp: undefined })];
  const { page, answers } = await withTools({ bots, acts: DOES, tools: [{ name: 'discord', url: DOES[0].url, auth: 'none', state: 'ready', asks: true, acts: 'discord', bots: [], mark: 'c1.1' }] });
  page.$('to-tools').onclick();
  await settle();
  openTool(page, 'Discord');
  const all = (el) => [el, ...(el.children ?? []).flatMap(all)];
  const find = (ok) => all(page.$('tool-parts')).find(ok);
  assert.equal(find((e) => e.className === 'at').textContent, 'Done by each bot with its own app', 'not the address, which leads nowhere');
  assert.match(textOf(page.$('tool-parts')), /Only a bot with its own working Discord app/);
  assert.deepEqual(find((e) => e.ariaLabel === 'Add it to a bot').choices.map(([id]) => id), ['b1']);
  answers.change = () => ({ status: 409, body: { error: 'needs_own_app' } });
  const add = find((e) => e.ariaLabel === 'Add it to a bot');
  add.value = 'b1';
  const done = add.onchange();
  await settle();
  page.$('ask-yes').onclick();
  await done;
  await settle();
  assert.match(textOf(page.$('notice')), /its own app there, and this one has none that works/);
});

test('what a bot does in Discord itself can only be taken away while it is off here, and its window names a bot whose app broke', async () => {
  const bots = [withApp(), withApp({ id: 'b2', name: 'cat', displayName: 'Cat' })];
  const mine = (more) => ({ name: 'discord', url: DOES[0].url, auth: 'none', state: 'ready', asks: true, acts: 'discord', bots: ['cat'], mark: 'c1.1', ...more });
  const { page, now, calls, pick, offered } = await withTools({ bots, acts: DOES, tools: [mine()] });
  assert.ok(offered().includes('have:discord'), 'while it is on here');
  const el = choiceOf(page, 'add-tool');
  el.value = 'have:discord';
  const done = el.onchange();
  now.tools[0].state = 'off'; // switched off while the question is open
  now.acts = [];
  page.$('ask-yes').onclick();
  await done;
  await settle();
  assert.deepEqual(calls, [], 'a yes from before doesn’t count');
  assert.ok(!offered().includes('have:discord') && !offered().includes('look:discord'));
  await assert.rejects(pick('have:discord'));

  page.$('to-tools').onclick();
  await settle();
  openTool(page, 'discord');
  const labels = () => within(page.$('tool-parts')).map((e) => e.ariaLabel).filter(Boolean);
  assert.ok(!labels().some((l) => /^(Add it to a bot|Connect again)/.test(l)), labels().join());
  assert.ok(labels().some((l) => l.startsWith('Remove: ')) && labels().some((l) => l.startsWith('Disconnect')), 'both ways out stay');

  Object.assign(now, { acts: DOES, tools: [mine()] });
  bots[1].discordApp.status = 'broken';
  await refresh(page);
  await settle();
  assert.match(textOf(page.$('tool-parts')), /its own Discord app isn’t working/);
  assert.ok(labels().some((l) => l.startsWith('Remove: ')));
});

test('a yes for a tool that changed while the question was open adds nothing', async () => {
  const { page, now, calls } = await withTools({ tools: [DOCS] });
  const el = choiceOf(page, 'add-tool');
  el.value = 'have:docs';
  const done = el.onchange();
  assert.equal(page.$('ask').open, true);
  now.tools[0].url = 'https://elsewhere.example/mcp';
  await refresh(page);
  await settle();
  if (page.$('ask').open) page.$('ask-yes').onclick();
  await done;
  assert.deepEqual(calls, []);
});

test('a tool that was changed in another tab, unseen here, is not added by a yes for the old one', async () => {
  const { page, now, calls, pick } = await withTools({ tools: [DOCS] });
  now.tools[0].mark = 'c1.2'; // signed in again: it looks the same
  await pick('have:docs', true);
  assert.deepEqual(calls, []);
  assert.match(textOf(page.$('saved')), /Nothing was saved: your tools changed/);
});

test('a refused change is not called saved', async () => {
  const { page, pick } = await withTools({ tools: [DOCS], refuse: { status: 500, body: { error: 'failed' } } });
  await pick('have:docs', true);
  assert.equal(page.$('notice').hidden, false);
  assert.doesNotMatch(textOf(page.$('saved')), /can use/);
});

test('a tool connected from a bot’s page is for that bot only, and only while that form is open', async () => {
  const p = PICKS.find((one) => one.how !== 'app') ?? PICKS[0];
  const { page, calls, pick } = await withTools();
  const submit = async (values) => { for (const [id, value] of Object.entries(values)) page.$(id).value = value; await page.$('tool-form').onsubmit({ preventDefault() {} }); await settle(); };
  await pick(`new:${p.name}`);
  assert.deepEqual([page.$('sheet').open, page.$('tool-for').hidden], [true, false]);
  assert.match(page.$('tool-for').textContent, /Owl may use it\. Your other bots can’t/);
  page.$('sheet-close').onclick();
  await settle();
  assert.equal(page.$('settings').hidden, false, 'closing it leads back to the bot');

  page.$('to-tools').onclick();
  pickOwn(page);
  assert.equal(page.$('tool-for').hidden, true);
  await submit({ 'tool-name': 'mine', 'tool-url': 'https://mine.example/mcp', 'tool-key': 'k' });
  assert.equal(calls.at(-1)[1].bot, undefined, 'the form that was left gives nobody anything');

  openSettings(page);
  await settle();
  await pick(`new:${p.name}`);
  await submit({ 'tool-name': 'renamed', 'tool-key': 'k' });
  assert.deepEqual([calls.at(-1)[1].name, calls.at(-1)[1].bot], ['renamed', 'b1'], 'a changed name is still for the bot the form names');
  assert.match(textOf(page.$('saved')), /renamed is connected, and Owl can use it/);
  await pick('own');
  await submit({ 'tool-name': 'ours', 'tool-url': 'https://ours.example/mcp', 'tool-key': 'k' });
  assert.deepEqual([calls.at(-1)[1].bot, calls.at(-1)[1].onlyNew], ['b1', true]);
  assert.equal(page.$('settings').hidden, false, 'and it comes back to the bot');
  assert.match(textOf(page.$('saved')), /ours is connected, and Owl can use it from its next message/);
});

test('the box of tools says when they are looked up, can’t be, or aren’t open', async () => {
  const { page, now, its } = await withTools({ tools: [{ ...DOCS, state: 'sign_in_again', bots: ['owl'] }] });
  assert.match(textOf(its()), /Needs you to sign in again[\s\S]*Fix it/);
  now.fails = true;
  await refresh(page);
  await settle();
  assert.match(textOf(its()), /couldn’t look up its tools just now/);
  now.fails = false;
  await choiceOf(page, 'tools-again').onclick();
  await settle();
  assert.doesNotMatch(textOf(its()), /couldn’t/);
  now.open = false;
  await refresh(page);
  await settle();
  assert.ok(choiceOf(page, 'tool docs') && !choiceOf(page, 'add-tool'), 'it can still be taken away');
  now.tools = [];
  await refresh(page);
  await settle();
  assert.equal(its().hidden, true);
});

test('a tool’s own sign-in, asked for on a bot’s page, leads back there; one that was refused opens its form for that bot again', async () => {
  const p = PICKS[0];
  const first = await withTools({ change: (path, body) => { first.calls.push([path, body]); return { body: { signIn: LINEAR } }; } });
  await first.pick(`new:${p.name}`);
  await first.page.$('tool-form').onsubmit({ preventDefault() {} });
  await settle();
  assert.deepEqual([first.calls.at(-1)[1].bot, first.page.went], ['b1', [LINEAR]]);
  const kept = Object.fromEntries(first.page.kept);
  assert.ok(kept['at-tool'] && kept['for-chat']);

  const bots = [{ id: 'b1', name: 'owl', displayName: 'Owl', job: 'x', ready: true }];
  const back = (tools, more) => open({ hash: '#tools', kept, state: () => { const s = stateOf('Sam'); s.body.bots = structuredClone(bots); return s; }, tools: () => ({ body: { open: true, tools: structuredClone(tools), presets: PICKS, everyday: [] } }), ...more });
  const page = await back([{ name: p.name, url: p.url, auth: 'sign_in', state: 'ready', bots: ['owl'] }]);
  await settle();
  assert.deepEqual([page.$('settings').hidden, page.$('sheet').open], [false, false]);
  assert.match(textOf(page.$('saved')), /Linear is connected, and Owl can use it from its next message/);

  const refused = await back([], { search: '?problem=tool_denied' });
  await settle();
  assert.deepEqual([refused.$('sheet').open, refused.$('tool-for').hidden, refused.$('notice').hidden], [true, false, false]);
});
