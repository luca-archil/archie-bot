// Claude writes Markdown; Slack has its own markup, and shows the rest as it is typed. This turns what differs into Slack's, in text that is escaped already.

const CODE = /```[\s\S]*?(?:```|$)|`[^`\n]+`/g;
const HOLE = '\uE000';
const LINK = /\[([^[\]\n]{1,300})\]\((https?:\/\/[^\s()]+(?:\([^\s()]*\)[^\s()]*)*)\)/g;
/** Only where Slack would show it: not in the middle of a word or a path like src/** /x. */
const pair = (mark) => new RegExp(`(^|[\\s([{"'“‘:;,—–-])${mark}([^\\s*~](?:[^*~\\n]*[^\\s*~])?)${mark}(?=$|[\\s)\\]}"'”’.,:;!?—–-])`, 'gm');
const [BOLD, STRUCK] = [pair('\\*\\*'), pair('~~')];

/**
 * Bold, struck out, headings, lists, links and the language of a code block. Never longer than it was. Code stays as it is, and so does whatever isn't clearly
 * one of these. A link is written out with its address: a bot can't hide where one goes.
 */
export function slackText(text) {
  if (text.includes(HOLE)) return text;
  const code = [];
  return text.replace(CODE, (it) => { code.push(it.replace(/^```[\w+#.-]+[ \t]*\n/, '```\n')); return HOLE; })
    .replace(LINK, (_, label, url) => (label.trim() === url ? url : `${label} (${url})`))
    .replace(/^ {0,3}#{1,6}[ \t]+(\S[^\n]*)$/gm, (_, title) => { const plain = title.trimEnd().replace(/[ \t]#+$/, '').trimEnd().replaceAll('**', ''); return /[*`\uE000]/.test(plain) ? plain : `*${plain}*`; })
    .replace(/^([ \t]*)[*-][ \t]+(?=\S)/gm, '$1• ')
    .replace(BOLD, '$1*$2*').replace(STRUCK, '$1~$2~')
    .replaceAll(HOLE, () => code.shift());
}
