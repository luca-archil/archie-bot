/**
 * Emoji reactions, like a person's. A bot reacts to the message it is answering by starting its reply with a line
 * like [react: thumbsup] (at most two). The worker takes those lines out, reacts, and posts the rest. Only the message
 * that started the run can be reacted to, and only with these emoji: they exist in every Slack workspace and on Discord.
 */
export const REACTIONS = Object.freeze({
  thumbsup: '👍', heart: '❤️', eyes: '👀', tada: '🎉', white_check_mark: '✅', joy: '😂', thinking_face: '🤔',
  raised_hands: '🙌', pray: '🙏', fire: '🔥', '100': '💯', smile: '😄', muscle: '💪', rocket: '🚀', sparkles: '✨',
});
export const REACTIONS_MAX = 2;

const FALLBACK = 'thumbsup'; // for a reply that is nothing but reactions we don't have
const DIRECTIVE = /^\s*\[react:([^\]\n]*)\][^\S\n]*(.*)$/i;
const HALF = /^\s*\[(r(e(a(c(t(:[^\]\n]*)?)?)?)?)?)?$/i;

/** What a bot is told, in the message of a run that has a message to react to. */
export const reactionNote = () => `\n\n(archie: you may react to the message above, as a person would, by starting your reply with a line like [react: thumbsup]. At most ${REACTIONS_MAX} such lines, only when a person would react, and still write your reply. Names: ${Object.keys(REACTIONS).join(', ')}. No other name works: if none of these fits, don't react. The person sees everything else you write, so never write about choosing a reaction.)`;

/** The listed name for what a bot wrote: smile, :smile: or 😄. Undefined when it is not on the list. */
const listed = (raw) => {
  const plain = (s) => s.replaceAll('\uFE0F', '');
  const said = plain(raw.trim().replace(/^:|:$/g, '').toLowerCase());
  return Object.keys(REACTIONS).find((name) => name === said || plain(REACTIONS[name]) === said);
};

// A bot that reached for an emoji not on the list sometimes corrects itself in the reply ("Not in list. Use smile"). Only short
// lines at the start of the reply, next to a directive, can be that, and they have to speak of the list and of a reaction, so
// that an answer like "Milk is not on the list" stays. Between an unlisted directive and another one, sounding like it is enough.
const SHORT = 160;
const CORRECTION_LINES = 3;
const namedIn = (said) => Object.keys(REACTIONS).find((name) => new RegExp(`(^|[^a-z0-9_])${name}($|[^a-z0-9_])`, 'i').test(said));
const aboutReactions = (said) => /\b(react(ion)?s?|emojis?)\b/i.test(said) || !!namedIn(said);
const soundsLikeIt = (line) => /\b(list(ed)?|allowed|available|supported|valid|instead)\b/i.test(line) || (/\buse\b/i.test(line) && aboutReactions(line));
const isCorrection = (said) => said.length <= SHORT && /\b(not|isn['’]?t|no)\b.{0,40}\blist(ed)?\b/i.test(said) && aboutReactions(said);

/**
 * The correction that lines open with, if they do. unlisted: it comes right after a directive for an emoji we don't have.
 * @returns {{ said: string, before: boolean, rest: string[] }|null}  before: a directive follows it
 */
function correction(lines, unlisted) {
  const said = [];
  let found = null;
  for (let i = 0; i < lines.length && said.length <= CORRECTION_LINES; i++) {
    if (!lines[i].trim()) continue;
    const at = lines[i].search(/\[react:[^\]\n]*\]/i); // it may share its line with the next directive
    const words = (at < 0 ? lines[i] : lines[i].slice(0, at)).trim();
    if (words && !soundsLikeIt(words)) break;
    if (words) said.push(words);
    const all = said.join(' ');
    if (all.length > SHORT) break;
    if (at >= 0) return all && (unlisted || isCorrection(all)) ? { said: all, before: true, rest: [lines[i].slice(at), ...lines.slice(i + 1)] } : found;
    if (unlisted && isCorrection(all)) found = { said: all, before: false, rest: lines.slice(i + 1) };
  }
  return found;
}

/** The reactions a reply opens with and what comes after them. unlisted: the last directive named an emoji we don't have. */
function opening(text) {
  let lines = String(text ?? '').trimStart().split('\n');
  const names = [];
  const add = (name) => { if (name && !names.includes(name) && names.length < REACTIONS_MAX) names.push(name); };
  let [any, unlisted] = [false, false];
  while (lines.length) {
    const m = DIRECTIVE.exec(lines[0]);
    if (m) {
      const name = listed(m[1]);
      add(name);
      [any, unlisted] = [true, !name];
      if (m[2].trim()) lines[0] = m[2]; else lines.shift();
      continue;
    }
    if (any && !lines[0].trim()) { lines.shift(); continue; }
    const wrong = !any || unlisted ? correction(lines, unlisted) : null;
    if (!wrong) break;
    if (!wrong.before && !names.length) add(namedIn(wrong.said)); // "Use smile": that is what it meant
    lines = wrong.rest;
    if (!wrong.before) unlisted = false;
  }
  return { names, any, unlisted, lines };
}

/** Without the lines that are only a directive: those play no part here and are never for the person. Code blocks stay whole. */
function withoutDirectives(lines) {
  let code = false;
  return lines.filter((line) => {
    if (/^\s*```/.test(line)) code = !code;
    const m = !code && DIRECTIVE.exec(line);
    return !m || !!m[2].trim();
  }).join('\n').trim();
}

/**
 * @param {string|null|undefined} text  a bot's reply
 * @returns {{ names: string[], text: string }}  names: the listed reactions the reply opens with, in order and without repeats
 *   (at most REACTIONS_MAX); text: the reply without directives and without a bot's remark that an emoji is not on the list.
 *   An emoji we don't have is skipped; a reply that is nothing else gets FALLBACK.
 */
export function takeReactions(text) {
  const { names, any, lines } = opening(text);
  const rest = withoutDirectives(lines);
  return { names: any && !names.length && !rest ? [FALLBACK] : names, text: rest };
}

/** A reply as it is still being written: nothing of a directive that isn't finished yet, nor of what may turn out to be a correction. */
export function previewText(text) {
  const { unlisted, lines } = opening(text);
  if (HALF.test(lines.at(-1) ?? '')) lines.pop();
  const rest = withoutDirectives(lines);
  return (unlisted && rest.length <= SHORT) || isCorrection(rest) ? '' : rest;
}
