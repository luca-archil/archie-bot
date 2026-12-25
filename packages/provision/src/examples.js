// "When asked this, answer like this": how such a pair is written in a bot's instructions. In one form, so that an answer its owner gave it to say to
// whoever asks isn't taken for the bot giving away its instructions (guest.js).
const ASKED = 'When asked: ';
const ANSWER = 'Answer like this: ';
const PAIR = new RegExp(`^${ASKED}(.+)\\n${ANSWER}(.+)$`, 'gm');
const line = (text) => text.replace(/\s+/g, ' ').trim();

/** @returns {string|null}  null: not two texts */
export function exampleText(example) {
  const [asked, answer] = [example?.asked, example?.answer].map((x) => (typeof x === 'string' ? line(x) : ''));
  return asked && answer ? `${ASKED}${asked}\n${ANSWER}${answer}` : null;
}
export const hasExamples = (text) => (text ?? '').search(PAIR) >= 0;
/** The text without the answers: the questions, and all the rest, stay the bot's own. */
export const withoutAnswers = (text) => (text ?? '').replace(PAIR, `${ASKED}$1`);
/** The text without the pair for that same question, which a new one takes the place of. */
export const withoutExample = (text, asked) => (text ?? '').replace(new RegExp(`${PAIR.source}\\n?`, 'gm'), (all, q) => (line(q).toLowerCase() === line(asked).toLowerCase() ? '' : all)).trimEnd();
