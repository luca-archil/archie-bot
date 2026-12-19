import { PERSONA_FIELDS, personaProblem } from '@archie/core';

const FIELDS = Object.keys(PERSONA_FIELDS);
const HELP = `/archie edit <bot> <${FIELDS.join('|')}> "<new text>"`;

/** What each problem with a value is told as. */
const WHY = {
  too_long: 'That is too long.',
  bad_avatar: 'An avatar is an emoji\'s short name, like owl or fox_face.',
  bad_value: 'That can\'t be used. A name or greeting is one line of text; instructions can\'t be empty (anything else is cleared with "" or "none").',
};

/** @type {import('@archie/core').Command} */
export default {
  name: 'edit',
  help: HELP,
  async run({ args, bots }) {
    const [, name = '', field = '', rest = ''] = /^(\S*)\s*(\S*)\s*([\s\S]*)$/.exec(args);
    const bot = bots.find((b) => b.name === name.replace(/^@/, '').toLowerCase());
    if (!name || !bot) return { answer: `${bots.length ? `Which bot? ${bots.map((b) => b.name).join(', ')}.` : 'You have no bots yet.'} Use: ${HELP}` };
    if (!bot.ready) return { answer: `${bot.name} isn't ready yet.` };
    if (!FIELDS.includes(field)) return { answer: `What should change? One of ${FIELDS.join(', ')}. Use: ${HELP}` };
    let text = rest.trim().replace(/^["“”]([\s\S]*)["“”]$/, '$1').trim();
    if (field !== 'instructions' && /^none$/i.test(text)) text = '';
    const problem = personaProblem(field, text);
    if (problem) return { answer: WHY[problem] ?? 'That can\'t be used.' };
    return { answer: `Changing ${bot.name}'s ${field}. I'll message you when it's done.`, chore: { kind: 'edit_bot', args: { name: bot.name, field, value: text } } };
  },
};
