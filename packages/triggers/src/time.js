// Calendar rules and elapsed-hour intervals follow Spindle's schedules.mjs.
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const FULL_DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const HOUR = 3_600_000;

export function parseWhen(when) {
  const text = String(when ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  const every = /^every (\d{1,2}) ?h(?:ours?)?$/.exec(text);
  if (every && Number(every[1]) >= 1 && Number(every[1]) <= 24) return { kind: 'every', hours: Number(every[1]) };
  const calendar = /^(daily|every day|weekdays|weekly ([a-z]+)) ([01]?\d|2[0-3]):([0-5]\d)$/.exec(text);
  if (calendar) {
    const [, type, weekday, hour, minute] = calendar;
    const time = { h: Number(hour), m: Number(minute) };
    if (!weekday) return { kind: type === 'weekdays' ? 'weekdays' : 'daily', ...time };
    const day = weekday.length === 3 ? DAYS.indexOf(weekday) : FULL_DAYS.indexOf(weekday);
    if (day >= 0) return { kind: 'weekly', day, ...time };
  }
  throw new RangeError('Use daily 09:00, weekdays 08:30, weekly mon 09:00, or every 6h.');
}

function formatter(timeZone) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: timeZone ?? 'UTC', hourCycle: 'h23', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
}

// Treat wall-clock fields as UTC solely for calendar arithmetic.
function wall(ms, clock) {
  const fields = Object.fromEntries(clock.formatToParts(ms).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(fields.year, fields.month - 1, fields.day, fields.hour, fields.minute, fields.second);
}

function midnight(local) {
  const day = new Date(local);
  day.setUTCHours(0, 0, 0, 0);
  return day;
}

function resolveWall(local, clock) {
  // Examine offsets either side of a transition. Use the first instant in an overlap
  // and move forward by the gap when the requested clock time does not exist.
  const offsets = new Set([-36, 0, 36].map((hours) => {
    const sample = local + hours * HOUR;
    return wall(sample, clock) - sample;
  }));
  const candidates = [...offsets].map((offset) => local - offset).sort((a, b) => a - b);
  return candidates.find((instant) => wall(instant, clock) >= local);
}

export function nextRun(rule, timezone, after, anchor = after) {
  if (rule.kind === 'every') {
    const interval = rule.hours * HOUR;
    return anchor + (Math.floor((after - anchor) / interval) + 1) * interval;
  }
  const clock = formatter(timezone);
  const day = midnight(wall(after, clock));
  for (let offset = 0; offset < 9; offset++, day.setUTCDate(day.getUTCDate() + 1)) {
    const weekday = day.getUTCDay();
    if (rule.kind === 'weekdays' && (weekday === 0 || weekday === 6)) continue;
    if (rule.kind === 'weekly' && weekday !== rule.day) continue;
    const scheduled = day.getTime() + (rule.h * 60 + rule.m) * 60_000;
    const instant = resolveWall(scheduled, clock);
    if (instant > after) return instant;
  }
  throw new RangeError('Could not calculate the next schedule occurrence.');
}

export function localDay(timezone, now) {
  const clock = formatter(timezone);
  const day = midnight(wall(now, clock));
  const date = day.toISOString().slice(0, 10);
  day.setUTCDate(day.getUTCDate() + 1);
  return { date, reset: resolveWall(day.getTime(), clock) };
}

/** A time zone's own name for it, or null when there is none like it. Only names (America/Los_Angeles, UTC): an offset doesn't know about summer time. */
export function zoneOf(name) {
  if (typeof name !== 'string' || !/^[a-z]+(?:[/_+-][a-z0-9]+)*$/i.test(name.trim())) return null;
  try { return new Intl.DateTimeFormat('en-US', { timeZone: name.trim() }).resolvedOptions().timeZone; } catch { return null; }
}

/** The moment a clock in that time zone shows this day and time (2027-01-15T09:00), or null when that is no date. */
export function momentOf(local, timezone) {
  const at = typeof local === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(local) ? Date.parse(`${local}Z`) : NaN;
  if (!Number.isFinite(at) || new Date(at).toISOString().slice(0, 16) !== local) return null;
  return new Date(resolveWall(at, formatter(timezone)));
}

/** What a clock there shows at that moment: 2027-01-15T09:00. */
export const clockAt = (moment, timezone) => new Date(wall(+moment, formatter(timezone))).toISOString().slice(0, 16);
/** In words, such as "Tue, Jan 5, 2027 at 09:00". */
export const dayAndTime = (moment, zone) => `${new Intl.DateTimeFormat('en-US', { timeZone: zone ?? 'UTC', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(moment))} at ${clockAt(new Date(moment), zone).slice(11)}`;
