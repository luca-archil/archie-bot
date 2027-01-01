// What every kind of wake is held to.
export class TriggerError extends Error {}

export function promptOf(value, optional = false) {
  const prompt = typeof value === 'string' ? value.trim() : '';
  if ((!prompt && !optional) || prompt.length > 4000 || prompt.includes('\0')) {
    throw new TriggerError('Give the bot a prompt of up to 4,000 characters.');
  }
  return prompt;
}

/** For what archie tells its owner by itself, in the same words each time and without Claude (plain-news.js). There is nothing for the bot to do then. */
export function plainly(tell, prompt) {
  if (tell === undefined || tell === false) return {};
  if (tell !== true || promptOf(prompt, true)) throw new TriggerError('Either I tell you in fixed words, or say what I am to do with it.');
  return { do: 'message' };
}

/**
 * A release can go back to the image before, and that one would give what it finds to Claude, which the owner was told doesn't see it. The database gives that one
 * no claim on these (0089), so nothing comes of its looks. So that it doesn't even open anything, what it goes by is written in a form that it can't use: a page's address with a name in it, which it never opens (watchUrl), with the real one in page; and the tool's access
 * with a word before it, which is another one than the tool has, so it ends that look without having looked. What is queued: due.js.
 */
const OURS = 'archie-tells';
export const closedUrl = (url) => { const u = new URL(url); u.username = OURS; return u.href; };
export const pageOf = ({ page, url }) => page ?? url;
export const closedAccess = (access) => `${OURS}:${access}`;
export const accessOf = ({ access }) => (access.startsWith(`${OURS}:`) ? access.slice(OURS.length + 1) : access);
