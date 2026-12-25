// Sends what other people asked a bot to remind them of (guest_reminders in packages/db), when it is due: their words, for them, where they asked.
// No Claude and no run. Only while the owner lets others talk to the bot there and lets them ask for this, through the same installation of its app.
import { randomUUID } from 'node:crypto';
import { dbError } from '@archie/db';
import { isInvited } from '@archie/web/access';

const EVERY_MS = 5000;
const AT_ONCE = 20;
/** Held for longer than a send with its waits takes. After one that surely wasn't posted, the wait before the next try. */
const HELD = "now() + interval '10 minutes'";
/** What can't be sent for this long is dropped: the app doesn't work, and nobody expects it any more. */
const LATE = "interval '1 day'";
/** The app it was asked through, unreplaced, and others let in without a break since. That over, it is dropped, so on again doesn't bring it back. */
const app = (service, on = '') => `EXISTS (SELECT 1 FROM bot_${service}_apps a WHERE a.bot_id = r.bot_id AND '${service}:' || a.app_id = r.reply_to->>'via' AND a.version = r.gen AND a.guests_rev = r.guests_rev AND a.guests${on})`;
export const SAME = `(${app('discord')} OR ${app('slack', ' AND a.channels')})`;
const MAY = `r.due_at > now() - ${LATE} AND EXISTS (SELECT 1 FROM bots b JOIN users u ON u.id = b.user_id AND u.deleting_at IS NULL WHERE b.id = r.bot_id AND b.deleted_at IS NULL AND b.guest_reminders)
  AND (${app('discord', " AND a.status = 'ok'")} OR ${app('slack', " AND a.channels AND a.status = 'ok'")})`;

/** @type {import('@archie/core').CreateStep} */
export default function createGuestRemindersStep({ db, surfaceOf, log, allowed }) {
  const rows = async (sql, params = []) => (await db.query(sql, params)).rows;
  let busy = null;
  let at = 0;

  const next = async () => (await rows(`UPDATE guest_reminders SET claim_id = $1, lease_until = ${HELD} WHERE id = (
      SELECT r.id FROM guest_reminders r WHERE r.due_at <= now() AND NOT r.sent AND (r.lease_until IS NULL OR r.lease_until < now()) AND ${MAY}
      ORDER BY r.due_at, r.id LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING id, user_id, guest, reply_to, words, claim_id`, [randomUUID()]))[0];

  async function send(r) {
    const mine = [r.id, r.claim_id];
    let begun = false;
    // Right before every request: still theirs to have, and marked first. Whatever happens to this worker then, nobody is reminded twice.
    // In one transaction: taking the owner off the list waits for it, so that comes either before the mark or after it.
    const last = async () => {
      const may = await db.transaction(async (tx) => await isInvited(tx, r.user_id, allowed)
        && (await tx.query(`UPDATE guest_reminders r SET sent = true WHERE r.id = $1 AND r.claim_id = $2 AND r.lease_until > now() AND ${MAY} RETURNING 1`, mine)).rows.length > 0);
      if (!may) throw Object.assign(new Error('not to be sent now'), { refused: true });
      begun = true;
    };
    try {
      const surface = await surfaceOf(r.reply_to);
      if (!surface) throw Object.assign(new Error('no app to send it with'), { refused: true });
      await surface.reply(r.reply_to, `you asked me to remind you: ${r.words}`, { last, single: true, mention: r.guest });
    } catch (err) {
      log('reminder for somebody else not sent', { id: r.id, ...dbError(err) });
      // Surely not posted: again later. Otherwise it may be there already.
      if (err.refused || !begun) { await rows('UPDATE guest_reminders SET claim_id = NULL, sent = false WHERE id = $1 AND claim_id = $2', mine); return; }
    }
    await rows('DELETE FROM guest_reminders WHERE id = $1 AND claim_id = $2', mine); // what was asked is not kept
  }

  return {
    name: 'guest-reminders',
    async tick() {
      if (busy || Date.now() < at) return;
      at = Date.now() + EVERY_MS;
      busy = (async () => {
        await rows(`DELETE FROM guest_reminders r WHERE (r.lease_until IS NULL OR r.lease_until < now())
          AND (r.sent OR r.due_at < now() - ${LATE} OR NOT ${SAME} OR EXISTS (SELECT 1 FROM bots b WHERE b.id = r.bot_id AND b.deleted_at IS NOT NULL))`);
        for (let n = 0, r; n < AT_ONCE && (r = await next()); n++) await send(r);
      })().catch((err) => log('reminders for others failed', dbError(err))).finally(() => { busy = null; });
    },
    /** What is being sent now, for the tests. */
    get sending() { return busy; },
  };
}
