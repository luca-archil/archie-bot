// What a watched page says, and what of that is new: two looks at a page are compared by their words, so that a script, a style, an
// address in a link or a number that is made anew for every visitor doesn't count as a change.

/** Elements whose content nobody reads. A drawing that is never closed isn't left out. */
const UNREAD = new Set(['script', 'style', 'template', 'svg']);
/** Elements that go on in the same line. Every other one starts a new line, cells of a table apart. */
const INLINE = new Set(['a', 'abbr', 'b', 'bdi', 'bdo', 'cite', 'code', 'data', 'del', 'dfn', 'em', 'font', 'i', 'img', 'ins', 'kbd', 'label', 'mark', 'q', 's', 'samp', 'small', 'span',
  'strong', 'sub', 'sup', 'time', 'tt', 'u', 'var', 'wbr']);
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', euro: '€', pound: '£', yen: '¥', cent: '¢', copy: '©', reg: '®', trade: '™', ndash: '–', mdash: '—', hellip: '…',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', middot: '·', bull: '•', times: '×', deg: '°' };

const letter = (code) => (code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : ' ');
const decoded = (text) => text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,6}));/gi, (all, dec, hex, name) => (
  dec ? letter(Number(dec)) : hex ? letter(parseInt(hex, 16)) : Object.hasOwn(NAMED, name.toLowerCase()) ? NAMED[name.toLowerCase()] : all));

/** Lines without what can't be seen, and without empty ones. The database takes no \0. */
export const tidyLines = (text) => text.toWellFormed().split(/[\r\n\u2028\u2029]+/)
  .map((line) => line.replace(/[\p{Cc}\p{Zs}\u200b-\u200d\u2060\ufeff\u00ad]+/gu, ' ').trim()).filter(Boolean).join('\n');

/** Where the tag that starts before `at` ends: a ">" within quotes doesn't end it. */
function endOfTag(html, at) {
  const mark = /["'>]/g;
  mark.lastIndex = at;
  for (let m = mark.exec(html); m; m = mark.exec(html)) {
    if (m[0] === '>') return m.index + 1;
    const close = html.indexOf(m[0], m.index + 1);
    if (close < 0) break;
    mark.lastIndex = close + 1;
  }
  return html.length;
}

/** Goes through a page once, however broken it is, past comments and what nobody reads: text(from, to) for what is between tags, tag(name, from, to, closing) for each tag. tag may say true: enough.
 * xml: every element can close itself, as in "<script/>"; in HTML only a drawing can. */
function walk(html, xml, { text = () => {}, tag }) {
  const open = /<(?:!--|[!?]|(\/?)([a-z][^\s/>]*))/gi;
  const never = new Set(); // elements that aren't closed anywhere further down, so that they are looked for once
  let at = 0;
  for (let m = open.exec(html); m; m = open.exec(html)) {
    text(at, m.index);
    if (m[0] === '<!--') {
      const end = html.indexOf('-->', open.lastIndex);
      at = end < 0 ? html.length : end + 3;
    } else {
      at = endOfTag(html, open.lastIndex);
      const name = m[2]?.toLowerCase();
      if (name && tag(name, m.index, at, Boolean(m[1]))) return;
      const closed = (xml || name === 'svg') && html.endsWith('/>', at);
      if (!m[1] && !closed && UNREAD.has(name) && !never.has(name)) {
        const close = new RegExp(`</${name}(?=[\\s/>])`, 'gi');
        close.lastIndex = at;
        const end = close.exec(html);
        if (end) at = endOfTag(html, close.lastIndex);
        else if (name === 'svg') never.add(name);
        else at = html.length;
      }
    }
    open.lastIndex = at;
  }
  text(at, html.length);
}

/** The words of a page, a line for each paragraph, heading, item or row. xml: as for walk. */
export function wordsOfHtml(html, { xml = false } = {}) {
  const out = [];
  walk(html, xml, {
    text: (from, to) => { out.push(decoded(html.slice(from, to).replace(/\s+/g, ' '))); },
    tag: (name) => { if (!INLINE.has(name)) out.push(name === 'td' || name === 'th' ? ' ' : '\n'); },
  });
  return tidyLines(out.join(''));
}

/** What the href of a tag says, read attribute by attribute, so that nothing within another one's quotes counts. The first one counts. */
function hrefOf(tag) {
  for (const [, name, a, b, c] of tag.matchAll(/([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
    if (name.toLowerCase() === 'href') return a ?? b ?? c ?? null;
  }
  return null;
}

const MOST_LINKS = 1000;
/** Where a page leads: each https address once, with the words of its link. */
export function linksOfHtml(html, base, { xml = false } = {}) {
  const found = new Map();
  walk(html, xml, { tag(name, from, end, closing) {
    if (name !== 'a' || closing) return false;
    const href = hrefOf(html.slice(from + 2, Math.min(end, from + 4000)));
    const url = href && URL.parse(decoded(href).trim(), base);
    if (!url || url.protocol !== 'https:' || url.username || url.password || url.href.length > 2048) return false;
    url.hash = '';
    if (url.href === base.href || found.get(url.href)) return false;
    const words = wordsOfHtml(html.slice(end, end + 2000).split(/<\/?a(?=[\s>])/i, 1)[0]).replaceAll('\n', ' ');
    found.set(url.href, words.length > 150 ? `${words.slice(0, 150).toWellFormed()}…` : words);
    return found.size >= MOST_LINKS;
  } });
  return [...found].map(([url, words]) => ({ url, words }));
}

const LIST_MOST = 8000;
/** The lines of a that b doesn't have, each as often as it is missing there. */
function missing(a, b) {
  const has = new Map();
  for (const line of b) has.set(line, (has.get(line) ?? 0) + 1);
  return a.filter((line) => {
    const left = has.get(line) ?? 0;
    if (left) has.set(line, left - 1);
    return !left;
  });
}
function cut(lines) {
  const found = [];
  let size = 0;
  for (const line of lines) {
    if (size + line.length > LIST_MOST) { found.push(`${line.slice(0, LIST_MOST - size)}…`.toWellFormed()); break; }
    size += line.length;
    found.push(line);
  }
  return found;
}
const LONG = 1000; // a line of more is shown in pieces
const AROUND = [100, 20, 0]; // letters before and after a change in one, less when there are too many changes to show
const PIECE = 1500; // most of one change, its start and its end
const SAME = 3; // words in a row that make it the same place again
/** The words of a text and where they are, then an end that both texts have. A script without spaces goes letter by letter. */
function wordsIn(text) {
  const words = [...text.matchAll(/[\p{Script=Latin}\p{N}.,$€£%-]{1,60}|\S/gu)].map((m) => ({ word: m[0], from: m.index, to: m.index + m[0].length }));
  for (let i = 0; i < SAME; i++) words.push({ word: '\n', from: text.length, to: text.length });
  return words;
}
/** Where two texts differ, as pairs of [from, to] in words. After a difference it goes on at the nearest place that is the same in both, so the work grows with the
 * length of the texts and not with how much they differ. */
function differences(a, b) {
  const key = (words, i) => words.slice(i, i + SAME).map((w) => w.word).join(' ');
  const places = new Map();
  for (let i = 0; i + SAME <= b.length; i++) {
    const k = key(b, i);
    if (places.has(k)) places.get(k).push(i); else places.set(k, [i]);
  }
  const nextPlace = (k, from) => {
    const all = places.get(k) ?? [];
    let [low, high] = [0, all.length];
    while (low < high) { const mid = (low + high) >> 1; if (all[mid] < from) low = mid + 1; else high = mid; }
    return all[low];
  };
  const found = [];
  let [x, y] = [0, 0];
  while (x < a.length && y < b.length) {
    if (a[x].word === b[y].word) { x++; y++; continue; }
    let best = Infinity;
    let to = [a.length, b.length];
    for (let i = x; i + SAME <= a.length && i - x < best; i++) {
      const place = nextPlace(key(a, i), y);
      if (place !== undefined && i - x + place - y < best) { best = i - x + place - y; to = [i, place]; }
    }
    found.push([[x, to[0]], [y, to[1]]]);
    [x, y] = to;
  }
  return found;
}
/** The changed places of a text, each with some of what stands around it. */
function pieces(text, words, ranges, around) {
  const parts = [];
  const add = (from, to) => { const last = parts.at(-1); if (last && from <= last[1]) last[1] = Math.max(last[1], to); else parts.push([from, to]); };
  for (const [first, end] of ranges) {
    if (first === end) continue;
    const from = Math.max(0, words[first].from - around);
    const to = Math.min(text.length, words[end - 1].to + around);
    if (to - from > PIECE) { add(from, from + PIECE / 2); add(to - PIECE / 2, to); } else add(from, to);
  }
  return parts.map(([from, to]) => `${from ? '…' : ''}${text.slice(from, to)}${to < text.length ? '…' : ''}`.toWellFormed());
}
/** What is on a page now and wasn't before, and the other way round. Both are empty when only the order changed. */
export function whatChanged(before, now) {
  const [a, b] = [before, now].map((text) => text.split('\n').filter(Boolean));
  const [fresh, gone] = [missing(b, a), missing(a, b)];
  if (fresh.length && gone.length && [...fresh, ...gone].some((line) => line.length > LONG)) {
    const texts = [fresh.join('\n'), gone.join('\n')];
    const words = texts.map(wordsIn);
    const found = differences(...words);
    const shown = texts.map((text, i) => {
      const lists = AROUND.map((around) => pieces(text, words[i], found.map((pair) => pair[i]), around));
      return lists.find((list) => list.join('').length <= LIST_MOST) ?? lists.at(-1);
    });
    if (shown.some((list) => list.length)) return { new: cut(shown[0]), gone: cut(shown[1]) };
  }
  return { new: cut(fresh), gone: cut(gone) };
}

/** The answer with which a bot answers a watch when there is nothing its owner wants to hear of. */
export const QUIET = '[quiet]';
/** Does it want to say nothing? Only when that is the whole answer: a message that also has other words is sent, as it could be what its owner waits for. */
export const saysNothing = (reply) => /^[\s`*_]*\[quiet\][\s`*_.]*$/i.test(String(reply ?? ''));
