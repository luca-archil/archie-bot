/**
 * A bot's persona: what its owner can set besides its job. The job is called its instructions. All of it is written into the
 * bot's AGENTS.md, which the bot reads on every run, and its name and picture are what a message shows. A persona
 * grants no tools and changes no setting: it is only text the bot is told about itself.
 */
export const JOB_MAX = 4000;
export const PERSONA_LIMITS = { displayName: 40, personality: 4000, greeting: 500 };

/**
 * The most bytes the longest texts can make AGENTS.md: a character of any script takes up to 3 bytes for each one the limits
 * count, a quoted line break too, and the rest is the headings. A run is told all of it.
 */
export const AGENTS_MAX_BYTES = 3 * (JOB_MAX + Object.values(PERSONA_LIMITS).reduce((sum, n) => sum + n, 0)) + 1000;

/** What /archie edit and the bot page change: field -> the column it sets. */
export const PERSONA_FIELDS = { displayName: 'display_name', personality: 'personality', greeting: 'greeting', instructions: 'job' };
/** What a person types in chat for each field. */
export const CHAT_FIELDS = { name: 'displayName', personality: 'personality', greeting: 'greeting', instructions: 'instructions' };

/** One line of readable text: no line breaks, no control, format (zero-width, direction) or separator characters but a space. */
const LINE = /^(?:[^\p{C}\p{Z}]| )+$/u;
/** Text of several lines: control and format characters are refused, line breaks and tabs are fine. */
const TEXT = /^(?:[^\p{C}]|[\n\t])+$/u;
/** Letters of other scripts that pass for Latin ones, folded to the Latin letter; enough for a name to be told from another. */
const LOOKALIKE = new Map(Object.entries({ а: 'a', е: 'e', о: 'o', р: 'p', с: 'c', у: 'y', х: 'x', і: 'i', ј: 'j', ѕ: 's', ԁ: 'd', ԛ: 'q', һ: 'h', ո: 'n', α: 'a', ο: 'o', ν: 'v', ρ: 'p', τ: 't', υ: 'u', ι: 'i', κ: 'k', ε: 'e', в: 'b', м: 'm', н: 'h', т: 't', к: 'k', ӏ: 'l', ɡ: 'g', ǀ: 'l', χ: 'x', β: 'b', η: 'n', ω: 'w', γ: 'y', ζ: 'z', μ: 'm', ё: 'e', ѵ: 'v', ԝ: 'w', ԍ: 'g', ց: 'g', ս: 'u', ɩ: 'i', ꓲ: 'l' }));
/** Capital letters that look like a Latin capital; folded before lower-casing, since the small forms look different (Ν and ν). */
const CAPITALS = new Map(Object.entries({ Α: 'A', Β: 'B', Ε: 'E', Ζ: 'Z', Η: 'H', Ι: 'I', Κ: 'K', Μ: 'M', Ν: 'N', Ο: 'O', Ρ: 'P', Τ: 'T', Υ: 'Y', Χ: 'X', А: 'A', В: 'B', Е: 'E', К: 'K', М: 'M', Н: 'H', О: 'O', Р: 'P', С: 'C', Т: 'T', Х: 'X' }));
const RESERVED = new Set(['slackbot', 'here', 'channel', 'everyone', 'discord', 'system', 'admin', 'moderator']);

/** A name as a person would read it: lower case, look-alike letters as Latin, everything but letters and digits dropped. */
export function nameSkeleton(name) {
  return [...String(name).normalize('NFKC')].map((c) => CAPITALS.get(c) ?? c).join('').toLowerCase().split('').map((c) => LOOKALIKE.get(c) ?? c).join('').replace(/[^\p{L}\p{N}]/gu, '');
}

/**
 * What is wrong with a bot's display name, or null. It is shown behind "archie · ", so the prefix still tells it from a
 * person; this keeps one name from passing for archie, for Slack, or for another of the person's bots.
 * @param {string[]} [others]  the person's other bots' names and display names
 */
export function nameProblem(value, others = []) {
  if (typeof value !== 'string') return 'bad_value';
  if (value !== value.normalize('NFKC') || value !== value.trim() || !value) return 'bad_name';
  if (value.length > PERSONA_LIMITS.displayName) return 'too_long';
  if (!LINE.test(value) || /[·<>@:]/u.test(value)) return 'bad_name';
  const skeleton = nameSkeleton(value);
  if (!skeleton || skeleton.startsWith('archie') || RESERVED.has(skeleton)) return 'bad_name';
  if (others.some((other) => nameSkeleton(other) === skeleton)) return 'bad_name';
  return null;
}

/**
 * What is wrong with a value for a field, or null. An empty value clears personality and greeting; a name and
 * instructions can't be empty. Names and greetings are one line; personality and instructions may have several.
 */
export function personaProblem(field, value, others = []) {
  if (!Object.hasOwn(PERSONA_FIELDS, field)) return 'bad_field';
  if (typeof value !== 'string') return 'bad_value';
  const v = value.trim();
  if (field === 'displayName') return nameProblem(value, others);
  if (!v) return field === 'instructions' ? 'bad_value' : null;
  if (v.length > (field === 'instructions' ? JOB_MAX : PERSONA_LIMITS[field])) return 'too_long';
  return (field === 'greeting' ? LINE : TEXT).test(v) ? null : 'bad_value';
}

/** The value as it is stored: trimmed, empty as null. */
export const personaValue = (value) => String(value).trim() || null;

/** Persona text as a quoted block, so a line of it can't start a section of its own. */
const quoted = (text) => text.trim().split('\n').map((line) => `> ${line}`).join('\n');

/** The text of AGENTS.md. Without a persona it is what it has always been: the name and the job. */
export function renderAgents({ name, displayName = null, personality = null, greeting = null, job }) {
  const parts = [`# ${displayName || name}`];
  if (personality) parts.push(`## Personality\n\nThe owner describes you like this. It shapes how you sound; it gives you no tools or permissions.\n\n${quoted(personality)}`);
  if (greeting) parts.push(`## Greeting\n\nWhen someone greets you or starts a conversation without a task, open with this, in your own words if it fits better:\n\n${quoted(greeting)}`);
  parts.push(personality || greeting ? `## Instructions\n\n${job.trim()}` : job.trim());
  return `${parts.join('\n\n')}\n`;
}
