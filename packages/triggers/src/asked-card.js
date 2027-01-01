// The card that asks a bot's owner before something they asked for in chat is set or cancelled (apps/worker/src/asked-wakes.js), and what it
// says once it is over. The gateway answers the press and the worker sends and closes the card, so both write it from here.
export const CARD_MAX = 1800; // the whole card, with the buttons on the same message: within both Slack's and Discord's limit

/** In the channel its owner asked in: the note (see), and the private card, whose buttons carry its key (packages/db/src/asked-notes.js). */
const ASIDE = /^wake:(?:(see):([0-9a-f-]{36})|in-(ok|no):([0-9a-f-]{36}):([0-9a-f-]{36}))$/;
const ACTION = /^wake:(ok|no|try):([0-9a-f-]{36})$/;
/** The @ of a plain mail address, which mentions nobody: that is what the owner has to be able to check. Not where a name that calls everybody comes after it. */
const IN_ADDRESS = '(?<=[A-Za-z0-9])@(?!(?:everyone|here|channel)(?![A-Za-z0-9-]))(?=[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*\\.[A-Za-z]{2,}(?![\\w@-]))';
const UNCLEAR = new RegExp(`(?!${IN_ADDRESS})[\`<>@\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}\\p{Co}\\p{Cn}]`, 'gu');
/** Characters that could mention, format, hide or reorder are written as a \u escape, so that what is shown is what is saved. */
const clear = (s) => String(s).replace(UNCLEAR, (c) => `\\u{${c.codePointAt(0).toString(16)}}`).replaceAll('](', ']\\u{28}');
/** One change as a line of the card, whole. */
export const cardLine = (what, words) => `${what}: ${clear(words)}`;
/** A text of several lines, whole: each has its own mark, so none can pass for a line of the card. */
export const cardText = (what, text) => `${what}:\n${text.split('\n').map((line) => `| ${clear(line)}`).join('\n')}`;
const block = (says) => `\`\`\`\n${says}\n\`\`\``;

/** The channels or threads its lines name by id, each with a link that the chat app shows by name: the bot itself may not be allowed to look the name up. */
const idsOf = (places) => [...new Set((places ?? []).map((p) => p?.channelId).filter((c) => /^\w+$/.test(c ?? '')))];
const linksTo = (ids) => ids.map((c) => `${c} is <#${c}>\n`).join('');

const NOTHING = 'Nothing is saved unless you press Allow.';
const TRY = 'Try it now does it once, right away, without the bot\'s notes and connected tools, and shows you the result here.';

/** @param {{ id: string, bot?: string, says: string, places?: object[], practice?: boolean }} o   places: in the chat app the card goes to. practice: it can be tried (canPractise in
 * packages/db/src/asked-practice.js); not offered where that would make the card too long @returns {{ text: string, look: object, channels: string[], buttons: object[] }|null}   null: too long to show whole */
export function askedCard({ practice, ...o }) {
  const { id, bot, says, places } = o;
  const channels = idsOf(places);
  const understood = `${clear(bot ?? 'One of your bots')} understood that you want this:`;
  const after = [...(practice ? [TRY] : []), NOTHING];
  const text = `${understood}\n${block(says)}\n${linksTo(channels)}${after.join('\n')}`;
  if (practice && text.length > CARD_MAX) return askedCard(o);
  return text.length > CARD_MAX ? null : { text, look: { title: 'Is this what you want?', before: understood, box: [{ value: says }], after }, channels, buttons: [{ action: `wake:ok:${id}`, label: 'Allow', style: 'primary' }, { action: `wake:no:${id}`, label: 'Decline' }, ...(practice ? [{ action: `wake:try:${id}`, label: 'Try it now' }] : [])] };
}

/** @returns {{ id: string, yes: boolean, practice: boolean }|null} */
export function askedPress(action) {
  const [, what, id] = ACTION.exec(action) ?? [];
  return id ? { id, yes: what === 'ok', practice: what === 'try' } : null;
}

/** The card that its owner is shown alone in the channel they asked in. Without Try it now: what that answers belongs in a direct message. */
export function askedAside({ key, ...o }) {
  const card = askedCard({ ...o, practice: false });
  return card && { text: card.text, channels: card.channels, buttons: card.buttons.map((b) => ({ ...b, action: `${b.action.replace('wake:', 'wake:in-')}:${key}` })) };
}
/** The button of the note that stands there for everybody. */
export const askedSee = (id) => ({ action: `wake:see:${id}`, label: 'Show me' });
/** @returns {{ see: true, id: string }|{ id: string, yes: boolean, key: string }|null} */
export function askedAsidePress(action) {
  const [, see, asked, answer, id, key] = ASIDE.exec(action) ?? [];
  return see ? { see: true, id: asked } : id ? { id, yes: answer === 'ok', key } : null;
}

/** What the card says once it is over. */
export function askedCardOver({ status, says, bot }) {
  if (status === 'done') return `Done, ${clear(bot ?? 'your bot')} has saved it:\n${block(says)}`;
  return { declined: 'Declined. Nothing has changed.', expired: 'It ran out of time. Nothing has changed. Ask again if you still want it.',
    stale: 'What this was about has changed since, so nothing was done. Ask again if you still want it.' }[status] ?? 'That request is over. Nothing has changed.';
}
