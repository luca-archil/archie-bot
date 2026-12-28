// The owner's commands for who may use archie. They only propose: the change is made on the page, for the owner who signed in there.
// To anybody else these commands don't exist, so this is not in the list of commands. Design: notes/plan/people-command.md.

const SAID = /^(people|allow|remove)\b\s*([\s\S]*)$/i;
/** slack:U0123ABC, discord:123456789, or a mention in that service. */
function personOf(text, surface) {
  const [, service, id] = /^(?:(slack|discord):|<@!?)([a-z0-9]+)(?:\|[^>]*)?>?$/i.exec(text) ?? [];
  if (!id) return null;
  const at = service?.toLowerCase() ?? surface;
  return `${at}:${at === 'slack' ? id.toUpperCase() : id}`;
}
const HOW = 'Write /archie people to see the list, /archie allow @Sam (with "tools" at the end if they may connect their own), or /archie remove @Sam. It covers every chat account that person adds to theirs. If I can\'t see who you mean, use slack: or discord: and their member ID.';
const ANSWERS = {
  elsewhere: 'I only take that in our direct message. Write me anything there first, then ask again.',
  bad_request: HOW,
  owner: 'You always have access, so there is nothing to change.',
  no_change: 'That is already so.',
  repeat: "I've already handled this message. Send it again if you need a new link.",
};

/** @returns {{ action: string, person: string|null, tools: boolean, clear: boolean } | null}  null: something else was said */
export function peopleAsked(text, surface) {
  const [, verb, rest = ''] = SAID.exec(text) ?? [];
  if (!verb) return null;
  const [who = '', more = '', ...others] = rest.trim().split(/\s+/);
  const action = verb.toLowerCase();
  if (action === 'people') return { action: 'look', person: null, tools: false, clear: !who };
  const person = personOf(who, surface);
  const tools = action === 'allow' && more.toLowerCase() === 'tools';
  return { action, person, tools, clear: !!person && !others.length && (!more || tools) };
}

/** @returns {Promise<string|null>}  what to answer, for the owner only; null: this is not the owner */
export async function proposePeople({ db, origin, m, asked }) {
  const { rows: [r] } = await db.query('SELECT * FROM people_propose($1, $2, $3, $4, $5, $6, $7, $8)',
    [m.surface, m.workspaceId, m.externalUserId, m.channelId ?? '', ...(asked.clear ? [asked.action, asked.person, asked.tools] : [null, null, false]), m.dedupeKey]);
  if (!r || r.status === 'not_owner') return null;
  if (r.status !== 'proposed') return ANSWERS[r.status] ?? HOW;
  const what = { look: 'See who may use archie', allow: `Let ${asked.person} use archie${asked.tools ? ' and connect their own tools' : ''}`, remove: `Take ${asked.person} off archie` }[asked.action];
  return `${what}: open this page${asked.action === 'look' ? '' : ' and confirm. Nothing changes before that'}. You may have to sign in there first.\n${origin}/#people=${r.proposal}\nIt works for 10 minutes, and only for you.`;
}
