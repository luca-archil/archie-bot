// A bot as a file on the person's own computer. What the server puts in one is in apps/web/src/moving.js, and it checks
// everything again before a bot is made from it; here it is only read, so that the page can show it first.

export const FILE_MAX = 3_500_000;
/** Without what nobody can see: a file can come from somebody else, and the person reads it here before a bot goes by it. */
const HIDDEN = /[\u{e0000}-\u{e0fff}\u202a-\u202e\u2060-\u206f\u200b\u200e\u200f\ufeff\u3164\u115f\u1160\uffa0\u00ad]/gu;
const seen = (value) => (typeof value === 'string' ? value.replace(HIDDEN, '') : value);
const text = (value, most) => (typeof value === 'string' && value.length <= most ? value : null);
const list = (value, most, one) => (value === undefined ? [] : Array.isArray(value) && value.length <= most && value.every(one) ? value : null);

/** What is in a file: { name, displayName, personality, greeting, job, picture, notes, plans }, or null for a file that isn't a bot's. */
export function readBotFile(source) {
  let f;
  try { f = JSON.parse(source); } catch { return null; }
  if (f?.archie !== 'bot' || f.version !== 1) return null;
  const notes = list(f.notes, 200, (n) => typeof n?.file === 'string' && typeof n.text === 'string');
  const plans = list(f.plans, 100, (p) => typeof (p?.kind === 'schedule' ? p.when : p?.kind === 'watch' ? p.url : null) === 'string');
  const [personality, greeting, job] = [text(seen(f.personality ?? ''), 4000), text(seen(f.greeting ?? ''), 500), text(seen(f.job), 4000)];
  if (!notes || !plans || personality === null || greeting === null || !job?.trim()) return null;
  const picture = typeof f.picture?.figure === 'string' && typeof f.picture.background === 'string' ? { figure: f.picture.figure, background: f.picture.background } : null;
  return { name: typeof f.name === 'string' && /^[a-z0-9][a-z0-9-]{0,39}$/.test(f.name) ? f.name : '', displayName: text(f.displayName ?? null, 40), personality, greeting, job, picture,
    notes: notes.map((n) => ({ file: n.file, text: seen(n.text) })), plans: plans.map((p) => (p.prompt === undefined ? p : { ...p, prompt: seen(p.prompt) })) };
}

const some = (n, one, more = `${one}s`) => (n ? [`${n} ${n === 1 ? one : more}`] : []);
export const listed = (parts) => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`);
/** What a file brings besides what the form shows, in words. */
export const broughtWords = ({ greeting, notes, plans }) => listed([...(greeting ? ['a greeting'] : []), ...some(notes.length, 'note'), ...some(plans.length, 'plan')]);
export const planWords = (p) => `${p.kind === 'schedule' ? p.when : `watch ${p.url}`}${p.prompt ? `: ${p.prompt}` : ''}`;

/** What of a bot is not in its file, in words; '' when all of it is. */
export function leftWords({ notes, more, plans }) {
  const out = [...some(notes, 'note'), ...(more ? ['some of its many notes'] : []), ...some(plans, 'plan')];
  return out.length ? `Not in it: ${listed(out)}, too big or not text.` : '';
}
