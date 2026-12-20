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

const LINE = /^\[react:\s*([a-z0-9_]+)\s*\]\s*$/i;

/** What a bot is told, in the message of a run that has a message to react to. */
export const sharedNote = () => '\n\n(archie: this conversation is in a shared Discord channel, so other people can read your answer. Do not bring in anything from the owner\'s private chats, files or memory unless it was asked for here.)';
export const reactionNote = () => `\n\n(archie: you may react to the message above, as a person would, by starting your reply with a line like [react: thumbsup]. At most ${REACTIONS_MAX} such lines, only when a person would react, and still write your reply. Names: ${Object.keys(REACTIONS).join(', ')}.)`;

/**
 * @param {string|null|undefined} text  a bot's reply
 * @returns {{ names: string[], text: string }}  names: the allowed reactions asked for, in order and without repeats
 *   (at most REACTIONS_MAX); text: the reply without those lines. Other [react: …] lines at the start are dropped too.
 */
export function takeReactions(text) {
  const lines = String(text ?? '').trimStart().split('\n');
  const names = [];
  let i = 0;
  for (; i < lines.length; i++) {
    const m = LINE.exec(lines[i]);
    if (!m) break;
    const name = m[1].toLowerCase();
    if (Object.hasOwn(REACTIONS, name) && !names.includes(name) && names.length < REACTIONS_MAX) names.push(name);
  }
  return { names, text: lines.slice(i).join('\n').trim() };
}

/** A reply as it is still being written: nothing of a directive line that isn't finished yet. */
export function previewText(text) {
  const { text: rest } = takeReactions(text);
  return /^\[(r(e(a(c(t(:[^\]\n]*)?)?)?)?)?)?$/i.test(rest.split('\n')[0]) && !rest.includes('\n') ? '' : rest;
}
