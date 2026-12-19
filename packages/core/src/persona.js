/**
 * A bot's persona: what its owner can set besides its job. The job is called its instructions. All of it is written into the
 * bot's AGENTS.md, which the bot reads on every run, and its name and avatar are what a message shows.
 */
import { ICON } from './identity.js';

export const JOB_MAX = 4000;
export const PERSONA_LIMITS = { name: 40, personality: 1000, greeting: 300 };

/** What /archie edit and the bot page change: field -> the column it sets. */
export const PERSONA_FIELDS = { name: 'display_name', avatar: 'icon', personality: 'personality', greeting: 'greeting', instructions: 'job' };

/** One line of readable text: no line breaks, no control characters. */
const LINE = /^[^\p{Cc}\p{Cf}]+$/u;

/**
 * What is wrong with a value for a field, or null. An empty value clears the field (not instructions: a bot needs them).
 * Names and greetings are one line; personality and instructions may have several.
 */
export function personaProblem(field, value) {
  if (!Object.hasOwn(PERSONA_FIELDS, field)) return 'unknown_field';
  if (typeof value !== 'string') return 'bad_value';
  const v = value.trim();
  if (!v) return field === 'instructions' ? 'bad_value' : null;
  if (field === 'avatar') return ICON.test(v.replace(/^:|:$/g, '')) ? null : 'bad_avatar';
  if (field === 'instructions') return v.length > JOB_MAX ? 'too_long' : null;
  if (field === 'personality') return v.length > PERSONA_LIMITS.personality ? 'too_long' : null;
  if (v.length > PERSONA_LIMITS[field]) return 'too_long';
  return LINE.test(v) ? null : 'bad_value';
}

/** The value as it is stored: trimmed, an avatar without its colons, empty as null. */
export const personaValue = (field, value) => {
  const v = String(value).trim();
  if (!v) return null;
  return field === 'avatar' ? v.replace(/^:|:$/g, '') : v;
};

/** The text of AGENTS.md. Without a persona it is what it has always been: the name and the job. */
export function renderAgents({ name, displayName = null, personality = null, greeting = null, job }) {
  const parts = [`# ${displayName || name}`];
  if (personality) parts.push(`## Personality\n\n${personality.trim()}`);
  if (greeting) parts.push(`## Greeting\n\nWhen someone greets you or starts a conversation without a task, open with this, in your own words if it fits better: ${greeting.trim()}`);
  parts.push(personality || greeting ? `## Instructions\n\n${job.trim()}` : job.trim());
  return `${parts.join('\n\n')}\n`;
}
