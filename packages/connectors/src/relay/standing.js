// "Don't ask again" on an approval card, and the list of what a bot may do without asking (packages/db/src/standing-approvals.js).
// The words here say what a rule covers. What it does cover is worked out by the database, from the stored request, and it makes no rule when the two differ.
import { covered, STANDING } from '@archie/db';
import { bare, walked } from './approvals.js';
import { openCall } from './edit.js';

const days = (n) => (n === 1 ? '1 day' : `${n} days`);
/** For how long it can be: the first is what is offered. */
export const HOW_LONG = Object.freeze(STANDING.days.map((n) => Object.freeze({ id: String(n), label: days(n) })));
const list = (names) => names.map(bare).join(' and ');

/** What a rule lets a bot do, in one sentence. @param {{ covers: string, free: string[], tool: string, name: string }} o */
const whatItMay = ({ covers, free, tool, name }) => {
  const call = `${bare(tool)} on ${bare(name)}`;
  if (covers === 'reading') return `It may use ${call}, whatever it looks for. That only reads.`;
  if (covers === 'words') return `It may use ${call} with any text in ${list(free)}. Everything else has to be the same.`;
  return `It may use ${call} with exactly the same values, and nothing else.`;
};

/**
 * The second step after "Don't ask again": what will not be asked any more. Null: not theirs, not that card, or over.
 * @param {{ query: Function }} db   @param {import('./edit.js').Who & { message?: { channelId: string, messageId: string } }} who
 * @returns {Promise<{ covers: string, says: string[], days: typeof HOW_LONG } | null>}
 */
export async function openStanding(db, who) {
  const call = await openCall(db, who);
  if (!call || call.guest) return null;
  const { covers, free } = covered({ host: call.connection.host, url: call.connection.url, tool: call.tool, args: call.args });
  return { covers, days: HOW_LONG, says: [
    `${whatItMay({ covers, free, tool: call.tool, name: call.connection.name })} At most ${STANDING.day} times a day.`,
    ...(covers === 'reading' ? [] : ['Something it reads, like a web page, could talk it into this call, and you would not be asked first.']),
    'It still asks when others can read the answer, or after you sign in to this tool again. You can stop it any time in the bot\'s settings, under Without asking.',
    'The request that waits now is sent too.',
  ] };
}

/** What comes of it: 'made', and the call that waits is allowed; 'many', this bot has too many of them; null, that card is over. forDays: the id of one of HOW_LONG. */
export async function standFor(db, { userId, id, surface, workspaceId, actor }, { covers, forDays }) {
  const { rows: [r] } = await db.query('SELECT tool_approval_always($1, $2, $3, $4, $5, $6, $7) AS made', [userId, id, String(surface ?? ''), String(workspaceId ?? ''), String(actor ?? ''), covers, Number(forDays)]);
  return r.made;
}
/** What is said then. */
export const STOOD = {
  made: 'Allowed. It won\'t ask about this again for now. You can stop that in the bot\'s settings, under Without asking.',
  many: `This bot already has ${STANDING.bot} things it may do without asking. Stop one in its settings first. Nothing was sent.`,
  over: 'That request is over. Nothing was sent, and the bot still asks.',
};

/** One rule for the list in a bot's settings: what it may do, and the values that have to be the same. A row of standing_approvals, with the tool's name. */
export const standingLook = ({ covers, free, tool, name, args }) => ({
  says: whatItMay({ covers, free, tool, name }),
  same: (covers === 'reading' ? [] : walked(args) ?? []).filter(({ path }) => !free.includes(path[0]))
    .map(({ deep, key, at, value, inside }) => ({ name: key === undefined ? `${at + 1}.` : bare(key), value: inside ?? (typeof value === 'string' ? bare(value) : String(value)), ...(deep && { deep }) })),
});
