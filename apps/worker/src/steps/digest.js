// The morning digest: what waited for it (../digest.js) goes to its person in one direct message from archie, a part for each bot. An answer is
// forgotten once the message it is in was sent, so what breaks off goes on where it was, and nothing that waited is lost with the worker.
import { randomUUID } from 'node:crypto';
import { firstAllowed } from '@archie/core';
import { dbError, DIGEST } from '@archie/db';

const LOOK_MS = 5000;
const LEASE = "now() + interval '5 minutes'";
const AGAIN = "now() + interval '1 minute'"; // after the chat service said no

/**
 * The messages it takes: as few as fit, and no answer is split unless it alone is too long for one.
 * @param {{ run_id: string, bot_id: string, name: string, said: string }[]} answers  a bot's next to each other
 * @param {(text: string) => string[]} parts  how the chat service splits a long text
 * @returns {{ text: string, runs: string[] }[]}
 */
export function digestMessages(answers, parts) {
  const bots = new Set(answers.map((a) => a.bot_id)).size;
  const out = [{ text: bots > 1 ? `Your morning digest, from ${bots} bots.` : 'Your morning digest.', runs: [] }];
  let last = null;
  for (const a of answers) {
    const fits = `${out.at(-1).text}\n\n${a.bot_id === last ? '' : `**${a.name}**\n`}${a.said}`;
    if (parts(fits).length === 1) Object.assign(out.at(-1), { text: fits, runs: [...out.at(-1).runs, a.run_id] });
    else out.push({ text: `**${a.name}**\n${a.said}`, runs: [a.run_id] });
    last = a.bot_id;
  }
  const end = 'To answer one of them, write to that bot itself.';
  if (parts(`${out.at(-1).text}\n\n${end}`).length === 1) out.at(-1).text += `\n\n${end}`; else out.push({ text: end, runs: [] });
  return out;
}

/** @type {import('@archie/core').CreateStep} */
export default function createDigestStep({ db, surfaces, log = () => {}, allowed = () => false, lookMs = LOOK_MS }) {
  let busy = null;
  let next = 0;
  const rows = async (sql, params) => (await db.query(sql, params)).rows;

  async function send(user, claim) {
    const people = await rows(`SELECT i.surface, i.workspace_id AS "workspaceId", i.external_user_id AS "externalUserId"
      FROM identities i JOIN users u ON u.id = i.user_id JOIN digests d ON d.user_id = u.id
      WHERE u.id = $1 AND u.deleting_at IS NULL AND i.surface <> 'web' ORDER BY i.surface = d.surface DESC, i.created_at, i.id`, [user]);
    const target = await firstAllowed(people, (who) => surfaces[who.surface], allowed);
    if (!target) return AGAIN;
    const surface = surfaces[target.surface];
    const answers = await rows(`SELECT a.run_id, a.bot_id, a.said, a.day::text AS day, coalesce(b.display_name, b.name) AS name FROM digest_answers a JOIN bots b ON b.id = a.bot_id
      WHERE a.user_id = $1 AND b.deleted_at IS NULL ORDER BY b.created_at, b.id, a.created_at, a.run_id`, [user]);
    if (!answers.length) return 'NULL';
    /** Before every request: still ours, and still somebody who may use archie. */
    const check = async () => {
      const [mine] = await rows(`UPDATE digests SET lease_until = ${LEASE} WHERE user_id = $1 AND claim_id = $2 AND lease_until > now() RETURNING 1`, [user, claim]);
      if (!mine || !await allowed(target)) throw Object.assign(new Error('not to be sent any more'), { refused: true });
    };
    const day = answers.map((a) => a.day).sort().at(-1);
    await rows('UPDATE digests SET sent_on = $3 WHERE user_id = $1 AND claim_id = $2', [user, claim, day]); // from here on an answer comes by itself
    for (const { text, runs } of digestMessages(answers, surface.parts)) {
      let begun = false;
      for (const part of surface.parts(text)) {
        try { await check(); await surface.dm(target, part, { check }); begun = true; } catch (err) {
          log('digest not sent', { user, ...dbError(err) });
          // Surely nothing of this message is there: later. Otherwise it may be, and isn't sent twice.
          if (err.refused && !begun) return AGAIN;
          break;
        }
      }
      if (runs.length) await rows('DELETE FROM digest_answers WHERE user_id = $1 AND run_id = ANY($2::uuid[])', [user, runs]);
    }
    return 'NULL';
  }

  async function look() {
    await rows(`DELETE FROM digest_answers WHERE due_at < now() - interval '${DIGEST.keepDays} days'`);
    // Its time has come and none of its bots is still at something begun before that, or that took too long. Switched off: at once.
    const due = await rows(`SELECT DISTINCT d.user_id FROM digest_answers a JOIN digests d ON d.user_id = a.user_id JOIN users u ON u.id = a.user_id
      WHERE u.deleting_at IS NULL AND (d.lease_until IS NULL OR d.lease_until < now()) AND (NOT d.enabled OR a.due_at < now() - $1 * interval '1 millisecond' OR (a.due_at <= now() AND NOT EXISTS (
        SELECT 1 FROM runs r JOIN digest_bots b ON b.bot_id = r.bot_id WHERE r.user_id = a.user_id AND r.status IN ('queued', 'running')
          AND r.trigger_kind IN ('schedule', 'watch') AND r.trigger_id IS NOT NULL AND r.created_at < a.due_at))) LIMIT 20`, [DIGEST.waitMs]);
    for (const { user_id: user } of due) {
      const claim = randomUUID();
      const [mine] = await rows(`UPDATE digests SET claim_id = $2, lease_until = ${LEASE} WHERE user_id = $1 AND (lease_until IS NULL OR lease_until < now()) RETURNING 1`, [user, claim]);
      if (!mine) continue;
      let until = AGAIN;
      try { until = await send(user, claim); } catch (err) { log('digest not sent', { user, ...dbError(err) }); }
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
