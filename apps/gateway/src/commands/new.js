import { PERSONALITIES, personalityNamed } from '@archie/web/personalities';

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/; // as in the bots table
const JOB_MAX = 4000;
const MAX_BOTS = 3; // for everybody but the owner of this archie
const NAMES = PERSONALITIES.map(([name]) => name).join(', ');

/** @type {import('@archie/core').Command} */
export default {
  name: 'new',
  help: '/archie new <name> [personality] "<what it should do>"',
  async run({ user, args, bots, db }) {
    const [, name = '', rest = ''] = /^(\S*)\s*([\s\S]*)$/.exec(args);
    // A personality counts only in front of a job in quotes, so a job that begins with such a word stays whole. What is in quotes is always the job.
    const [, before = '', quoted = ''] = /^([^"“”]+)["“”]([\s\S]*)["“”]$/.exec(rest.trim()) ?? [];
    const personality = personalityNamed(before);
    const job = (personality ? quoted : rest.trim().replace(/^["“”]([\s\S]*)["“”]$/, '$1')).trim();
    if (!NAME_RE.test(name)) return { answer: 'A name is up to 40 small letters, digits or dashes, like "notes".' };
    if (!job || job.length > JOB_MAX || personalityNamed(rest)) return { answer: `Say what it should do, like: /archie new ${name} "Keep my shopping list."\nYou can put a personality in front, like: /archie new ${name} Playful "Keep my shopping list."\nThere are: ${NAMES}.` };
    const bot = bots.find((b) => b.name === name);
    if (bot?.ready) return { answer: `You already have a bot called ${name}.` };
    if (!bot && bots.length >= MAX_BOTS && !(await db.query('SELECT bots_unlimited($1) AS yes', [user.id])).rows[0].yes) return { answer: `You can have ${MAX_BOTS} bots. Delete one first with /archie delete <name>.` };
    const making = `Making ${name}. I'll message you when it's ready, in about a minute.`;
    if (personality) return { answer: making, chore: { kind: 'new_bot', args: { name, job, personality } } };
    const offer = `Want it to have a personality? Once it's ready, write /archie edit ${name} personality, and then one of these or your own words: ${NAMES}.`;
    return { answer: `${making}\n${offer}`, chore: { kind: 'new_bot', args: { name, job } } };
  },
};
