import { split } from '@archie/core';

// Claude writes Markdown; Slack has its own markup, and shows the rest as it is typed. This turns what differs into Slack's, in text that is escaped already.

const CODE = /```[\s\S]*?(?:```|$)|`[^`\n]+`/g;
const [HOLE, ADDRESS] = ['\uE000', '\uE001'];
const LINK = /\[([^[\]\n]{1,300})\]\((https?:\/\/[^\s()]+(?:\([^\s()]*\)[^\s()]*)*)\)/g;
/** An address on its own, without what ends the sentence or the bold around it. */
const BARE = /https?:\/\/[^\s\uE000]*[^\s\uE000*~_.,:;!?)\]}"'”’]/g;
/** Only where Slack would show it: not in the middle of a word or a path like src/** /x. */
const pair = (mark) => new RegExp(`(^|[\\s([{"'“‘:;,—–-])${mark}([^\\s*~](?:[^*~\\n]*[^\\s*~])?)${mark}(?=$|[\\s)\\]}"'”’.,:;!?—–-])`, 'gm');
const [BOLD, STRUCK] = [pair('\\*\\*'), pair('~~')];

/**
 * Bold, struck out, headings, lists, links and the language of a code block. Never longer than it was. Code stays as it is, and so does whatever isn't clearly
 * one of these. A link is written out with its address: a bot can't hide where one goes.
 */
export function slackText(text) {
  if (/[\uE000\uE001]/.test(text)) return text;
  const [code, addresses] = [[], []];
  const kept = (url) => { addresses.push(url); return ADDRESS; };
  return text.replace(CODE, (it) => { code.push(it.replace(/^```[\w+#.-]+[ \t]*\n/, '```\n')); return HOLE; })
    // Both kinds in one go, so that the addresses are kept in the order they are in.
    .replace(new RegExp(`${LINK.source}|${BARE.source}`, 'g'), (all, label, url) => (url === undefined ? kept(all) : label.trim() === url ? kept(url) : `${label.replace(BARE, kept)} (${kept(url)})`))
    .replace(/^ {0,3}#{1,6}[ \t]+(\S[^\n]*)$/gm, (_, title) => {
      const own = title.trimEnd().replace(/[ \t]#+$/, '').trimEnd();
      const plain = own.replace(BOLD, '$1$2');
      return /[*`\uE000\uE001]/.test(plain) ? own : `*${plain}*`; // a sign or an address inside would end the bold early
    })
    .replace(/^([ \t]*)[*-][ \t]+(?=\S)/gm, '$1• ')
    .replace(BOLD, '$1*$2*').replace(STRUCK, '$1~$2~')
    .replaceAll(ADDRESS, () => addresses.shift()).replaceAll(HOLE, () => code.shift());
}

const [FENCE, OPEN, CLOSE] = ['```', '```\n', '\n```'];

/**
 * Cut into messages, each to be read on its own: a code block that goes on in the next one is closed here and opened again there. Its text stays as it is,
 * but for the line end it is cut at: spaces at the start of a line mean something in code. Prose is cut as anywhere else.
 */
export function slackParts(text, max) {
  if (text.length <= max || !text.includes(FENCE)) return split(text, max);
  const out = [];
  let [rest, open] = [text, false];
  while ((open ? OPEN.length : 0) + rest.length > max) {
    const room = max - (open ? OPEN.length : 0) - CLOSE.length;
    const line = rest.lastIndexOf('\n', room);
    const code = (rest.slice(0, room).split(FENCE).length % 2 === 0) !== open; // is it code where the message is full?
    let at = Math.max(line, code ? -1 : rest.lastIndexOf(' ', room));
    if (at < room / 2) at = /[\uD800-\uDBFF]/.test(rest[room - 1]) ? room - 1 : room;
    let [inside, last] = [open, -1]; // last: where the last fence before the cut begins
    for (let s = rest.indexOf(FENCE); s >= 0 && s < at; s = rest.indexOf(FENCE, s + FENCE.length)) {
      if (s + FENCE.length > at && s > 0) { at = s; break; } // never through a fence
      [inside, last] = [!inside, s];
    }
    // Not between the line that opens a block and its first line: the block starts in the next message.
    if (inside && last > 0 && !rest.slice(last, at).includes('\n')) [at, inside] = [last, false];
    const part = rest.slice(0, at);
    rest = rest.slice(at);
    if (inside) rest = rest.replace(/^\n/, '');
    out.push(`${open ? OPEN : ''}${inside ? part : part.trimEnd()}${inside ? CLOSE : ''}`);
    open = inside;
    if (open && rest.startsWith(FENCE)) [rest, open] = [rest.slice(FENCE.length), false]; // it ended just there
    if (!open) rest = rest.replace(/^\s*\n/, '').replace(/^ +(?=\S)/, '');
  }
  if (rest.trim()) out.push(`${open ? OPEN : ''}${rest}`);
  return out;
}
