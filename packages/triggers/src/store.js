import { createHash } from 'node:crypto';
import { nextRun, parseWhen } from './time.js';
import { watchUrl } from './page.js';

export const KINDS = ['schedule', 'task', 'watch'];
const MIN_WATCH_MINUTES = 15;
export const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export class TriggerError extends Error {}

function promptOf(value, optional = false) {
  const prompt = typeof value === 'string' ? value.trim() : '';
  if ((!prompt && !optional) || prompt.length > 4000 || prompt.includes('\0')) {
    throw new TriggerError('Give the bot a prompt of up to 4,000 characters.');
  }
  return prompt;
}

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

function details(kind, input, timezone, now) {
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
  const intervalMinutes = input.intervalMinutes ?? MIN_WATCH_MINUTES;
  if (!Number.isSafeInteger(intervalMinutes) || intervalMinutes < MIN_WATCH_MINUTES || !Number.isFinite(+new Date(now + intervalMinutes * 60_000))) {
    throw new TriggerError('Choose a valid whole number of minutes, at least 15.');
  }
  let url;
  try { url = watchUrl(input.url).href; } catch (err) { throw new TriggerError(err.message); }
  return { spec: { url, intervalMinutes, prompt: promptOf(input.prompt, true) }, next: now };
}

const fields = 't.id, t.bot_id AS "botId", t.kind, t.spec, t.enabled, t.next_run_at AS "nextRunAt"';

function validate(kind, id) {
  if (!KINDS.includes(kind) || (id !== undefined && !UUID.test(id))) throw new TriggerError('Trigger not found.');
}

export function createTriggerStore(db, { clock = Date.now } = {}) {
  return {
    async create(userId, botId, kind, input, { requestId } = {}) {
      validate(kind, botId);
      const { rows: [bot] } = await db.query(
        `SELECT u.time_zone AS timezone FROM bots b JOIN users u ON b.user_id = u.id
         WHERE b.id = $1 AND b.user_id = $2 AND b.deleted_at IS NULL`, [botId, userId]);
      if (!bot) return null;
      const id = requestId ? createHash('sha256').update(JSON.stringify([userId, botId, kind, requestId])).digest('hex').slice(0, 32) : null;
      if (id) {
        const { rows: [existing] } = await db.query(`SELECT ${fields} FROM triggers t WHERE id = $1 AND bot_id = $2`, [id, botId]);
        if (existing) return existing;
      }
      const now = clock();
      const { spec, next } = details(kind, input, bot.timezone, now);
      const { rows } = await db.query(
        `INSERT INTO triggers AS t (bot_id, kind, spec, next_run_at, created_at, id)
         SELECT b.id, $3, $4::jsonb, $5, $6, coalesce($7::uuid, gen_random_uuid()) FROM bots b
         WHERE b.id = $1 AND b.user_id = $2 AND b.deleted_at IS NULL
         ON CONFLICT (id) DO NOTHING RETURNING ${fields}`, [botId, userId, kind, JSON.stringify(spec), new Date(next), new Date(now), id]);
      if (rows[0] || !id) return rows[0] ?? null;
      const { rows: [existing] } = await db.query(`SELECT ${fields} FROM triggers t WHERE id = $1 AND bot_id = $2`, [id, botId]);
      return existing ?? null;
    },

    async list(userId, kind, botId) {
      const kinds = kind === undefined ? KINDS : [kind];
      for (const type of kinds) validate(type, botId);
      const { rows } = await db.query(
        `SELECT ${fields}, b.name AS "botName" FROM triggers t JOIN bots b ON b.id = t.bot_id
         WHERE b.user_id = $1 AND t.kind = ANY($2::text[]) AND b.deleted_at IS NULL AND ($3::uuid IS NULL OR b.id = $3)
         ORDER BY t.created_at, t.id`, [userId, kinds, botId ?? null]);
      return rows;
    },

    async pause(userId, kind, id) {
      validate(kind, id);
      const { rows } = await db.query(
        `UPDATE triggers t SET enabled = false, watch_claim = NULL
         FROM bots b WHERE t.id = $1 AND b.id = t.bot_id AND b.user_id = $2 AND t.kind = $3 AND b.deleted_at IS NULL
         RETURNING ${fields}`, [id, userId, kind]);
      return rows[0] ?? null;
    },

    async resume(userId, kind, id) {
      validate(kind, id);
      const { rows: [trigger] } = await db.query(
        `SELECT ${fields}, t.created_at, t.next_run_at::text AS due_token, u.time_zone AS timezone FROM triggers t
         JOIN bots b ON b.id = t.bot_id JOIN users u ON u.id = b.user_id
         WHERE t.id = $1 AND b.user_id = $2 AND t.kind = $3 AND b.deleted_at IS NULL`, [id, userId, kind]);
      if (!trigger) return null;
      const { created_at, due_token, timezone, ...visible } = trigger;
      if (trigger.enabled) return visible;
      if (kind === 'task' && trigger.nextRunAt === null) throw new TriggerError('This task has already fired.');
      const now = clock();
      const next = kind === 'schedule' ? nextRun(parseWhen(trigger.spec.when), timezone, now, +created_at)
        : Math.max(now, +trigger.nextRunAt);
      const { rows } = await db.query(
        `UPDATE triggers t SET enabled = true, next_run_at = $4 FROM bots b
         WHERE t.id = $1 AND b.id = t.bot_id AND b.user_id = $2 AND t.kind = $3
           AND b.deleted_at IS NULL AND NOT t.enabled AND t.next_run_at IS NOT DISTINCT FROM $5::timestamptz
         RETURNING ${fields}`, [id, userId, kind, new Date(next), due_token]);
      return rows[0] ?? null;
    },

    async remove(userId, kind, id) {
      validate(kind, id);
      const { rows } = await db.query(
        `DELETE FROM triggers t USING bots b WHERE t.id = $1 AND t.bot_id = b.id
         AND b.user_id = $2 AND t.kind = $3 AND b.deleted_at IS NULL RETURNING t.id`, [id, userId, kind]);
      return rows.length > 0;
    },
  };
}
