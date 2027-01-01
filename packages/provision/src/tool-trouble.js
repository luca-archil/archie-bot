// What a bot is told, after its message, about the outside tools it can't use in this run: which, why, and where that is put right.
// Not in the runner's --tools-down: what that says around the names is in the sandbox image, gives one reason for all of them, and says it in channels too.
const PLACE = "Tools on archie's web page";
const WHY = Object.freeze({
  sign_in: `needs the user to sign in to it again, under ${PLACE}`,
  key: `its key can't be used any more; the user connects it again under ${PLACE}`,
  unfinished: `isn't connected properly; the user connects it again under ${PLACE}`,
  approvals: "is off, because it doesn't work with archie's approvals yet; the user can't change that",
  address: `has a ? in its address, which archie can't ask for approval with; the user connects it again without that, under ${PLACE}`,
  off: 'is off for now for everybody on this archie; the user can\'t change that',
  no_answer: `couldn't be used when this run started: it didn't answer, or refused archie. If that doesn't pass, the user signs in to it or connects it again under ${PLACE}`,
  not_on: `is connected, but not turned on for you; the user can do that under ${PLACE}`,
});
/** For an answer others can read. The bot isn't given the names or the reasons there at all, so it can't tell them. */
const OPENLY = "\n\n(archie: an outside tool of the user's can't be used in this run. Others can read your reply: if you would need it, say only that something you need isn't working, and that the user can ask you in a direct message what it is.)";

/** Where an image keeps no log from later runs in a channel: this text is in the log, so nothing of how the tools are. */
const LOGGED = `\n\n(archie: only if the message needs an outside tool you can't use, say so, and that the user can see under ${PLACE} what is wrong.)`;

/** Its own app there could do it, and its owner hasn't turned that on. Like the names of tools, only where the owner alone reads it: it says which apps the bot has. */
const COULD = (where) => (where.length ? `\n\n(archie: only if you are asked to do something in ${where.join(' or ')} itself, like a pin, a role or a channel: that isn't turned on for you. Say that the user can turn on ${where.join(' or ')} for you with /archie tools.)` : '');

/** For a run that gets none on purpose (runBot's noTools). */
export const NO_TOOLS = "\n\n(archie: you have none of the user's outside tools in this run, on purpose. If what you were asked needs one, say what you would do with it, and that the user can ask you for it in a message.)";

/**
 * @param {{ name: string, why: string }[]} down
 * @param {{ othersRead?: boolean, logged?: boolean, idle?: { name: string, why: string|null }[], could?: string[] }} o  could: services where it has its own app and may not act. idle: the person's tools that aren't on for this bot. logged: a later run in a channel can read this
 * @returns {string}  goes after the event's text
 */
export function toolsNote(down, { othersRead = true, logged = true, idle = [], could = [] } = {}) {
  if (othersRead) return down.length ? OPENLY : '';
  if (logged) return LOGGED;
  const lines = [...down, ...idle.map(({ name, why }) => ({ name, why: why ?? 'not_on' }))].map(({ name, why }) => `\n- ${name}: ${WHY[why] ?? WHY.no_answer}.`);
  return `\n\n(archie: only if the message needs an outside tool you can't use, say which one, why, and where the user can fix it.${lines.join('')}\n- Any other tool you don't have: isn't connected; the user can see under ${PLACE} what can be.)${COULD(could)}`;
}
