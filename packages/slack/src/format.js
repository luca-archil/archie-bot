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

/** Cut into messages, each to be read on its own: a code block that goes on in the next one is closed here and opened again there. */
export function slackParts(text, max) {
  if (text.length <= max || !text.includes(FENCE)) return split(text, max);
  const out = [];
  let open = false;
  for (const part of split(text, max - OPEN.length - CLOSE.length)) {
    const inside = open;
    if (part.split(FENCE).length % 2 === 0) open = !open;
    out.push(`${inside ? OPEN : ''}${part}${open ? CLOSE : ''}`);
  }
  return out;
}
