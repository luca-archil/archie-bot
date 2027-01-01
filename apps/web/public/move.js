// A bot as a file on the person's own computer. What the server puts in one is in apps/web/src/moving.js, and it checks
// everything again before a bot is made from it; here it is only read, so that the page can show it first.

export const FILE_MAX = 3_500_000;
/** What nobody can see. Not the two that join letters and emoji. A file can come from somebody else, and the person reads it here before a bot goes by it. */
const HIDDEN = /(?![\t\n\r\u200c\u200d])[\p{Cc}\p{Cf}\u{e0000}-\u{e0fff}\u2028\u2029\u3164\u115f\u1160\uffa0]|\u034f/gu;
/** What the bot will get, with those written out: [U+200B]. */
export const visible = (value) => value.replace(HIDDEN, (c) => `[U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}]`);
const text = (value, most) => (typeof value === 'string' && value.length <= most ? value : null);
const list = (value, most, one) => (value === undefined ? [] : Array.isArray(value) && value.length <= most && value.every(one) ? value : null);

/** What is in a file: { name, displayName, personality, greeting, job, picture, notes, plans }, or null for a file that isn't a bot's.
 * The job and personality go into fields, which can't show what nobody can see: that is taken out, and `cleaned` says so. The rest stays as it is; show it with visible(). */
export function readBotFile(source) {
  let f;
  try { f = JSON.parse(source); } catch { return null; }
  if (f?.archie !== 'bot' || f.version !== 1) return null;
  const notes = list(f.notes, 200, (n) => typeof n?.file === 'string' && typeof n.text === 'string');
  const plans = list(f.plans, 100, (p) => typeof (p?.kind === 'schedule' ? p.when : p?.kind === 'watch' ? p.url : null) === 'string');
  const [personality, greeting, job] = [text(f.personality ?? '', 4000), text(f.greeting ?? '', 500), text(f.job, 4000)];
  if (!notes || !plans || personality === null || greeting === null || job === null) return null;
  const clean = { personality: personality.replace(HIDDEN, ''), job: job.replace(HIDDEN, '') };
  if (!clean.job.trim()) return null;
  const picture = typeof f.picture?.figure === 'string' && typeof f.picture.background === 'string' ? { figure: f.picture.figure, background: f.picture.background } : null;
  return { name: typeof f.name === 'string' && /^[a-z0-9][a-z0-9-]{0,39}$/.test(f.name) ? f.name : '', displayName: text(f.displayName ?? null, 40), ...clean, greeting, picture,
    notes: notes.map((n) => ({ file: n.file, text: n.text })), plans, cleaned: clean.personality !== personality || clean.job !== job };
}

const some = (n, one, more = `${one}s`) => (n ? [`${n} ${n === 1 ? one : more}`] : []);
export const listed = (parts) => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`);
/** What a file brings besides what the form shows, in words. */
export const broughtWords = ({ displayName, greeting, notes, plans }) => listed([...(displayName ? [`the name “${visible(displayName)}” on its messages`] : []), ...(greeting ? ['a greeting'] : []), ...some(notes.length, 'note'), ...some(plans.length, 'plan')]);
/** Without a time of its own a watch looks every 15 minutes (packages/triggers/src/store.js). */
export const planWords = (p) => `${p.kind === 'schedule' ? p.when : `watch ${p.url} every ${p.intervalMinutes ?? 15} minutes${Array.isArray(p.words) && p.words.length ? ` for ${p.words.map((w) => `“${w}”`).join(' or ')}` : ''}${p.tell === true ? ', told in fixed words' : ''}`}${p.prompt ? `: ${p.prompt}` : ''}`;

/** What of a bot is not in its file, in words; '' when all of it is. */
export function leftWords({ notes, more, plans }) {
  const out = [...some(notes, 'note'), ...(more ? ['some of its many notes'] : []), ...some(plans, 'plan')];
  return out.length ? `Not in it: ${listed(out)}, too big or not text.` : '';
}
