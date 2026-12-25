// The settings a bot's owner can change by asking it (asked-wakes.js): the switches of their page, without the ones that need something typed or
// picked there, and its name, personality, greeting and instructions. Here is what each is called, what turning it on means, and which of them would change. The card says that, and Allow does it.
import { CHAT_FIELDS, PERSONA_LIMITS, personaProblem, personaValue } from '@archie/core';
import { LEVELS } from '@archie/db';
import { exampleText, withoutExample } from '@archie/provision';
import { cardLine, cardText } from '@archie/triggers';

const APPS = { slack: 'Slack', discord: 'Discord' };
const PLAN = 'It uses your Claude plan';
/** apps: it is a switch of the bot's own app there. needs: what has to be on first. after: what counts only while that is on. on: what turning it on means, on the card. what: on the card, mine: as the bot says it. */
const SWITCHES = {
  channels: { apps: ['slack'], what: 'it answers you in channels', mine: 'I answer you in channels', on: () => 'Everyone in the channel can read its answers' },
  guests: { apps: ['slack', 'discord'], what: 'others can talk to it', mine: 'others can talk to me',
    on: (app) => `They only get replies, but may get its instructions out of it. ${PLAN}${app === 'slack' ? '. Its Slack app needs channels:read, and groups:read for private channels' : ''}` },
  joins: { apps: ['slack', 'discord'], what: 'it joins in on its own', mine: 'I join in on my own',
    on: (app) => `It reads along where it is. ${PLAN}. ${app === 'slack' ? 'Its Slack app needs more scopes first: your settings page lists them' : 'Its Discord app needs Message Content Intent'}` },
  read_channels: { apps: null, what: 'it reads other channels when asked', mine: 'I read other channels when asked', on: () => 'Whoever asks only gets channels they can see themselves' },
  web_search: { apps: null, what: 'it searches the web for others', mine: 'I search the web for others', on: () => 'Only while others can talk to it' },
};
const CHOICES = {
  joins_level: { of: 'joins', what: 'how chatty it is', mine: 'how chatty I am' },
  guests_level: { of: 'guests', what: 'how much others can talk to it', mine: 'how much others can talk to me' },
};
/** Texts of the owner's: what it is called, how it sounds, and what it does. Also what it goes by with others and when it joins in, unlike its notes. */
const TEXTS = { personality: 'Personality', instructions: 'Instructions', name: 'Name', greeting: 'Greeting' };
/** One line each, so nothing is added to them: they are written anew. */
const LINES = ['name', 'greeting'];
export const SETTING_NAMES = Object.freeze([...Object.keys(SWITCHES), ...Object.keys(CHOICES), ...Object.keys(TEXTS)]);

/** For the instructions of the Claude that decides (asked-wakes.js). */
export const SETTINGS_HELP = `- "channels": it answers its owner in Slack channels when mentioned there, not only in direct messages. "on" or "off". Slack only.
- "guests": other people can talk to it in channels. "on" or "off".
- "guests_level": how much others can talk to it. ${Object.keys(LEVELS.guests).map((l) => `"${l}"`).join(', ')}.
- "joins": it joins in on conversations in channels without being mentioned. "on" or "off".
- "joins_level": how much it does that. ${Object.keys(LEVELS.joins).map((l) => `"${l}"`).join(', ')}.
- "read_channels": when asked something, it can read the latest messages of other channels it is in. "on" or "off".
- "web_search": it can search the web for other people who talk to it. "on" or "off".
- "personality": how it talks and comes across, from now on and with everybody. "instructions": what it does and how it works, from now on. For these two write "more" instead of "to", with only what is to be added, when it goes well with what "texts" has now: {"setting": "personality", "app": null, "more": "Talk like a pirate."}. When it goes against something in there, or something is to go, write "to" with the whole new text: everything else in it stays word for word. "to": "" clears the personality. Write it to the assistant, in the person's language, only with what they asked for.
- When they show how to answer something from now on ("when asked this, answer like this", "if somebody asks about X, say Y", "that is how you should have answered"), that is "instructions" with "example" instead of "more" or "to": {"setting": "instructions", "app": null, "example": {"asked": "When do you ship?", "answer": "Every Friday, wind permitting."}}. Both are in their words, the answer letter for letter, and each has to be clear from "message" or "earlier": else ask. One such line for each question. "texts" has the ones from before as "When asked: …" and "Answer like this: …" on two lines: to change one, write it again as "example"; to remove one, write "to" without it.
- "name": what the assistant is called, at most ${PERSONA_LIMITS.displayName} characters: only the name they chose, letter for letter. "greeting": one line it opens with when somebody greets it, in the person's language; "" clears it. For these two always write "to", never "more". A name can't be cleared. When they want another name or greeting but don't say which, ask.`;

const said = (value) => ({ true: 'on', false: 'off' }[value] ?? value);
const key = (app, name) => `${app ?? ''} ${name}`;
const phrase = ({ app, name, to }, by = 'what') => `${app ? `in ${APPS[app]}, ` : ''}${(SWITCHES[name] ?? CHOICES[name])[by]}: ${said(to)}`.replace(/^./, (c) => c.toUpperCase());

/** What is set now. @returns {Promise<{ app: 'slack'|'discord'|null, gen: number|null, name: string, value: string|null }[]>}   values as text; without the apps the bot doesn't have */
export async function settingsNow(rows, { userId, botId }) {
  const [bot] = await rows("SELECT personality, job AS instructions, display_name AS name, greeting, read_channels, 'web_search' = ANY (guest_tools) AS web_search FROM bots WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL", [botId, userId]);
  if (!bot) return [];
  const apps = {
    slack: (await rows("SELECT version, channels, guests, joins, guests_level, joins_level FROM bot_slack_apps WHERE bot_id = $1 AND user_id = $2 AND status <> 'disabled'", [botId, userId]))[0],
    discord: (await rows("SELECT version, guests, joins, guests_level, joins_level FROM bot_discord_apps WHERE bot_id = $1 AND user_id = $2 AND status <> 'disabled'", [botId, userId]))[0],
  };
  return [
    ...Object.entries(apps).flatMap(([app, a]) => (a ? SETTING_NAMES.filter((name) => a[name] !== undefined).map((name) => ({ app, gen: a.version, name, value: String(a[name]) })) : [])),
    ...['read_channels', 'web_search'].map((name) => ({ app: null, gen: null, name, value: String(bot[name]) })),
    ...Object.keys(TEXTS).map((name) => ({ app: null, gen: null, name, value: bot[name] })),
  ];
}

/** Its name, personality, greeting and instructions among them. The name is null while it only has the one it was made with. */
export const textsOf = (now) => Object.fromEntries(now.filter((s) => TEXTS[s.name]).map(({ name, value }) => [name, value]));

/** Said to the owner alone, without how much it does of what is off. */
export const settingsList = (now) => `My settings:\n${now.filter((s) => !TEXTS[s.name] && !(CHOICES[s.name] && now.some((o) => o.app === s.app && o.name === CHOICES[s.name].of && o.value !== 'true')))
  .map(({ app, name, value }) => `• ${phrase({ app, name, to: value }, 'mine')}`).join('\n')}\nYou can ask me to change these. My name, personality, greeting and instructions too: they are on your settings page, with my picture.`;

/**
 * What would change. asked: [{ setting, app, to }], for a text also { more } to add to it, or { example: { asked, answer } }, as that Claude wrote it, so nothing in it is trusted to be of the right kind.
 * here: the service they wrote in, which is meant where they name none and the bot has an app of its own there. others: the names of the owner's other bots.
 * @returns {{ no: 'unknown'|'no_app'|'clash'|'text'|'name' }|{ changes: { app, gen, name, was, to, more?, others?, shares? }[] }}   changes: in the order to do them
 */
export function settingChanges(asked, now, here, others = []) {
  const at = new Map(now.map((s) => [key(s.app, s.name), s]));
  const to = new Map();
  const more = new Map();
  const shares = []; // the pairs taught
  let whole = false;
  for (const { setting: name, app = null, to: value, more: added, example } of asked) {
    if (Object.hasOwn(TEXTS, name)) {
      const k = key(null, name);
      if (example !== undefined) { // several go together
        const pair = personaValue(exampleText(example) ?? '');
        if (name !== 'instructions' || !pair || value !== undefined || added !== undefined) return { no: 'unknown' };
        if (to.has(k) && !shares.length) return { no: 'clash' };
        const had = to.get(k) ?? at.get(k)?.value ?? '';
        const kept = withoutExample(had, example.asked);
        const text = personaValue([kept, pair].filter(Boolean).join('\n'));
        if (personaProblem(CHAT_FIELDS[name], text ?? '', others)) return { no: 'text' };
        // One that takes another's place: the card has the whole new text.
        if (kept !== had.trimEnd()) whole = true;
        if (whole) more.delete(k); else more.set(k, [more.get(k), pair].filter(Boolean).join('\n'));
        to.set(k, text);
        shares.push(pair);
        continue;
      }
      if (to.has(k)) return { no: 'clash' };
      if (typeof (added ?? value) !== 'string' || (added !== undefined && (LINES.includes(name) || value !== undefined || !added.trim()))) return { no: 'unknown' };
      const text = personaValue(added === undefined ? value : [at.get(k)?.value, added.trim()].filter(Boolean).join('\n'));
      if (personaProblem(CHAT_FIELDS[name], text ?? '', others)) return { no: name === 'name' ? 'name' : 'text' };
      to.set(k, text);
      if (added !== undefined) more.set(k, added.trim());
      continue;
    }
    const about = Object.hasOwn(SWITCHES, name) ? SWITCHES[name] : Object.hasOwn(CHOICES, name) ? SWITCHES[CHOICES[name].of] : null;
    const wanted = Object.hasOwn(SWITCHES, name) ? (value === 'on' ? 'true' : value === 'off' ? 'false' : null) : about && Object.hasOwn(LEVELS[CHOICES[name].of], value) ? value : null;
    if (!about || !wanted || (app !== null && !Object.hasOwn(APPS, app))) return { no: 'unknown' };
    let places = [null];
    if (about.apps) {
      const own = about.apps.filter((a) => at.has(key(a, name)));
      places = app ? own.filter((a) => a === app) : own.includes(here) ? [here] : own;
      if (!places.length) return { no: 'no_app' };
    }
    for (const place of places) {
      const k = key(place, name);
      if (to.has(k) && to.get(k) !== wanted) return { no: 'clash' };
      to.set(k, wanted);
    }
  }
  // In Slack the other two need this one, so it is turned on with them: the card says so too.
  if (['guests', 'joins'].some((name) => to.get(key('slack', name)) === 'true')) {
    if (to.get(key('slack', 'channels')) === 'false') return { no: 'clash' };
    to.set(key('slack', 'channels'), 'true');
  }
  // And they go off with it: the card says that as well, and they are turned off before it.
  if (to.get(key('slack', 'channels')) === 'false') for (const name of ['guests', 'joins']) if (at.has(key('slack', name))) to.set(key('slack', name), 'false');
  const order = (c) => SETTING_NAMES.indexOf(c.name) * (to.get(key(c.app, c.name)) === 'false' ? -1 : 1);
  return { changes: now.filter((s) => to.has(key(s.app, s.name)) && (to.get(key(s.app, s.name)) !== s.value || (s.name === 'instructions' && shares.length)))
    .sort((a, b) => order(a) - order(b))
    .map(({ app, gen, name, value }) => ({ app, gen, name, was: value, to: to.get(key(app, name)), ...(more.has(key(app, name)) && { more: more.get(key(app, name)) }), ...(name === 'name' && { others }), ...(name === 'instructions' && shares.length && { shares: shares.filter((p) => `\n${to.get(key(null, name))}\n`.includes(`\n${p}\n`)) }) })) };
}

/** The lines of the card for each change: what it will be, and what that means. bot: the name it was made with, which is still what picks it in chat. A text is there whole: what is added, or all of the new one. */
export function settingLines(changes, now, bot) {
  const then = new Map(now.map((s) => [key(s.app, s.name), s.value]));
  for (const c of changes) then.set(key(c.app, c.name), c.to);
  return changes.map((c) => {
    if (c.name === 'name') return cardLine(TEXTS.name, `${c.to} (to pick it by name in chat, still write “${bot}” first)`);
    if (TEXTS[c.name] && (c.to === null || LINES.includes(c.name))) return cardLine(TEXTS[c.name], c.to ?? 'none any more');
    if (TEXTS[c.name]) {
      const text = cardText(`${TEXTS[c.name]}, ${c.more ? 'added to what is there' : 'the whole new text'}`, c.more ?? c.to);
      return c.shares ? `${text}\n${cardText('Answers in it that whoever may talk to it gets too', c.shares.join('\n'))}` : text;
    }
    const more = c.to === 'true' ? SWITCHES[c.name].on(c.app) : CHOICES[c.name] && then.get(key(c.app, CHOICES[c.name].of)) !== 'true' ? `Counts once “${SWITCHES[CHOICES[c.name].of].what}” is on` : null;
    return cardLine('Setting', `${phrase(c)}${more ? `. ${more}.` : ''}`);
  });
}
