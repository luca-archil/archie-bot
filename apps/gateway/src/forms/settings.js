// The form of a bot's settings: its name, personality, greeting and instructions, all at once.
import { createHash } from 'node:crypto';
import { JOB_MAX, PERSONA_LIMITS, personaProblem } from '@archie/core';
import { personalityNamed } from '@archie/web/personalities';

const FIELDS = [
  { id: 'name', field: 'displayName', label: 'Name', hint: 'What people see when it writes.', max: PERSONA_LIMITS.displayName, required: true },
  { id: 'personality', field: 'personality', label: 'Personality', hint: 'Your own words, or a ready-made one by name: Playful, Dry wit, Upbeat coach…', max: PERSONA_LIMITS.personality, lines: true },
  { id: 'greeting', field: 'greeting', label: 'Greeting', hint: 'How it says hello. One line.', max: PERSONA_LIMITS.greeting },
  { id: 'instructions', field: 'instructions', label: 'Instructions', hint: 'Its job: what it should do, and how.', max: JOB_MAX, lines: true, required: true },
];
const ID = /^settings:([0-9a-f-]{36}):([\w-]{24})$/;
const STAMP = 6;

const WHY = {
  too_long: () => 'That is too long.',
  bad_name: () => 'Use plain letters, numbers and spaces, not starting with archie, and not the name of another of your bots.',
  bad_value: (id, text) => (!text ? 'This can\'t be empty.' : `${id === 'greeting' ? 'Write it as one line. ' : ''}Some emoji, like 👩‍💻, and invisible characters from copied text don't work.`),
};

/** As it is compared: services change line ends, and leave out white space around a text. */
const tidy = (text) => String(text ?? '').replace(/\r\n?/g, '\n').trim();
const stamp = (text) => createHash('sha256').update(text).digest('base64url').slice(0, STAMP);
const EMOJI = /:[a-z0-9_+'-]+:|\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|\u200d|\ufe0f/gu;
/**
 * Slack may give an emoji back as its name (:tada:), and & < > as &amp; &lt; &gt; (its docs don't say). A text where nothing else is
 * different is one nobody touched. One emoji put in another's place there isn't noticed; a service that gives emoji back as they are isn't affected.
 */
const written = (now, sent) => {
  const named = /:[a-z0-9_+'-]+:/.test(sent) && !/\p{Extended_Pictographic}/u.test(sent) && /[\p{Extended_Pictographic}\p{Regional_Indicator}]/u.test(now);
  const plain = sent.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  return [sent, plain].some((s) => s === now || (named && s.replace(EMOJI, '') === now.replace(EMOJI, '')));
};

const saved = async (db, userId, botId) => {
  const { rows: [b] } = await db.query('SELECT id, name, display_name, personality, greeting, job FROM bots WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL AND ready_at IS NOT NULL', [botId, userId]);
  return b && { name: b.name, texts: { name: tidy(b.display_name || b.name), personality: tidy(b.personality), greeting: tidy(b.greeting), instructions: tidy(b.job) } };
};
const listed = (words) => (words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words.at(-1)}` : words[0]);

/** @returns {Promise<import('./index.js').Form | null>} */
export async function settingsForm({ db, userId, botId }) {
  const bot = await saved(db, userId, botId);
  return bot && {
    id: `settings:${botId}:${FIELDS.map((f) => stamp(bot.texts[f.id])).join('')}`, title: `Settings of ${bot.name}`,
    fields: FIELDS.map(({ id, label, hint, max, lines, required }) => ({ id, label, hint, max, lines, required, value: bot.texts[id] })),
  };
}

/** @type {import('./index.js').FormKind} */
export default {
  handles: (id) => ID.test(id),
  async submit({ user, id, values, bots, db }) {
    const [, botId, stamps] = ID.exec(id);
    const bot = await saved(db, user.id, botId);
    if (!bot) return { answer: 'That bot isn\'t there any more. Nothing was changed.' };
    const others = bots.filter((b) => b.id !== botId).flatMap((b) => [b.name, b.display_name].filter(Boolean));
    const changes = {};
    const errors = {};
    const words = [];
    for (const [i, f] of FIELDS.entries()) {
      if (typeof values[f.id] !== 'string') continue;
      const now = bot.texts[f.id];
      const sent = tidy(values[f.id]);
      const opened = stamps.slice(i * STAMP, (i + 1) * STAMP);
      // Left as it was when the form opened: not a change, also when it was changed somewhere else since.
      if (sent === now || stamp(sent) === opened || (stamp(now) === opened && written(now, sent))) continue;
      const text = f.id === 'personality' ? personalityNamed(sent) ?? sent : sent;
      const problem = personaProblem(f.field, text, others);
      if (stamp(now) !== opened) errors[f.id] = 'This was changed somewhere else since you opened the form. Copy your text, and open the form again.';
      else if (problem) errors[f.id] = (WHY[problem] ?? WHY.bad_value)(f.id, text);
      else { changes[f.field] = text; words.push(f.id); }
    }
    if (Object.keys(errors).length) {
      return { errors, answer: `Nothing was changed.\n${FIELDS.filter((f) => errors[f.id]).map((f) => `${f.label}: ${errors[f.id]}`).join('\n')}\nOpen the form again with /archie settings ${bot.name}.` };
    }
    if (!words.length) return { answer: 'Nothing was changed.' };
    return { answer: `Changing ${bot.name}'s ${listed(words)}. I'll message you when it's done.`, chore: { kind: 'edit_bot', args: { name: bot.name, changes } } };
  },
};
