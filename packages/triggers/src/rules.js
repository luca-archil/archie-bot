// A rule: when this happens, do that. Saved as fixed fields, matched and carried out by archie itself: Claude helps to write one down, and its owner
// allows it on a card, but no model decides whether it holds or does what it says. For now one kind: somebody writes to the bot in a channel, and its
// owner gets a message with what they wrote. The gateway matches (apps/gateway/src/rules.js), the database takes each message once
// (packages/db/src/rules.js) and the worker sends it (apps/worker/src/worker.js).
import { TriggerError } from './details.js';

export const RULES_PER_BOT = 10;
const WORDS_MAX = 5;
const WORD_MAX = 60;
/** Of what somebody wrote, in the message to the owner: it fits one message in every chat app, and there is a link to the rest. */
export const RULE_TEXT = 1200;

const tidy = (text) => text.normalize('NFC').replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim();
/** A letter, a number, or what belongs to one: next to a word, it makes it another word. */
const PART = '[\\p{L}\\p{M}\\p{N}_]';

/** What is kept of a new one. words: any of them; none: every message to the bot. who: 'others' leaves out the owner's own messages. */
export function ruleSpec({ on, who, words, do: act }) {
  if (on !== 'mention') throw new TriggerError('A rule can only start when somebody writes to me in a channel.');
  if (act !== 'message') throw new TriggerError('A rule can only send you a message.');
  if (!['anyone', 'others'].includes(who ?? 'anyone')) throw new TriggerError('A rule is for what anyone writes, or anyone but you.');
  const list = words ?? [];
  if (!Array.isArray(list) || list.length > WORDS_MAX) throw new TriggerError(`Give at most ${WORDS_MAX} words to look for.`);
  const kept = new Map();
  for (const word of list) {
    const text = typeof word === 'string' ? tidy(word) : '';
    if (!/^[\p{L}\p{N}#$][\p{L}\p{M}\p{N} .@_+'&/#%-]*$/u.test(text) || text.length > WORD_MAX) throw new TriggerError(`Give each word to look for in plain letters and numbers, at most ${WORD_MAX}.`);
    const same = text.toLowerCase();
    if (!kept.has(same)) kept.set(same, text);
  }
  return { on, who: who ?? 'anyone', words: [...kept.values()], do: act };
}

const named = (words) => words.map((w) => `“${w}”`).join(' or ');
/** All of it in words, from the saved fields: what the card shows is what is kept. */
export const ruleWords = ({ who, words }) => `when ${who === 'others' ? 'anyone but you' : 'anyone'} writes to me in a channel${words.length ? ` with ${named(words)} in it` : ''}, message you what they wrote, with a link`;

/** Which of its words are in there: whole words, in capitals or not. */
function found(words, text) {
  const all = tidy(text).toLowerCase();
  return words.filter((w) => new RegExp(`(?<!${PART})${tidy(w).toLowerCase().replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&').replaceAll('\\-', '-')}(?!${PART})`, 'u').test(all));
}
/** Does it hold for what somebody wrote to the bot? own: it was the bot's owner. */
export const ruleHolds = ({ on, who, words }, { text, own }) => on === 'mention' && !(own && who === 'others') && (!words.length || found(words, text ?? '').length > 0);

const SERVICES = { slack: 'Slack', discord: 'Discord' };
/** Somebody else wrote it, so nothing in it can mention, link, format or hide anything: shown as it is, in a block that it can't end. */
const quoted = (text) => `\`\`\`\n${text.replace(/`/g, "'").replace(/\r\n?/g, '\n').replace(/(?![\n\t\u200d])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Cs}]/gu, '')}\n\`\`\``;

/** The message to the owner. news: what the gateway took in; link: to where it was written, if there is one; last: more of these are held back for now. */
export function ruleMessage({ spec, news, last = false }, link = null) {
  const text = String(news.text ?? '').trim();
  const hit = found(spec.words, text);
  const cut = [...text].slice(0, RULE_TEXT).join('');
  return [
    `${news.own ? 'You' : 'Someone'} wrote to me in a ${SERVICES[news.to?.surface] ?? 'chat'} channel${hit.length ? `, with ${named(hit)} in it` : ''}:`,
    text ? quoted(cut.length < text.length ? `${cut}…` : cut) : '(no words, only a file or a mention)',
    ...(/^https:\/\/[^\s<>|]+$/.test(link ?? '') ? [link] : []),
    ...(last ? ['That is a lot in a short time, so I hold back more of these for now. You can see on my page when that happened.'] : []),
  ].join('\n');
}
/** What stays of it in the bot's own conversation with its owner: that it happened, and never what somebody else wrote. */
export const ruleKept = ({ spec }) => `I told you about a message to me in a channel, by the rule you set: ${ruleWords(spec)}. What it said isn't kept here.`;
