// Which answers wait for the morning digest (packages/db/src/digest.js) instead of being sent by themselves. steps/digest.js sends them.
import { DIGEST } from '@archie/db';
import { clockAt, momentOf } from '@archie/triggers';
import { placeOf, PRIVATE } from './talk.js';

const weekend = (day) => [0, 6].includes(new Date(`${day}T00:00Z`).getUTCDay());
const at = (minute) => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;

/**
 * The digest that an answer made now would wait for, or null. d: a row of digests, with zone. started: when the run was put in line.
 * After midnight and before its time, on a day it is sent and wasn't yet. A little after its time too, for what was begun before: the digest waits for that.
 * @returns {{ day: string, due: Date } | null}
 */
export function digestFor(d, { now, started }) {
  const day = clockAt(now, d.zone).slice(0, 10);
  if (d.sent === day || (d.weekdays && weekend(day))) return null;
  const due = momentOf(`${day}T${at(d.minute)}`, d.zone);
  return now < due || (started < due && +now < +due + DIGEST.waitMs) ? { day, due } : null;
}

/** What a schedule or a watch of a bot in the digest found, on its way to its owner's direct messages. Not a task for an exact time, and nothing somebody is waiting for. */
export async function waitsForDigest(rows, run, now = new Date()) {
  if (run.reply_to || !run.trigger_id || !['schedule', 'watch'].includes(run.trigger_kind) || run.to?.surface === 'web' || placeOf(run.to) !== PRIVATE) return null;
  const [d] = await rows(`SELECT d.minute, d.weekdays, d.sent_on::text AS sent, coalesce(u.time_zone, d.time_zone) AS zone, r.created_at AS started
    FROM digests d JOIN digest_bots b ON b.user_id = d.user_id AND b.bot_id = $2 JOIN users u ON u.id = d.user_id JOIN runs r ON r.id = $3
    WHERE d.user_id = $1 AND d.enabled`, [run.user_id, run.bot_id, run.id]);
  return d ? digestFor(d, { now, started: d.started }) : null;
}

/**
 * Puts a run's answer into the digest, if it waits for one. False: it doesn't, or that digest was closed or switched off in the meantime, and the answer is to be
 * sent by itself. The digest's row is locked for it, as it is to close it: an answer is never left behind in a closed one.
 * unlessStopped: nor once its owner asked for the run to stop. The run's row is locked too, so the one or the other comes first.
 */
export async function keepForDigest(rows, run, claim, said, now = new Date(), { unlessStopped = false } = {}) {
  const waits = await waitsForDigest(rows, run, now);
  if (!waits) return false;
  return (await rows(`WITH still AS (SELECT d.user_id, coalesce(b.display_name, b.name) AS name FROM digests d JOIN digest_bots x ON x.user_id = d.user_id AND x.bot_id = $2 JOIN bots b ON b.id = x.bot_id
      WHERE d.user_id = $1 AND d.enabled AND (d.sent_on IS NULL OR d.sent_on < $6::date) FOR SHARE OF d),
      mine AS (SELECT r.id, r.user_id, r.bot_id FROM runs r WHERE r.id = $3 AND r.claim_id = $4 AND r.status = 'running' AND r.lease_until > now() AND (NOT $8::boolean OR r.stop_asked_at IS NULL) FOR UPDATE)
    INSERT INTO digest_answers (run_id, user_id, bot_id, name, said, day, due_at) SELECT mine.id, mine.user_id, mine.bot_id, still.name, $5, $6::date, $7::timestamptz
      FROM mine JOIN still ON still.user_id = mine.user_id RETURNING 1`,
  [run.user_id, run.bot_id, run.id, claim.id, said, waits.day, waits.due, unlessStopped])).length > 0;
}
