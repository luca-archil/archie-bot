import { nextRun, parseWhen } from './time.js';
import { watchUrl } from './page.js';
import { closedUrl, plainly, promptOf, TriggerError } from './details.js';
import { eventSpec } from './events.js';
import { ruleSpec, wordList } from './rules.js';

export { promptOf, TriggerError };

export const KINDS = ['schedule', 'task', 'watch'];
const AGAIN = [...KINDS, 'event']; // one of those is only made from what its owner asked for in the chat and allowed on a card (apps/worker/src/asked-wakes.js)
const LISTED = [...AGAIN, 'hook', 'rule']; // a link is made in hooks.js, and only on the page; here it is listed, paused and deleted. A rule (rules.js) is made as an event is
const MIN_WATCH_MINUTES = 15;
export const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function taskDue(value, now) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/i.test(value)) {
    throw new TriggerError('Give the task a date and time with its time zone offset, like 2027-01-15T09:00-08:00.');
  }
  const due = new Date(value);
  // Date.parse normalizes some nonexistent calendar dates. Validate the local
  // calendar day independently of the supplied UTC offset.
  const day = new Date(value.slice(0, 10) + 'T00:00:00Z');
  if (!Number.isFinite(+due) || !Number.isFinite(+day) || day.toISOString().slice(0, 10) !== value.slice(0, 10) || +due <= now) {
    throw new TriggerError('Give the task a valid date and time in the future.');
  }
  return due.toISOString();
}

/** What is kept of a new wake and when it is due first. Throws a TriggerError that says what is wrong with it. */
export function wakeDetails(kind, input, timezone, now) {
  if (kind === 'schedule') {
    const when = String(input.when ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
    let rule;
    try { rule = parseWhen(when); } catch (err) { throw new TriggerError(err.message); }
    return { spec: { when, prompt: promptOf(input.prompt) }, next: nextRun(rule, timezone, now) };
  }
  if (kind === 'task') {
    const due = taskDue(input.due, now);
    return { spec: { due, prompt: promptOf(input.prompt) }, next: Date.parse(due) };
  }
  if (kind === 'event') return { spec: eventSpec(input), next: now };
  if (kind === 'rule') return { spec: ruleSpec(input), next: null }; // it never comes due by the clock
  const intervalMinutes = input.intervalMinutes ?? MIN_WATCH_MINUTES;
  if (!Number.isSafeInteger(intervalMinutes) || intervalMinutes < MIN_WATCH_MINUTES || !Number.isFinite(+new Date(now + intervalMinutes * 60_000))) {
    throw new TriggerError('Choose a valid whole number of minutes, at least 15.');
  }
  let url;
  try { url = watchUrl(input.url).href; } catch (err) { throw new TriggerError(err.message); }
  const told = plainly(input.tell, input.prompt);
  const words = wordList(input.words);
  if (words.length && !told.do) throw new TriggerError('Words to look for on a page are only for a message in fixed words.');
  return { spec: { url: told.do ? closedUrl(url) : url, ...(told.do && { page: url }), intervalMinutes, prompt: promptOf(input.prompt, true), ...told, ...(words.length && { words }) }, next: now };
}

const fields = 't.id, t.bot_id AS "botId", t.kind, t.spec, t.enabled, t.next_run_at AS "nextRunAt"';

/** When a rule last had something for its owner that couldn't be sent, however that run ended. */
const UNSENT = "(SELECT max(coalesce(r.finished_at, r.created_at)) FROM runs r WHERE r.user_id = b.user_id AND r.trigger_kind = 'rule' AND r.trigger_id = t.id AND r.status = 'failed')";

function validate(kind, id, kinds = KINDS) {
  if (!kinds.includes(kind) || (id !== undefined && !UUID.test(id))) throw new TriggerError('Trigger not found.');
}

export function createTriggerStore(db, { clock = Date.now } = {}) {
  async function replay(userId, requestId) {
    if (!requestId) return undefined;
    const { rows } = await db.query(
      'SELECT result FROM wake_command_results WHERE user_id = $1 AND request_id = $2', [userId, requestId]);
    return rows[0]?.result;
  }

  function visible(result) {
    if (result?.error === 'task_fired') throw new TriggerError('This task has already fired.');
    if (result?.nextRunAt) result.nextRunAt = new Date(result.nextRunAt);
    return result ?? null;
  }

  async function change(userId, kind, target, action, requestId, { next = null, expected = null, spec = null, created = null } = {}) {
    const { rows: [{ result }] } = await db.query(
      'SELECT change_wake_trigger($1, $2, $3, $4, $5, $6, $7, $8, $9) AS result',
      [userId, requestId ?? null, action, kind, target, next, expected, spec, created]);
    return visible(result);
  }

  return {
    async create(userId, botId, kind, input, { requestId } = {}) {
      validate(kind, botId);
      const saved = await replay(userId, requestId);
      if (saved !== undefined) return visible(saved);
      const { rows: [bot] } = await db.query(
        `SELECT u.time_zone AS timezone FROM bots b JOIN users u ON b.user_id = u.id
         WHERE b.id = $1 AND b.user_id = $2 AND b.deleted_at IS NULL`, [botId, userId]);
      if (!bot) return null;
      const now = clock();
      const { spec, next } = wakeDetails(kind, input, bot.timezone, now);
      return change(userId, kind, botId, 'add', requestId, { next: new Date(next), spec, created: new Date(now) });
    },

    /** looks: also how the looks at a watched page go, and in how many channels a rule is off. The gateway may not read that. */
    async list(userId, kind, botId, { looks = false } = {}) {
      const kinds = kind === undefined ? LISTED : [kind];
      for (const type of kinds) validate(type, botId, LISTED);
      const { rows } = await db.query(
        `SELECT ${fields}, b.name AS "botName"${looks ? ', t.looked_at AS "lookedAt", t.failed_looks AS "failedLooks", GREATEST(t.missed_at, ' + UNSENT + ') AS "missedAt", (SELECT count(*)::int FROM rule_skips s WHERE s.rule_id = coalesce(t.first_id, t.id) AND s.surface = coalesce(t.spec->>\'app\', s.surface)) AS "offIn"' : ''} FROM triggers t JOIN bots b ON b.id = t.bot_id
         WHERE b.user_id = $1 AND t.kind = ANY($2::text[]) AND b.deleted_at IS NULL AND ($3::uuid IS NULL OR b.id = $3)
         ORDER BY t.created_at, t.id`, [userId, kinds, botId ?? null]);
      return rows;
    },

    pause(userId, kind, id, { requestId } = {}) {
      validate(kind, id, LISTED);
      return change(userId, kind, id, 'pause', requestId);
    },

    async resume(userId, kind, id, { requestId } = {}) {
      if (kind === 'rule') { // without a next time, so only switched on; what it missed while it was off stays missed
        validate(kind, id, LISTED);
        const { rows } = await db.query(`UPDATE triggers t SET enabled = true FROM bots b
          WHERE t.id = $1 AND t.kind = 'rule' AND b.id = t.bot_id AND b.user_id = $2 AND b.deleted_at IS NULL RETURNING ${fields}`, [id, userId]);
        return rows[0] ?? null;
      }
      validate(kind, id, AGAIN);
      const saved = await replay(userId, requestId);
      if (saved !== undefined) return visible(saved);
      const { rows: [trigger] } = await db.query(
        `SELECT ${fields}, t.created_at, t.next_run_at::text AS due_token, u.time_zone AS timezone FROM triggers t
         JOIN bots b ON b.id = t.bot_id JOIN users u ON u.id = b.user_id
         WHERE t.id = $1 AND b.user_id = $2 AND t.kind = $3 AND b.deleted_at IS NULL`, [id, userId, kind]);
      const now = clock();
      let next = null;
      if (trigger && !trigger.enabled && (kind !== 'task' || trigger.nextRunAt !== null)) {
        next = kind === 'schedule' ? nextRun(parseWhen(trigger.spec.when), trigger.timezone, now, +trigger.created_at)
          : Math.max(now, +trigger.nextRunAt);
      }
      return change(userId, kind, id, 'resume', requestId, {
        next: next === null ? null : new Date(next), expected: trigger?.due_token ?? null,
      });
    },

    async remove(userId, kind, id, { requestId } = {}) {
      validate(kind, id, LISTED);
      return !!await change(userId, kind, id, 'delete', requestId);
    },
  };
}
