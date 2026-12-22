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
const DIRECTIVE = /^\[react:([^\]\n]*)\]/i;
const ALONE = /^ {0,3}\[react:[^\]\n]*\]\s*$/i;
const HALF = /^ {0,3}\[(r(e(a(c(t(:[^\]\n]*)?)?)?)?)?)?$/i;

/** What a bot is told, in the message of a run that has a message to react to. */
export const reactionNote = () => `\n\n(archie: you may react to the message above, as a person would, by starting your reply with a line like [react: thumbsup]. At most ${REACTIONS_MAX} such lines, only when a person would react, and still write your reply. Names: ${Object.keys(REACTIONS).join(', ')}. No other name works: if none of these fits, don't react. The person sees everything else you write, so never write about choosing a reaction.)`;

/** The listed name for what a bot wrote: smile, :smile: or 😄. Undefined when it is not on the list. */
const listed = (raw) => {
  const plain = (s) => s.replaceAll('\uFE0F', '');
  const said = plain(raw.trim().replace(/^:|:$/g, '').toLowerCase());
  return Object.keys(REACTIONS).find((name) => name === said || plain(REACTIONS[name]) === said);
};

// A bot that reached for an emoji not on the list sometimes corrects itself in the reply: "Not in list. Use smile". Only that
// form is taken out, with a name from the list, and only beside the directive it is about. Anything else may be the answer.
const CORRECTION = new RegExp(String.raw`^\s*not (?:in|on) (?:the )?list[.,;:]?\s+use :?(${Object.keys(REACTIONS).join('|')}):?(?: instead)?(?:[.!](?=\s|$|\[react:)|(?=\s*(?:\n|$|\[react:)))`, 'i');

/** The reactions a reply opens with and what comes after them. */
function opening(text) {
  let rest = String(text ?? '').trimStart();
  const names = [];
  const add = (name) => { if (name && !names.includes(name) && names.length < REACTIONS_MAX) names.push(name); };
  let [any, unlisted] = [false, false]; // unlisted: the directive just before named an emoji we don't have
  for (;;) {
    const m = DIRECTIVE.exec(rest);
    if (m) {
      const name = listed(m[1]);
      add(name);
      [any, unlisted] = [true, !name];
      rest = rest.slice(m[0].length).trimStart();
      continue;
    }
    const wrong = CORRECTION.exec(rest);
    if (!wrong) break;
    const after = rest.slice(wrong[0].length).trimStart();
    const meant = wrong[1].toLowerCase();
    const next = DIRECTIVE.exec(after);
    if (!unlisted && !(next && !any && listed(next[1]) === meant)) break;
    if (!next) add(meant);
    unlisted = false;
    rest = after;
  }
  return { names, any, rest };
}

/**
 * Without the lines that are only a directive: those play no part here and are never for the person. Code stays whole.
 * writing: the text may stop in the middle of a directive; that half is left out too.
 */
function withoutDirectives(text, writing = false) {
  let fence = null; // the characters that opened the code block we are in
  return text.split('\n').filter((line, i, all) => {
    const f = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !f[2].trim()) fence = null;
      return true;
    }
    if (f && !(f[1][0] === '`' && f[2].includes('`'))) { fence = f[1]; return true; }
    return !ALONE.test(line) && !(writing && i === all.length - 1 && HALF.test(line));
  }).join('\n').trim();
}

/**
 * @param {string|null|undefined} text  a bot's reply
 * @returns {{ names: string[], text: string }}  names: the listed reactions the reply opens with, in order and without repeats
 *   (at most REACTIONS_MAX); text: the reply without directives and without a bot's correction of one (see CORRECTION).
 *   An emoji we don't have is skipped; a reply that is nothing else gets FALLBACK.
 */
export function takeReactions(text) {
  const { names, any, rest } = opening(text);
  const said = withoutDirectives(rest);
  return { names: any && !names.length && !said ? [FALLBACK] : names, text: said };
}

/** A reply as it is still being written: nothing of a directive that isn't finished yet. */
export function previewText(text) {
  return withoutDirectives(opening(text).rest, true);
}
