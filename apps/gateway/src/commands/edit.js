import { CHAT_FIELDS, personaProblem } from '@archie/core';
import { personalityNamed } from '@archie/web/personalities';

const FIELDS = Object.keys(CHAT_FIELDS);
const HELP = `/archie edit <bot> <${FIELDS.join('|')}> "<new text>"`;

/** What each problem with a value is told as. */
const WHY = {
  too_long: 'That is too long.',
  bad_name: 'That name can\'t be used: it has to be plain letters, numbers and spaces, not start with archie, and differ from your other bots\' names.',
  bad_value: 'That can\'t be used. A greeting is one line of text; instructions can\'t be empty (a personality or greeting is cleared with "" or "none"). Emoji made of several, like 👩‍💻, and invisible characters from copied text don\'t work.',
};

/** @type {import('@archie/core').Command} */
export default {
  name: 'edit',
  help: HELP,
  async run({ args, bots }) {
    const [, name = '', word = '', rest = ''] = /^(\S*)\s*(\S*)\s*([\s\S]*)$/.exec(args);
    const bot = bots.find((b) => b.name === name.replace(/^@/, '').toLowerCase());
    if (!name || !bot) return { answer: `${bots.length ? `Which bot? ${bots.map((b) => b.name).join(', ')}.` : 'You have no bots yet.'} Use: ${HELP}` };
    if (!bot.ready) return { answer: `${bot.name} isn't ready yet.` };
    const field = CHAT_FIELDS[word.toLowerCase()];
    if (!field || !rest.trim()) return { answer: `What should change, and to what? One of ${FIELDS.join(', ')}. Use: ${HELP}` };
    let text = rest.trim().replace(/^["“”]([\s\S]*)["“”]$/, '$1').trim();
    if (['personality', 'greeting'].includes(field) && /^none$/i.test(text)) text = '';
    if (field === 'personality') text = personalityNamed(rest) ?? text; // a ready-made one, by its name; in quotes it is the person's own words
    // The page checks a name against the person's other bots; here the worker does, when it saves (it says so if it can't).
    const problem = personaProblem(field, text, bots.filter((b) => b !== bot).flatMap((b) => [b.name, b.display_name].filter(Boolean)));
    if (problem) return { answer: WHY[problem] ?? 'That can\'t be used.' };
    return { answer: `Changing ${bot.name}'s ${word.toLowerCase()}. I'll message you when it's done.`, chore: { kind: 'edit_bot', args: { name: bot.name, field, value: text } } };
  },
};
