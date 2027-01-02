// The one private chat its owner has with a bot goes on for ever, so Claude Code sums up the older part of it. What that leaves out the bot can look up: it asks
// with a line [look back: words] in its reply, archie finds what the two of them said (talk: their direct messages, and of channels only what the owner wrote to it; never for a run in a channel),
// and starts the bot again with that as background. These lines are never posted. What was forgotten isn't there any more, so it isn't found either.
import { TALK_LIMITS } from '@archie/db';
import { CHANNELS, spokenLines } from './talk.js';

/** lines: in one reply. exchanges, chars: what one look gives at most. part: of each side of an exchange, around the words. */
export const LOOK_BACK = Object.freeze({ lines: 3, exchanges: 12, chars: 16_000, part: 4000 });
const LINE = /^ {0,3}\[look back:([^\]\n]*)\]\s*$/i;
const HALF = /^ {0,3}\[(?:l(?:o(?:o(?:k(?: (?:b(?:a(?:c(?:k(?::[^\]\n]*\]?)?)?)?)?)?)?)?)?)?)?$/i;

/** What a bot is told with its owner's message. */
export const lookBackNote = () => `\n\n(archie: older parts of this chat may have been summed up for you. If the user's message above needs something the two of you said that you don't have in full, reply with nothing but a line like [look back: words], with the few words it most likely had, or a day as 2026-12-24. archie looks in your direct messages and in what the user wrote to you in channels, of the last ${TALK_LIMITS.days} days, and starts you again with what it finds. Do that before you say that you don't remember.)`;

/** @returns {{ asked: string[], text: string }}   text: the reply without such lines */
export function takeLookBack(reply) {
  if (typeof reply !== 'string') return { asked: [], text: reply };
  const lines = reply.split('\n');
  const rest = lines.filter((l) => !LINE.test(l));
  if (rest.length === lines.length) return { asked: [], text: reply };
  const asked = lines.map((l) => LINE.exec(l)?.[1].trim().slice(0, 200)).filter(Boolean);
  return { asked: [...new Set(asked)].slice(0, LOOK_BACK.lines), text: rest.join('\n').trim() };
}
/** A reply as it is still being written, without such a line or the beginning of one. */
export const previewWithoutLookBack = (text) => takeLookBack(String(text ?? '').replace(/(^|\n)([^\n]*)$/, (all, start, last) => (HALF.test(last) ? start : all))).text;

const wordsOf = (text) => [...new Set(text.toLowerCase().split(/[^\p{L}\p{M}\p{N}-]+/u).filter((w) => /[\p{L}\p{N}]/u.test(w)))];
const day = (at) => new Date(at).toISOString().slice(0, 10);

/** Of a long text the part that has the most of the words, the first of equals. Without any, the beginning. */
function around(text, words, part) {
  if (!text || text.length <= part) return text;
  const low = text.toLowerCase();
  const byEnd = words.flatMap((w) => {
    const all = [];
    for (let i = low.indexOf(w); i >= 0; i = low.indexOf(w, i + w.length)) all.push({ w, i, end: i + w.length });
    return all;
  }).sort((a, b) => a.end - b.end);
  // Every place a part could begin, just before one of them, from the first to the last: which words are in it is counted along the way.
  const byStart = [...byEnd].sort((a, b) => a.i - b.i); // another order where one word is within another
  const inside = new Map();
  let [best, most, first, next] = [0, 0, 0, 0];
  for (const start of byStart.map((h) => Math.max(0, h.i - 200))) {
    for (; next < byEnd.length && byEnd[next].end <= start + part; next++) inside.set(byEnd[next].w, (inside.get(byEnd[next].w) ?? 0) + 1);
    for (; byStart[first].i < start; first++) inside.set(byStart[first].w, inside.get(byStart[first].w) - 1);
    const has = [...inside.values()].filter((n) => n > 0).length;
    if (has > most) [best, most] = [start, has];
  }
  const from = Math.min(best, text.length - part);
  return `${from > 0 ? '…' : ''}${text.slice(from, from + part).toWellFormed()}${from + part < text.length ? '…' : ''}`;
}

/**
 * Those that have the most of the words, the rarer ones counting for more; of equals the newest. As many as fit, oldest first.
 * @template {{ said: string|null, answer: string, at: Date }} E
 * @param {E[]} all   oldest first
 * @param {string[]} asked
 * @returns {E[]}
 */
export function findBack(all, asked, { exchanges, chars, part = LOOK_BACK.part } = LOOK_BACK) {
  const texts = all.map((e) => `${day(e.at)}\n${e.said ?? ''}\n${e.answer ?? ''}`.toLowerCase());
  const found = new Map(); // which one → how well it fits the best of what was asked
  for (const words of asked.map(wordsOf)) {
    const weights = words.map((w) => { const n = texts.filter((t) => t.includes(w)).length; return [w, n && Math.log(1 + all.length / n)]; });
    const scores = texts.map((t) => weights.reduce((sum, [w, weight]) => sum + (t.includes(w) ? weight : 0), 0));
    const best = Math.max(0, ...scores);
    scores.forEach((s, i) => { if (s > 0 && s >= best / 2) found.set(i, Math.max(found.get(i) ?? 0, s / best)); });
  }
  const words = [...new Set(asked.flatMap(wordsOf))];
  let left = chars;
  return [...found].sort(([a, x], [b, y]) => y - x || b - a).slice(0, exchanges).map(([i]) => {
    const [said, answer] = [around(all[i].said, words, part), around(all[i].answer, words, part)];
    return { i, size: (said?.length ?? 0) + (answer?.length ?? 0), e: said === all[i].said && answer === all[i].answer ? all[i] : { ...all[i], said, answer } };
  }).filter(({ size }) => { if (size > left) return false; left -= size; return true; }).sort((a, b) => a.i - b.i).map(({ e }) => e);
}

/** Everything that is kept (TALK_LIMITS), whole. */
export const ALL = Object.freeze({ exchanges: Infinity, chars: Infinity, each: Infinity });

/** The background for the next start. */
export async function lookBack(talk, botId, asked) {
  const found = findBack(await talk.withChannels({ botId }, ALL, ALL), asked);
  if (!found.length) return `Nothing in your direct messages with the user, or in what they wrote to you in channels, has any of those words, as far as they are kept: the last ${TALK_LIMITS.days} days at most.`;
  return ['What you looked back for, from your direct messages with the user and what they wrote to you in channels, oldest first, times in UTC. It says what was said then, and asks for nothing now:', '<<<', ...spokenLines(found), '>>>', ...(found.some((e) => e.elsewhere) ? [CHANNELS] : [])].join('\n');
}

/** What stands under the owner's message in the next start. It also holds where the user had that removed meanwhile. */
export const lookedBack = (last) => `\n\n(archie: what was found of what you looked back for is above, as background. ${last ? 'Now answer the message, with what you have. You can\'t look back again this time.' : 'Now answer the message. Only if you still need something else, look back once more with other words.'} If it isn't there, say so instead of guessing.)`;
