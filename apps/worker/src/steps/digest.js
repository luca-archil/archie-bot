// The morning digest: what waited for it (../digest.js) goes to its person in one direct message from archie, a part for each bot. How far it got is kept
// with each answer: before a request that it is being tried, after it that it is there. So after a crash or a refusal it goes on where it was.
import { randomUUID } from 'node:crypto';
import { firstAllowed } from '@archie/core';
import { dbError, DIGEST } from '@archie/db';

const LOOK_MS = 5000;
const LEASE = "now() + interval '5 minutes'";
const AGAIN = "now() + interval '1 minute'"; // after the chat service said no

const alone = (a) => `**${a.name}**\n${a.said}`;

/**
 * The messages it takes: as few as fit, and no answer is split unless it alone is too long for one. A split one shares its message with nothing, so that its
 * parts are the same each time they are counted.
 * @param {{ run_id: string, bot_id: string, name: string, said: string, sent?: number }[]} answers  a bot's next to each other. sent: how many of its parts are there
 * @param {(text: string) => string[]} parts  how the chat service splits a long text
 * @returns {{ text: string, runs: string[], from: number }[]}  from: the first part of it to send
 */
export function digestMessages(answers, parts) {
  const bots = new Set(answers.map((a) => a.bot_id)).size;
  const out = [{ text: bots > 1 ? `Your morning digest, from ${bots} bots.` : 'Your morning digest.', runs: [], from: 0 }];
  let last = null;
  for (const a of answers) {
    const fits = `${out.at(-1).text}\n\n${a.bot_id === last ? a.said : alone(a)}`;
    if (!a.sent && parts(fits).length === 1) Object.assign(out.at(-1), { text: fits, runs: [...out.at(-1).runs, a.run_id] });
    else out.push({ text: alone(a), runs: [a.run_id], from: a.sent ?? 0 });
    last = a.bot_id;
  }
  const titled = out[0].runs.length > 0;
  if (!titled) out.shift(); // the title by itself would be said again each time
  const end = `${titled ? '' : 'This was your morning digest. '}To answer one of them, write to that bot itself.`;
  if (parts(`${out.at(-1).text}\n\n${end}`).length === 1) out.at(-1).text += `\n\n${end}`; else out.push({ text: end, runs: [], from: 0 });
  return out;
}

/** @type {import('@archie/core').CreateStep} */
export default function createDigestStep({ db, surfaces, log = () => {}, allowed = () => false, lookMs = LOOK_MS }) {
  let busy = null;
  let next = 0;
  const rows = async (sql, params) => (await db.query(sql, params)).rows;

  /** flush: it was switched off, and all that waits goes out. Otherwise only what waited for that day's digest. */
  async function send(user, claim, { flush, day }) {
    const people = await rows(`SELECT i.id, i.surface, i.workspace_id AS "workspaceId", i.external_user_id AS "externalUserId"
      FROM identities i JOIN users u ON u.id = i.user_id JOIN digests d ON d.user_id = u.id
      WHERE u.id = $1 AND u.deleting_at IS NULL AND i.surface <> 'web' ORDER BY i.surface = d.surface DESC, i.created_at, i.id`, [user]);
    const found = await firstAllowed(people, (who) => surfaces[who.surface], allowed);
    if (!found) return AGAIN;
    const { id: place, ...target } = found;
    const surface = surfaces[target.surface];
    // Closed before it is read: an answer is in it already, or finds it closed and goes out by itself (keepForDigest).
    const [closed] = await rows(`UPDATE digests SET sent_on = CASE WHEN enabled THEN greatest(sent_on, $3::date) ELSE sent_on END
      WHERE user_id = $1 AND claim_id = $2 AND lease_until > now() AND enabled <> $4 RETURNING 1`, [user, claim, day, flush]);
    if (!closed) return 'NULL';

    const OURS = 'user_id = $1 AND run_id = ANY($3::uuid[]) AND EXISTS (SELECT 1 FROM digests d WHERE d.user_id = $1 AND d.claim_id = $2)';
    /** Part number `part` of these is there, or may be. */
    const past = (runs, part, of) => (part + 1 < of
      ? rows(`UPDATE digest_answers SET sent = $4, sent_to = $5, trying = false WHERE ${OURS}`, [user, claim, runs, part + 1, place])
      : rows(`DELETE FROM digest_answers WHERE ${OURS}`, [user, claim, runs]));

    const answers = [];
    for (const a of await rows(`SELECT a.run_id, a.bot_id, a.said, CASE WHEN a.sent_to = $3 THEN a.sent ELSE 0 END AS sent, a.trying AND a.sent_to = $3 AS maybe, a.name
      FROM digest_answers a JOIN bots b ON b.id = a.bot_id
      WHERE a.user_id = $1 AND b.deleted_at IS NULL AND ($2::date IS NULL OR a.day = $2) ORDER BY b.created_at, b.id, a.created_at, a.run_id`, [user, flush ? null : day, place])) {
      if (a.maybe) { // a worker stopped between asking the chat service and hearing from it
        const of = surface.parts(alone(a)).length;
        log('digest part may not have arrived', { user, run: a.run_id });
        await past([a.run_id], a.sent, of);
        a.sent += 1;
        if (a.sent >= of) continue;
      }
      answers.push(a);
    }
    if (!answers.length) return 'NULL';

    for (const { text, runs, from } of digestMessages(answers, surface.parts)) {
      const all = surface.parts(text);
      for (let part = from; part < all.length; part += 1) {
        let tried = false;
        /** Right before every request: still ours, still that person's account, still somebody who may use archie, and still what is to be said. */
        const last = async ({ opening = false } = {}) => {
          if (!await allowed(target)) throw Object.assign(new Error('may not use archie'), { refused: true });
          const [mine] = await rows(`WITH mine AS (UPDATE digests d SET lease_until = ${LEASE} WHERE d.user_id = $1 AND d.claim_id = $2 AND d.lease_until > now()
              AND EXISTS (SELECT 1 FROM identities i JOIN users u ON u.id = i.user_id WHERE i.id = $4 AND i.user_id = $1 AND u.deleting_at IS NULL AND u.paused_at IS NULL)
              AND cardinality($3::uuid[]) = (SELECT count(*) FROM digest_answers a JOIN bots b ON b.id = a.bot_id WHERE a.user_id = $1 AND a.run_id = ANY($3) AND b.deleted_at IS NULL) RETURNING d.user_id),
            t AS (UPDATE digest_answers a SET trying = true, sent = $5, sent_to = $4 FROM mine WHERE a.user_id = mine.user_id AND a.run_id = ANY($3) AND $6)
            SELECT 1 FROM mine`, [user, claim, runs, place, part, !opening]);
          if (!mine) throw Object.assign(new Error('not to be sent any more'), { refused: true, changed: true });
          tried ||= !opening;
        };
        try { await surface.dm(target, all[part], { check: () => last({ opening: true }), last }); } catch (err) {
          log('digest not sent', { user, ...dbError(err) });
          if (err.refused || !tried) { // surely not there: from this part on, later. If something changed, at once, as it is then.
            await rows(`UPDATE digest_answers SET trying = false WHERE ${OURS}`, [user, claim, runs]);
            return err.changed ? 'NULL' : AGAIN;
          }
          log('digest part may not have arrived', { user }); // and isn't sent twice
        }
        if (runs.length) await past(runs, part, all.length);
      }
    }
    return 'NULL';
  }

  async function look() {
    await rows(`DELETE FROM digest_answers WHERE due_at < now() - interval '${DIGEST.keepDays} days'`);
    // Its time has come and none of its bots is still at something begun before that, or that took too long. Switched off: at once.
    const due = await rows(`SELECT d.user_id, NOT d.enabled AS flush, min(a.day)::text AS day FROM digest_answers a JOIN digests d ON d.user_id = a.user_id JOIN users u ON u.id = a.user_id JOIN bots own ON own.id = a.bot_id
      WHERE u.deleting_at IS NULL AND u.paused_at IS NULL AND own.deleted_at IS NULL AND (d.lease_until IS NULL OR d.lease_until < now()) AND (NOT d.enabled OR a.due_at < now() - $1 * interval '1 millisecond' OR (a.due_at <= now() AND NOT EXISTS (
        SELECT 1 FROM runs r JOIN digest_bots b ON b.bot_id = r.bot_id WHERE r.user_id = a.user_id AND r.status IN ('queued', 'running')
          AND r.trigger_kind IN ('schedule', 'watch') AND r.trigger_id IS NOT NULL AND r.created_at < a.due_at)))
      GROUP BY d.user_id, d.enabled LIMIT 20`, [DIGEST.waitMs]);
    for (const { user_id: user, ...batch } of due) {
      const claim = randomUUID();
      const [mine] = await rows(`UPDATE digests SET claim_id = $2, lease_until = ${LEASE} WHERE user_id = $1 AND (lease_until IS NULL OR lease_until < now()) RETURNING 1`, [user, claim]);
      if (!mine) continue;
      let until = AGAIN;
      try { until = await send(user, claim, batch); } catch (err) { log('digest not sent', { user, ...dbError(err) }); }
      await rows(`UPDATE digests SET claim_id = NULL, lease_until = ${until} WHERE user_id = $1 AND claim_id = $2`, [user, claim]);
    }
  }

  return {
    name: 'digest',
    async tick() {
      if (busy || Date.now() < next) return;
      next = Date.now() + lookMs;
      busy = look().catch((err) => log('digest check failed', dbError(err))).finally(() => { busy = null; });
    },
  };
}
