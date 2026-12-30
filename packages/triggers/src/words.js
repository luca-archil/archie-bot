// What a watched page says, and what of that is new: two looks at a page are compared by their words, so that a script, a style, an
// address in a link or a number that is made anew for every visitor doesn't count as a change.

/** Elements whose content nobody reads. A drawing is only left out when it is closed: "<svg/>" has no content. */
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

/** The words of a page, a line for each paragraph, heading, item or row. It goes through the page once, however broken that is. */
export function wordsOfHtml(html) {
  const out = [];
  const open = /<(?:!--|[!?]|(\/?)([a-z][^\s/>]*))/gi;
  const never = new Set(); // elements that aren't closed anywhere further down, so that they are looked for once
  let at = 0;
  const upTo = (end) => { out.push(decoded(html.slice(at, end).replace(/\s+/g, ' '))); };
  for (let m = open.exec(html); m; m = open.exec(html)) {
    upTo(m.index);
    if (m[0] === '<!--') {
      const end = html.indexOf('-->', open.lastIndex);
      at = end < 0 ? html.length : end + 3;
    } else {
      at = endOfTag(html, open.lastIndex);
      const name = m[2]?.toLowerCase();
      if (name && !INLINE.has(name)) out.push(name === 'td' || name === 'th' ? ' ' : '\n');
      if (!m[1] && UNREAD.has(name) && !never.has(name)) {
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
  upTo(html.length);
  return tidyLines(out.join(''));
}

const LIST_MOST = 4000;
/** The lines of a that b doesn't have, each as often as it is missing there. */
function missing(a, b) {
  const has = new Map();
  for (const line of b) has.set(line, (has.get(line) ?? 0) + 1);
  const found = [];
  let size = 0;
  for (const line of a) {
    const left = has.get(line) ?? 0;
    if (left) { has.set(line, left - 1); continue; }
    if (size + line.length > LIST_MOST) { found.push(`${line.slice(0, LIST_MOST - size)}…`.toWellFormed()); break; }
    size += line.length;
    found.push(line);
  }
  return found;
}
/** What is on a page now and wasn't before, and the other way round. */
export function whatChanged(before, now) {
  const [a, b] = [before, now].map((text) => text.split('\n').filter(Boolean));
  return { new: missing(b, a), gone: missing(a, b) };
}

/** The line with which a bot answers a watch when there is nothing its owner wants to hear of. */
export const QUIET = '[quiet]';
/** Does it want to say nothing? A line of only that counts, also with a word of why before or after it. */
export const saysNothing = (reply) => /^[ \t`*_]*\[quiet\][ \t`*_.]*$/im.test(String(reply ?? ''));
