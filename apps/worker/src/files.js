// What people attached, for one run. The bot's owner's come first, then those that came with what was said there before. They are
// fetched right before Claude is started, held in memory for this run and never stored: the run's row only has what they are called.
import { FILE_LIMITS, TOO_LARGE } from '@archie/core';

const AT_ONCE = 4;
const MB = 1024 * 1024;
const TOO_MUCH = `all files together may be ${FILE_LIMITS.all / MB} MB at most`;

/** The owner's words, as the bot gets them: never nothing. */
export const wordsOf = (event) => event.text || (event.files?.length ? '(No words, only what is attached.)' : event.text);
const names = (files) => files.map((f) => f.name).join(', ');
/** For what is remembered of the conversation: that there was a file, and what it was called. */
export const saidWith = (event) => [event.text, event.files?.length ? `(attached: ${names(event.files)})` : ''].filter(Boolean).join(' ');
/** On a sandbox image that can't take files. */
export const cantOpen = (files) => (files.length ? `\n\n(The user attached this, which you can't open yet: ${names(files)}. If you need it, say so.)` : '');
/** Those that are not fetched, because it is only so many at once. */
export const tooMany = (files) => (files.length > FILE_LIMITS.count ? `\n\n(More was attached than you can be given at once. Not given: ${names(files.slice(FILE_LIMITS.count))}.)` : '');

/**
 * @param {object} o
 * @param {{ file: Function }} o.surface
 * @param {(import('@archie/core').SentFile & { own?: boolean })[]} o.files  in the order the bot is told their numbers
 * @param {{ check: () => Promise<void> }} o.claim
 * @param {(err: Error) => boolean} o.over  is this error the end of the run, and not only of a file?
 * @returns {Promise<{ name: string, type?: string, own: boolean, bytes?: Buffer, why?: string }[]>}  as runBot takes them
 */
export async function fetchFiles({ surface, to, files, claim, over, log = () => {} }) {
  const got = files.map(({ name, type, own }) => ({ name, type, own: own === true }));
  // By the sizes the platform says first, so that nothing is fetched for nothing; then by what really came.
  let room = FILE_LIMITS.all;
  const todo = files.flatMap((f, i) => {
    const size = f.size ?? 0;
    const why = size > FILE_LIMITS.bytes ? TOO_LARGE : size > room ? TOO_MUCH : null;
    if (why) { got[i].why = why; return []; }
    room -= size;
    return [i];
  });
  let left = FILE_LIMITS.all;
  const one = async (i) => {
    await claim.check();
    try {
      const bytes = await surface.file(to, files[i], claim);
      if (bytes.length > left) { got[i].why = TOO_MUCH; return; }
      left -= bytes.length;
      got[i].bytes = bytes;
    } catch (err) {
      if (over(err)) throw err;
      got[i].why = err.tell ?? 'it could not be fetched';
      if (!err.tell) log(err);
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, async () => { while (todo.length) await one(todo.shift()); }));
  return got;
}
