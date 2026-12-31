// A rule: when this happens, do that. Saved as fixed fields, matched and carried out by archie itself: Claude helps to write one down, and its owner
// allows it on a card, but no model decides whether it holds or does what it says. For now one kind: somebody writes to the bot in a channel, and its
// owner gets a message with what they wrote. The gateway matches (apps/gateway/src/rules.js), the database takes each message once
// (packages/db/src/rules.js) and the worker sends it (apps/worker/src/worker.js).
import { TriggerError } from './details.js';

export const RULES_PER_BOT = 10;
const WORDS_MAX = 5;
const WORD_MAX = 60;
/** Of what somebody wrote, in the message to the owner; there is a link to the rest. */
export const RULE_TEXT = 1200;
/** All of that message: one message in every chat app, also with the bot's name before it (Discord takes 2000), as a block cut in two isn't one any more. */
export const RULE_MESSAGE = 1850;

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

/** How long it is once it is sent: Discord's `](` gets a character more, so that it can't hide a link. */
export const sentLength = (text) => text.length + text.split('](').length - 1;

/**
 * The message to the owner. news: what the gateway took in; last: more of these are held back for now.
 * shown: they can read it where it was written. Without that they only learn that somebody wrote: neither what nor a link.
 * link: to where it was written, if there is one.
 */
export function ruleMessage({ spec, news, last = false }, { shown = false, link = null } = {}) {
  const text = String(news.text ?? '').trim();
  const hit = shown ? found(spec.words, text) : []; // which of the words it was is also something they wrote
  const first = [...text].slice(0, RULE_TEXT);
  const all = (what) => [
    `${news.own ? 'You' : 'Someone'} wrote to me in a ${SERVICES[news.to?.surface] ?? 'chat'} channel${hit.length ? `, with ${named(hit)} in it` : ''}${shown ? ':' : ', and it fits a rule you set.'}`,
    ...(shown ? [text ? quoted(what) : '(no words, only a file or a mention)']
      : [`I can't show you what they wrote, as I can't make sure that you can read that channel${news.to?.surface === 'slack' ? '. My Slack app needs channels:read for that, or groups:read if it is private' : ''}.`]),
    ...(shown && /^https:\/\/[^\s<>|]+$/.test(link ?? '') ? [link] : []),
    ...(last ? ['That is a lot in a short time, so I hold back more of these for now. You can see on my page when that happened.'] : []),
  ].join('\n');
  let kept = first.length;
  const cut = () => all(`${first.slice(0, kept).join('')}${kept < first.length || first.join('').length < text.length ? '…' : ''}`);
  while (shown && kept && sentLength(cut()) > RULE_MESSAGE) kept -= 1;
  return cut();
}
/** What stays of it in the bot's own conversation with its owner: that it happened, and never what somebody else wrote. */
export const ruleKept = ({ spec }) => `I told you about a message to me in a channel, by the rule you set: ${ruleWords(spec)}. What it said isn't kept here.`;
