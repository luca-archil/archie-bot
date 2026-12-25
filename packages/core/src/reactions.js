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

const plain = (s) => s.replaceAll('\uFE0F', ''); // ❤️ and ❤ are the same
/** The listed name for what a bot wrote: smile, :smile: or 😄. Undefined when it is not on the list. */
const listed = (raw) => {
  const said = plain(raw.trim().replace(/^:|:$/g, '').toLowerCase());
  return Object.keys(REACTIONS).find((name) => name === said || plain(REACTIONS[name]) === said);
};

// A bot that reached for an emoji not on the list sometimes corrects itself in the reply: "Not in list. Use smile". Only that
// form is taken out, with a name from the list, and only beside the directive it is about. Anything else may be the answer.
// The two sentences may be on two lines, but the second one not indented as code. Otherwise its spaces are plain spaces.
const NAMES = Object.keys(REACTIONS);
const BREAK = [' ', '\n'];
const FORM = [['not '], ['in ', 'on '], ['the ', ''], ['list'], ['.', ',', ';', ':', ''], BREAK, ['use '], [':', ''], NAMES, [':', ''], [' instead', '']];
const SPACES = String.raw`[^\S\n]`;
const SAID = `^${FORM.map((any) => (any === BREAK ? `(?:${SPACES}+|${SPACES}*\\n {0,3})` : `(${any === NAMES ? '?<name>' : '?:'}${any.map((s) => s.replace('.', '\\.').replace(' ', `${SPACES}+`)).join('|')})`)).join('')}`;
const CORRECTION = new RegExp(`${SAID}${String.raw`(?:[.!](?=\s|$|\[react:)|(?=\s*(?:\n|$|\[react:)))`}`, 'i');
const RUNS_ON = new RegExp(`${SAID}[.!]?${SPACES}*(?<half>\\[.*)$`, 'i'); // a directive being written on the same line

/** Whether text could be the start of something made of one string from each part. */
const begins = (text, [part, ...more]) => !text || (!!part && part.some((s) => (text.startsWith(s) ? begins(text.slice(s.length), more) : s.startsWith(text))));
const halfCorrection = (text) => begins(text.toLowerCase().replace(/[^\S\n]*\n {0,3}(?![^\S\n])/g, '\n').replace(/[^\S\n]+/g, ' '), [...FORM, ['.', '!', '']]);
/** Whether text could be the start of a directive for name, however listed() lets it be written. */
const halfDirective = (text, name) => {
  if (!text) return true;
  const half = HALF.exec(text);
  const said = plain((half?.[7] ?? '').slice(1).trim().toLowerCase()).replace(/^:/, '');
  return !!half && [name, plain(REACTIONS[name])].some((s) => `${s}:`.startsWith(said));
};

/** Without the blank lines and the indentation it starts with, unless that indentation makes it a code block. */
const start = (text) => {
  const from = text.replace(/^(?:[^\S\n]*\n)+/, '');
  return /^(?: {4}| {0,3}\t)/.test(from) ? from : from.trimStart();
};
const following = (text, length) => start(text.slice(length).replace(/^[^\S\n]+/, '')); // spaces on the same line are not indentation

/**
 * The reactions a reply opens with and what comes after them.
 * waiting: the rest may turn out to be a correction once more of it is written.
 */
function opening(text) {
  let rest = start(String(text ?? ''));
  const names = [];
  const add = (name) => { if (name && !names.includes(name) && names.length < REACTIONS_MAX) names.push(name); };
  let [any, unlisted] = [false, false]; // unlisted: the directive just before named an emoji we don't have
  for (;;) {
    const m = DIRECTIVE.exec(rest);
    if (m) {
      const name = listed(m[1]);
      add(name);
      [any, unlisted] = [true, !name];
      rest = following(rest, m[0].length);
      continue;
    }
    const waiting = !any || unlisted;
    const wrong = waiting ? CORRECTION.exec(rest) : null;
    if (!wrong) {
      const on = waiting ? RUNS_ON.exec(rest)?.groups : null;
      return { names, any, rest, waiting: waiting && (halfCorrection(rest) || (!!on && (unlisted ? HALF.test(on.half) : halfDirective(on.half, on.name.toLowerCase())))) };
    }
    const after = following(rest, wrong[0].length);
    const meant = wrong.groups.name.toLowerCase();
    const next = DIRECTIVE.exec(after);
    if (!unlisted && !(next && listed(next[1]) === meant)) return { names, any, rest, waiting: halfDirective(after, meant) };
    if (!next) add(meant);
    unlisted = false;
    rest = after;
  }
}

/** Text without the lines that drop(line, isLast) says yes to. Code stays whole. */
export function withoutLines(text, drop) {
  let fence = null; // the characters that opened the code block we are in
  return start(text.split('\n').filter((line, i, all) => {
    const f = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !f[2].trim()) fence = null;
      return true;
    }
    if (f && !(f[1][0] === '`' && f[2].includes('`'))) { fence = f[1]; return true; }
    return !drop(line, i === all.length - 1);
  }).join('\n')).trimEnd();
}
/**
 * Without the lines that are only a directive: those play no part here and are never for the person.
 * writing: the text may stop in the middle of a directive; that half is left out too.
 */
const withoutDirectives = (text, writing = false) => withoutLines(text, (line, last) => ALONE.test(line) || (writing && last && HALF.test(line)));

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

/** A reply as it is still being written: nothing of a directive that isn't finished yet, nor of what may still become a correction. */
export function previewText(text) {
  const { rest, waiting } = opening(text);
  return waiting ? '' : withoutDirectives(rest, true);
}
