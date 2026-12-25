// "When asked this, answer like this": how such a pair is written in a bot's instructions. The form alone means nothing: an answer is for everybody
// only while its owner allowed exactly that pair on a card (approved, from apps/worker/src/examples.js) and it is still there. Without that it is
// like the rest of the instructions, which others aren't told (guest.js).
const ASKED = 'When asked: ';
const ANSWER = 'Answer like this: ';
const PAIR = new RegExp(`^${ASKED}(.+)\\n${ANSWER}(.+)$`, 'gm');
const line = (text) => text.replace(/\s*[\r\n\u2028\u2029]\s*/g, ' ').trim();
const same = (a, b) => [a, b].map((q) => q.replace(/\s+/g, ' ').trim().toLowerCase()).every((q, _, all) => q === all[0]);

/** @returns {string|null}  null: not two texts */
export function exampleText(example) {
  const [asked, answer] = [example?.asked, example?.answer].map((x) => (typeof x === 'string' ? line(x) : ''));
  return asked && answer ? `${ASKED}${asked}\n${ANSWER}${answer}` : null;
}
/** The text without the pair for that same question, which a new one takes the place of. */
export const withoutExample = (text, asked) => (text ?? '').replace(new RegExp(`${PAIR.source}\\n?`, 'gm'), (all, q) => (same(q, asked) ? '' : all)).trimEnd();

/** What a bot's instructions come to for others. pairs: the allowed ones that are in them; rest: all else; kept: all but the allowed answers, which is what it keeps to itself. */
export function sharedExamples(job, approved = []) {
  const pairs = [];
  const take = (left) => (all, q) => { if (!approved.includes(all)) return all; pairs.push(all); return left(q); };
  const rest = (job ?? '').replace(PAIR, take(() => '')).replace(/\n{3,}/g, '\n\n').trim();
  return { pairs: pairs.splice(0), rest, kept: (job ?? '').replace(PAIR, take((q) => `${ASKED}${q}`)) };
}
