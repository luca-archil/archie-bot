// A bot as a file, to keep or to make another one from: how it is, its own notes, and its schedules and watches. Never what
// belongs to the account: chats, connected tools, its own chat apps, keys, who may talk to it. The page saves the file and
// reads it (public/move.js); a request to make a bot from one is checked here again, as anybody can write such a file.
import { personaProblem } from '@archie/core';
import { writing } from '@archie/provision';
import { pageOf, TriggerError, wakeDetails } from '@archie/triggers';

export const PLANS_MAX = 100;
/** The most bytes a file gets: what the page reads (public/move.js, FILE_MAX) and a request holds. Some characters take six bytes in one, so a million bytes of notes can be more. */
export const FILE_BYTES = 3_400_000;
/** The request with a whole file in it, and what was changed on the form. */
export const FILE_BODY_MAX = 4 * 1024 * 1024;

const PLAN = { schedule: ['when', 'prompt'], watch: ['url', 'intervalMinutes', 'prompt', 'tell', 'words'] };
/** As the page writes it: spread out, for somebody who opens it. */
const size = (value) => Buffer.byteLength(JSON.stringify(value, null, 2));
const pick = (from, keys) => Object.fromEntries(keys.filter((k) => from[k] !== undefined && from[k] !== null).map((k) => [k, from[k]]));

/** The file. memory: all of it, as provisioner.botMemory(…, { whole: true }) gives it. left: how many of its notes don't fit or are no text. */
export function botFile(bot, memory, plans) {
  const whole = memory.files.filter((f) => f.text !== null && !f.cut);
  const here = plans.filter((p) => Object.hasOwn(PLAN, p.kind));
  const notes = [];
  const file = {
    archie: 'bot', version: 1,
    ...pick(bot, ['name', 'displayName', 'personality', 'greeting']), job: bot.job,
    ...(bot.drawing && { picture: bot.drawing }),
    notes,
    plans: here.slice(0, PLANS_MAX).map((p) => ({ kind: p.kind, ...pick(p.spec, PLAN[p.kind]), ...(p.kind === 'watch' && p.spec.do === 'message' && { url: pageOf(p.spec), tell: true }) })),
  };
  let room = FILE_BYTES - size(file);
  for (const { path, text } of whole) {
    const note = { file: path, text };
    const takes = size(note) + 30; // and how far in it stands
    // As strict as making a bot from it is, so a note that could not be put back is counted here and doesn't spoil the file.
    if (takes > room || !writing([note])) continue;
    room -= takes;
    notes.push(note);
  }
  return {
    file,
    left: { notes: memory.files.length - notes.length, more: memory.more, plans: Math.max(0, here.length - PLANS_MAX) },
  };
}

/** What a file brings besides the texts of the form, checked: { greeting, displayName, write, plans }, or the code of what is wrong with it. now: for schedules. */
export function broughtBy({ greeting = '', displayName = null, notes = [], plans = [] }, timezone, now) {
  const write = writing(notes);
  if (!write || !Array.isArray(plans) || plans.length > PLANS_MAX || (displayName !== null && typeof displayName !== 'string')) return 'bad_file';
  const problem = personaProblem('greeting', greeting);
  if (problem) return problem;
  try {
    for (const p of plans) {
      if (!Object.hasOwn(PLAN, String(p?.kind))) return 'bad_file';
      wakeDetails(p.kind, p, timezone, now);
    }
  } catch (err) {
    if (err instanceof TriggerError) return 'bad_file';
    throw err;
  }
  return { greeting, displayName, write, plans: plans.map((p) => ({ kind: p.kind, ...pick(p, PLAN[p.kind]) })) };
}
