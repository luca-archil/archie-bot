const NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/; // as in the bots table
const JOB_MAX = 4000;
const MAX_BOTS = 3;

/** @type {import('@archie/core').Command} */
export default {
  name: 'new',
  help: '/archie new <name> "<what it should do>"',
  async run({ args, bots }) {
    const [, name = '', rest = ''] = /^(\S*)\s*([\s\S]*)$/.exec(args);
    const job = rest.trim().replace(/^["“”]([\s\S]*)["“”]$/, '$1').trim();
    if (!NAME_RE.test(name)) return { answer: 'A name is up to 40 small letters, digits or dashes, like "notes".' };
    if (!job || job.length > JOB_MAX) return { answer: `Say what it should do, like: /archie new ${name} "Keep my shopping list."` };
    const bot = bots.find((b) => b.name === name);
    if (bot?.ready) return { answer: `You already have a bot called ${name}.` };
    if (!bot && bots.length >= MAX_BOTS) return { answer: `You can have ${MAX_BOTS} bots. Delete one first with /archie delete <name>.` };
    return { answer: `Making ${name}. I'll message you when it's ready, in about a minute.`, chore: { kind: 'new_bot', args: { name, job } } };
  },
};
