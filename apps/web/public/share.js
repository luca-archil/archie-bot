// A bot as a starting point for somebody else: a link that holds its name, personality and job, and nothing more. What
// it holds comes after the #, which browsers don't send, so the server never sees or keeps it. Whoever opens it gets the
// form for a new bot, filled in, and decides there. A link can be written by anyone: it is read as text, within limits.

const MAX = { name: 40, personality: 4000, job: 4000 }; // as in packages/core/src/persona.js
const HASH_MAX = 70_000; // the longest texts, in letters that take three bytes
/** Characters nobody can see (an emoji's own mark aside): the person who opens a link reads all there is. */
const UNSEEN = /(?!\n|\t|\uFE0F)(?:\p{C}|\p{Default_Ignorable_Code_Point}|\u2800)/gu;

/** Where a joiner changes what is seen: inside one emoji, and in scripts that are spelled with them. Anywhere else it only hides. */
const EMOJI = [/[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F]$/u, /^\p{Extended_Pictographic}/u];
const SCRIPTS = ['Arabic', 'Syriac', 'Mongolian', 'Devanagari', 'Bengali', 'Gurmukhi', 'Gujarati', 'Oriya', 'Tamil', 'Telugu', 'Kannada', 'Malayalam', 'Sinhala', 'Khmer', 'Myanmar'].map((s) => `\\p{Script=${s}}`).join('');
const SPELLED = [new RegExp(`[${SCRIPTS}]$`, 'u'), new RegExp(`^[${SCRIPTS}]`, 'u')];
function joins(c, at, text) {
  const [before, after] = [text.slice(Math.max(0, at - 2), at), text.slice(at + 1, at + 3)];
  const between = ([a, b]) => a.test(before) && b.test(after);
  return (c === '\u200D' && between(EMOJI)) || ('\u200C\u200D'.includes(c) && between(SPELLED));
}

/** The text as it goes into a link and comes out of one: nothing unseen, and no long gap with more text below it.
 * joiners: leave those that belong to what is seen. A personality can't be saved with any (packages/core/src/persona.js). */
export const tidy = (text, joiners = false) => String(text ?? '').replace(/\r\n?|[\u2028\u2029]/g, '\n').replace(UNSEEN, (c, at, all) => (joiners && joins(c, at, all) ? c : '')).replace(/\n(?:[^\S\n]*\n){2,}/g, '\n\n').trim();

/** The link to a bot: its page's address, then the bot. */
export function shareLink(origin, { name, personality, job }) {
  const bytes = new TextEncoder().encode(JSON.stringify({ name: tidy(name), personality: tidy(personality), job: tidy(job, true) }));
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return `${origin}/#bot=${btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

/** The bot in an address: { name, personality, job }. null: there is none. false: there is one, and it can't be used. */
export function readShared(hash) {
  if (!hash.startsWith('#bot=')) return null;
  try {
    if (hash.length > HASH_MAX) return false;
    const bytes = Uint8Array.from(atob(hash.slice(5).replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
    const found = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const bot = {};
    for (const [key, max] of Object.entries(MAX)) {
      if (typeof found[key] !== 'string') return false;
      bot[key] = tidy(found[key], key === 'job');
      if (bot[key].length > max) return false;
    }
    if (!/^[a-z0-9][a-z0-9-]*$/.test(bot.name)) bot.name = ''; // they name it themselves
    return bot.job ? bot : false;
  } catch { return false; }
}
