// "Search", on archie's page: what was said with the bots lately (apps/web/src/api/search.js). app.js says when it is on the screen.
// All of it was typed in a chat or written by a bot, so it is only ever set as text.

const SERVICES = { slack: 'Slack', discord: 'Discord' };
const ANSWER_MS = 10_000;
const BEFORE = 60; // how much is shown before the first word that was found, and how much of a text at all
const SHOWN = 240;

const wordsOf = (text) => [...new Set(text.trim().split(/\s+/).filter(Boolean))].sort((a, b) => b.length - a.length);
/** A text in pieces, [text, found]: a word that was looked for is a piece of its own. */
export function pieces(text, words) {
  if (!words.length) return [[text, false]];
  const any = new RegExp(`(${words.map((w) => w.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')).join('|')})`, 'giu');
  return text.split(any).map((piece, i) => [piece, i % 2 === 1]).filter(([piece]) => piece);
}
/** The part of a text around the first word that was found, on one line, or null if the text is short enough to show whole. */
export function around(text, words) {
  if (text.length <= SHOWN) return null;
  const line = text.replace(/\s+/g, ' ');
  const parts = pieces(line, words);
  const first = parts.findIndex(([, found]) => found);
  const at = first < 0 ? 0 : parts.slice(0, first).reduce((n, [piece]) => n + piece.length, 0);
  const from = at <= BEFORE ? 0 : line.indexOf(' ', at - BEFORE) + 1 || at;
  const start = from > at ? at : from;
  return `${start ? '…' : ''}${line.slice(start, start + SHOWN).toWellFormed()}${line.length > start + SHOWN ? '…' : ''}`;
}

/**
 * @param {{ $: Function, call: Function, face: Function, open: Function, document: Document, AbortSignal: typeof AbortSignal, problem: (err: Error) => string }} o
 *   face: a bot's small picture. open: opens a bot
 */
export function createSearch({ $, call, face, open, document, AbortSignal, problem }) {
  const field = $('find-text');
  let bots = [];
  let asked = ''; // what the list is about
  let looks = 0; // which look is the latest
  let shown = false;
  const make = (tag, textContent, more = {}) => Object.assign(document.createElement(tag), { textContent, ...more });
  const nameOf = (b) => b.displayName || b.name;

  async function look() {
    const mine = ++looks;
    const words = wordsOf(asked);
    $('find-list').replaceChildren();
    $('find-say').textContent = 'Looking…';
    let answer;
    let failed;
    try { answer = await call('/api/search', { text: asked }, AbortSignal.timeout(ANSWER_MS)); } catch (err) { failed = problem(err); }
    if (mine !== looks) return; // left, or asked something else
    if (failed) { $('find-say').textContent = failed; return; }
    const found = answer.found.filter((f) => bots.some((b) => b.id === f.bot));
    $('find-say').textContent = !found.length ? `Nothing found for “${asked}”.` : answer.more ? `The latest ${found.length}. There are older ones: add a word to find them.` : found.length === 1 ? '1 found.' : `${found.length} found.`;
    $('find-list').replaceChildren(...found.map((f) => row(f, words)));
  }
  /** One find: who and when, what was said, and the way to that bot. */
  function row(f, words) {
    const i = bots.findIndex((b) => b.id === f.bot);
    const name = nameOf(bots[i]);
    const li = make('li', '');
    const when = new Date(f.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
    const head = make('p', '', { className: 'from' });
    head.append(face(bots[i], i), make('span', [name, when, f.channel ? `in a ${SERVICES[f.channel] ?? 'chat'} channel` : f.here ? 'in the chat here' : 'in direct messages'].join(', ')));
    li.append(head);
    const texts = [['You', f.said], [name, f.answer]].filter(([, text]) => text);
    const said = make('div', '', { tabIndex: -1 });
    const draw = (whole) => said.replaceChildren(...texts.map(([who, text]) => {
      const p = make('p', '', { className: 'fact' });
      p.append(make('b', `${who}: `), ...pieces(whole ? text : around(text, words) ?? text, words).map(([piece, is]) => make(is ? 'mark' : 'span', piece)));
      return p;
    }));
    draw(false);
    const row = make('div', '', { className: 'row' });
    if (texts.some(([, text]) => around(text, words) !== null)) {
      const all = make('button', 'Show all of it', { className: 'quiet small', ariaLabel: `Show all of it: ${name}, ${when}`, onclick: () => { draw(true); all.remove(); said.focus({ preventScroll: true }); } });
      row.append(all);
    }
    row.append(make('button', `Open ${name}`, { className: 'quiet small', onclick: () => open(bots[i]) }));
    li.append(said, row);
    return li;
  }
  function clear() {
    looks++;
    $('find-list').replaceChildren();
    $('find-say').textContent = '';
  }
  $('find-form').onsubmit = (e) => {
    e.preventDefault();
    asked = field.value.trim();
    if (!shown) return; // not known whose session this is: show looks once it is
    if (asked) look(); else { clear(); field.focus(); }
  };
  return {
    /** It is on the screen, with these bots. What was looked for before is looked for again: some of it may be forgotten since. */
    show(now) {
      if (document.hidden) return; // it looks when it is back in sight
      const gone = bots.some((b) => !now.some((x) => x.id === b.id));
      bots = now;
      if (shown && !gone) return;
      shown = true;
      if (asked) { field.value ||= asked; look(); }
    },
    /** It left the screen, or it isn't known any more whose session this is: nothing that was found stays on the page. */
    hide() {
      shown = false;
      clear();
    },
    /** The next one here may be somebody else: what was typed goes too. */
    drop() {
      this.hide();
      asked = field.value = '';
      bots = [];
    },
  };
}
